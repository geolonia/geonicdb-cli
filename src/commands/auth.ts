import { createHash } from "node:crypto";
import { Command } from "commander";
import {
  withErrorHandler,
  createClient,
  resolveOptions,
  getFormat,
  outputResponse,
} from "../helpers.js";
import { GdbClientError } from "../client.js";
import { loadConfig, saveConfig, getCurrentProfile, validateUrl } from "../config.js";
import { printSuccess, printError, printInfo, printWarning } from "../output.js";
import { isInteractive, promptEmail, promptPassword } from "../prompt.js";
import type { TenantInfo } from "../types.js";
import { getTokenStatus, formatDuration } from "../token.js";
import { clientCredentialsGrant } from "../oauth.js";
import {
  PlatformLoginError,
  requestPlatformToken,
  resolveAwsRegion,
} from "../platform-login.js";
import { addExamples } from "./help.js";
import { addMeOAuthClientsSubcommand } from "./me-oauth-clients.js";
import { addMeApiKeysSubcommand } from "./me-api-keys.js";
import { addMePasswordSubcommand } from "./me-password.js";
import { addMePoliciesSubcommand } from "./me-policies.js";
import { createForgotPasswordCommand } from "./auth-forgot-password.js";

/** 本体 TENANT.NAME_REGEX と同じ。--tenant の name|id 判定に使う (#217)。 */
const TENANT_SERVICE_NAME_RE = /^[a-z0-9_]+$/;

function formatExpiresInLabel(expiresIn: number | undefined): string {
  return typeof expiresIn === "number" ? `expiresIn=${expiresIn}` : "expiresIn=(not provided)";
}

function loginResponseTenantId(data: Record<string, unknown>): string | undefined {
  // LoginResponse の tenantId は top-level ではなく user 配下 (#213 / #217)。
  const user = data.user as { tenantId?: string | null } | undefined;
  return user?.tenantId ?? undefined;
}

function createLoginCommand(): Command {
  return new Command("login")
    .description("Authenticate and save token")
    .option("--client-credentials", "Use OAuth 2.0 Client Credentials flow")
    .option("--client-id <id>", "OAuth client ID")
    .option("--client-secret <secret>", "OAuth client secret")
    .option("--scope <scopes>", "OAuth scopes (space-separated)")
    .option("--tenant-id <id>", "Tenant ID to authenticate against (accepts tenant ID only — use --tenant for name)")
    .option("--tenant <name|id>", "Tenant to authenticate against (accepts tenant name or ID)")
    .action(
      withErrorHandler(async (...args: unknown[]) => {
        const cmd = args[args.length - 1] as Command;
        const loginOpts = cmd.opts() as {
          clientCredentials?: boolean;
          clientId?: string;
          clientSecret?: string;
          scope?: string;
          tenantId?: string;
          tenant?: string;
        };
        const globalOpts = resolveOptions(cmd);

        if (loginOpts.clientCredentials) {
          const clientId = loginOpts.clientId ?? process.env.GDB_OAUTH_CLIENT_ID;
          const clientSecret = loginOpts.clientSecret ?? process.env.GDB_OAUTH_CLIENT_SECRET;

          if (!clientId || !clientSecret) {
            printError(
              "Client ID and secret are required. Use --client-id/--client-secret or GDB_OAUTH_CLIENT_ID/GDB_OAUTH_CLIENT_SECRET.",
            );
            process.exit(1);
          }

          if (!globalOpts.url) {
            printError("No URL configured. Use `geonic config set url <url>` or pass --url.");
            process.exit(1);
          }

          const result = await clientCredentialsGrant({
            baseUrl: globalOpts.url,
            clientId,
            clientSecret,
            scope: loginOpts.scope,
          });

          const config = loadConfig(globalOpts.profile);
          config.url = validateUrl(globalOpts.url);
          config.token = result.access_token;
          delete config.refreshToken;
          saveConfig(config, globalOpts.profile);

          printSuccess("Login successful (OAuth Client Credentials). Token saved to config.");
          return;
        }

        // Email/password flow (interactive only)
        if (!globalOpts.url) {
          printError("No URL configured. Use `geonic config set url <url>` or pass --url.");
          process.exit(1);
        }

        try {
          validateUrl(globalOpts.url);
        } catch (err) {
          printError((err as Error).message);
          process.exit(1);
        }

        if (!isInteractive()) {
          printError(
            "Interactive terminal required. Run `geonic auth login` in a terminal with TTY.",
          );
          process.exit(1);
        }

        const email = await promptEmail();
        const password = await promptPassword();

        const client = createClient(cmd);

        // --tenant-id matches by ID only. --tenant and -s/--service match by name or ID.
        // --tenant-id wins when both are supplied.
        // config.service の back-fill (resolveOptions) は使わない — 明示フラグのみ (#217)。
        const cliGlobals = cmd.optsWithGlobals() as { service?: string };
        const tenantIdFlag = loginOpts.tenantId;
        const tenantNameOrIdFlag = loginOpts.tenant ?? cliGlobals.service;
        const tenantFlag = tenantIdFlag ?? tenantNameOrIdFlag;

        // Step 1: tenantless login. Server returns either a single-tenant token
        // or, for multi-tenant users, a primary-tenant token plus availableTenants.
        //
        // 初回強制パスワード変更 (単発型, geonicdb#1532): 管理者が一時パスワードを発行した
        // ユーザーは、一時パスワードだけでは本トークンを受け取れず 409 PasswordResetRequired が返る。
        // その場で新しいパスワードを入力させ、同じ login 呼び出し (newPassword 同梱) で設定を完了する
        // (再ログイン不要)。一時パスワードの有効期限切れは 403 TemporaryPasswordExpired。
        // 以降のテナント再ログインには、変更後の新パスワード (effectivePassword) を使う。
        let effectivePassword = password;
        let data: Record<string, unknown>;
        try {
          const response = await client.rawRequest("POST", "/auth/login", {
            body: { email, password },
            skipTenantHeader: true,
          });
          data = response.data as Record<string, unknown>;
        } catch (err) {
          if (
            err instanceof GdbClientError &&
            err.status === 409 &&
            err.ngsiError?.error === "PasswordResetRequired"
          ) {
            printInfo("First login: you must set a new password to continue.");
            const newPassword = await promptPassword("New password");
            const confirmPassword = await promptPassword("Confirm new password");
            if (newPassword !== confirmPassword) {
              printError("Passwords do not match.");
              process.exit(1);
            }
            const response = await client.rawRequest("POST", "/auth/login", {
              body: { email, password, newPassword },
              skipTenantHeader: true,
            });
            data = response.data as Record<string, unknown>;
            effectivePassword = newPassword;
          } else if (
            err instanceof GdbClientError &&
            err.status === 403 &&
            err.ngsiError?.error === "TemporaryPasswordExpired"
          ) {
            printError(
              "Your temporary password has expired. Ask an administrator to re-issue it.",
            );
            process.exit(1);
          } else {
            throw err;
          }
        }

        let token = (data.accessToken ?? data.token) as string | undefined;
        let refreshToken = data.refreshToken as string | undefined;

        if (!token) {
          printError("No token received from server.");
          process.exit(1);
        }

        const availableTenants = data.availableTenants as TenantInfo[] | undefined;
        let finalTenantId = loginResponseTenantId(data);

        // Multi-tenant: require an explicit CLI tenant flag (--tenant / --tenant-id / -s).
        // No interactive picker — Enter-default would silently bind the primary tenant (#215 / README).
        // config.service back-fill is intentionally ignored for login (#217).
        if (availableTenants && availableTenants.length > 1) {
          let selected: TenantInfo | undefined;

          if (tenantIdFlag) {
            // --tenant-id: match by ID only
            selected = availableTenants.find((t) => t.tenantId === tenantIdFlag);
            if (!selected) {
              const list = availableTenants
                .map((t) => `  - ${t.tenantName ?? t.tenantId} (${t.tenantId}) [${t.role}]`)
                .join("\n");
              const nameMatch = availableTenants.find((t) => t.tenantName === tenantIdFlag);
              const hint = nameMatch
                ? `\nHint: "${tenantIdFlag}" looks like a tenant name. Use --tenant ${tenantIdFlag} (or --tenant-id ${nameMatch.tenantId}).`
                : "";
              printError(
                `Tenant ID "${tenantIdFlag}" not found. Available tenants:\n${list}${hint}`,
              );
              process.exit(1);
            }
          } else if (tenantNameOrIdFlag) {
            // --tenant / -s / --service: match by name or ID
            selected = availableTenants.find(
              (t) => t.tenantName === tenantNameOrIdFlag || t.tenantId === tenantNameOrIdFlag,
            );
            if (!selected) {
              const list = availableTenants
                .map((t) => `  - ${t.tenantName ?? t.tenantId} (${t.tenantId}) [${t.role}]`)
                .join("\n");
              printError(
                `Tenant "${tenantNameOrIdFlag}" not found. Available tenants:\n${list}`,
              );
              process.exit(1);
            }
          } else {
            const list = availableTenants
              .map((t) => `  - ${t.tenantName ?? t.tenantId} (${t.tenantId}) [${t.role}]`)
              .join("\n");
            printError(
              `Multiple tenants are available for this account. Specify one with --tenant <name|id>, --tenant-id <id>, or -s/--service <name|id>:\n${list}`,
            );
            process.exit(1);
          }

          if (selected && selected.tenantId !== finalTenantId) {
            const reloginResponse = await client.rawRequest("POST", "/auth/login", {
              // #1532: 強制パスワード変更を完了した場合、一時パスワードは失効しているため
              // 変更後の新パスワード (effectivePassword) で再ログインする。
              body: { email, password: effectivePassword, tenantId: selected.tenantId },
              skipTenantHeader: true,
            });
            const reloginData = reloginResponse.data as Record<string, unknown>;
            const newToken = (reloginData.accessToken ?? reloginData.token) as string | undefined;
            if (!newToken) {
              printError("Re-login failed: no token received for selected tenant.");
              process.exit(1);
            }
            token = newToken;
            refreshToken = reloginData.refreshToken as string | undefined;
            finalTenantId = selected.tenantId;
          }
        } else if (tenantFlag) {
          // Single-membership (サーバーは memberships.length > 1 のときだけ availableTenants を返す):
          // クライアントでは検証できないため、フラグを body に載せてサーバーに判定させる (#217)。
          // --tenant-id → 常に tenantId。
          // --tenant / -s → 本体 NAME_REGEX に合うなら tenantName、合わなければ tenantId（UUID 等）。
          const tenantBody: { tenantId: string } | { tenantName: string } = tenantIdFlag
            ? { tenantId: tenantIdFlag }
            : TENANT_SERVICE_NAME_RE.test(tenantNameOrIdFlag as string)
              ? { tenantName: tenantNameOrIdFlag as string }
              : { tenantId: tenantNameOrIdFlag as string };
          const requestedTenantId = "tenantId" in tenantBody ? tenantBody.tenantId : undefined;
          const only = availableTenants?.[0];
          const alreadyScoped =
            (requestedTenantId !== undefined && requestedTenantId === finalTenantId) ||
            (!!only &&
              only.tenantId === finalTenantId &&
              (only.tenantName === tenantNameOrIdFlag || only.tenantId === tenantNameOrIdFlag));
          if (!alreadyScoped) {
            const reloginResponse = await client.rawRequest("POST", "/auth/login", {
              // #1532: 強制パスワード変更後は effectivePassword で再ログインする。
              body: { email, password: effectivePassword, ...tenantBody },
              skipTenantHeader: true,
            });
            const reloginData = reloginResponse.data as Record<string, unknown>;
            const newToken = (reloginData.accessToken ?? reloginData.token) as string | undefined;
            if (!newToken) {
              printError("Re-login failed: no token received for selected tenant.");
              process.exit(1);
            }
            token = newToken;
            refreshToken = reloginData.refreshToken as string | undefined;
            // token は要求テナント向け。user.tenantId が無いとき primary に落とすと不一致になる。
            // ID 指定なら要求 ID を使い、名前指定で ID が取れないなら fail-loud。
            const reloginTenantId = loginResponseTenantId(reloginData) ?? requestedTenantId;
            if (!reloginTenantId) {
              printError(
                "Re-login failed: server did not return the tenant ID for the requested tenant.",
              );
              process.exit(1);
            }
            finalTenantId = reloginTenantId;
          }
        }

        const config = loadConfig(globalOpts.profile);
        config.url = validateUrl(globalOpts.url);
        config.token = token;
        if (refreshToken) {
          config.refreshToken = refreshToken;
        } else {
          delete config.refreshToken;
        }
        if (finalTenantId) {
          // Capture association before overwriting tenantId (#213 CodeRabbit).
          const previousTenantId = config.tenantId;
          const previousService = config.service;
          config.tenantId = finalTenantId;
          // NGSILD-Tenant must be a tenant *name* (`^[a-z0-9_]+$`). Saving the
          // UUID tenantId as config.service makes every subsequent command 400
          // (closes #213). Prefer availableTenants[].tenantName when it passes
          // the name regex; if unresolved, keep an existing name-shaped service
          // only when it still belongs to finalTenantId; otherwise clear.
          const rawName = availableTenants?.find((t) => t.tenantId === finalTenantId)
            ?.tenantName;
          const previousServiceBelongsToFinal =
            !!previousService &&
            TENANT_SERVICE_NAME_RE.test(previousService) &&
            (previousTenantId === finalTenantId ||
              availableTenants?.some(
                (t) => t.tenantId === finalTenantId && t.tenantName === previousService,
              ) === true);
          if (rawName && TENANT_SERVICE_NAME_RE.test(rawName)) {
            config.service = rawName;
          } else if (previousServiceBelongsToFinal) {
            config.service = previousService;
          } else {
            delete config.service;
          }
        } else {
          delete config.service;
          delete config.tenantId;
        }
        if (availableTenants && availableTenants.length > 0) {
          config.availableTenants = availableTenants.map((t) => ({
            tenantId: t.tenantId,
            ...(t.tenantName ? { tenantName: t.tenantName } : {}),
            role: t.role,
          }));
        } else {
          delete config.availableTenants;
        }
        saveConfig(config, globalOpts.profile);

        const tenantLabel = finalTenantId
          ? ` (tenant: ${
              availableTenants?.find((t) => t.tenantId === finalTenantId)?.tenantName
              // 単一メンバーシップで --tenant <name> をサーバー検証した場合、availableTenants が無いため
              // フラグの名前を表示する（--tenant-id は ID のまま）。
              ?? (!tenantIdFlag && tenantNameOrIdFlag ? tenantNameOrIdFlag : undefined)
              ?? finalTenantId
            })`
          : "";
        printSuccess(`Login successful${tenantLabel}. Token saved to config.`);
      }),
    );
}

function createLogoutCommand(): Command {
  return new Command("logout")
    .description("Clear saved authentication token and notify the server")
    .action(
      withErrorHandler(async (...args: unknown[]) => {
        const cmd = args[args.length - 1] as Command;
        const globalOpts = resolveOptions(cmd);
        const config = loadConfig(globalOpts.profile);

        // Try to notify server (best effort)
        if (config.token && globalOpts.url) {
          try {
            const client = createClient(cmd);
            await client.rawRequest("POST", "/auth/logout");
          } catch {
            // Ignore errors - token may already be invalid
          }
        }

        delete config.token;
        delete config.refreshToken;
        saveConfig(config, globalOpts.profile);
        printSuccess("Logged out. Token cleared from config.");
      }),
    );
}

function createMeAction() {
  return withErrorHandler(async (...args: unknown[]) => {
    const cmd = args[args.length - 1] as Command;
    const globalOpts = resolveOptions(cmd);

    if (!globalOpts.token && !globalOpts.apiKey) {
      printInfo("Not logged in. Use `geonic auth login` to authenticate.");
      return;
    }

    const client = createClient(cmd);
    const format = getFormat(cmd);
    const response = await client.rawRequest("GET", "/me");
    outputResponse(response, format);

    // Suppress additional human-readable logs for structured formats
    if (format && format !== "table") {
      return;
    }

    // Show token expiry if token exists (re-read in case of auto-refresh)
    const latestConfig = loadConfig(globalOpts.profile);
    if (latestConfig.token) {
      const status = getTokenStatus(latestConfig.token);
      if (status.expiresAt) {
        if (status.isExpired) {
          printError(`Token expires: ${status.expiresAt.toISOString()} (expired)`);
        } else if (status.isExpiringSoon) {
          printWarning(
            `Token expires: ${status.expiresAt.toISOString()} (${formatDuration(status.remainingMs!)} remaining)`,
          );
        } else {
          printInfo(
            `Token expires: ${status.expiresAt.toISOString()} (${formatDuration(status.remainingMs!)} remaining)`,
          );
        }
      }
    }

    // Show current profile
    const profileName = globalOpts.profile ?? getCurrentProfile();
    printInfo(`Profile: ${profileName}`);
  });
}

async function fetchNonce(
  baseUrl: string,
  apiKey: string,
): Promise<{ nonce: string; challenge: string; difficulty: number }> {
  const origin = new URL(baseUrl).origin;
  const url = new URL("/auth/nonce", baseUrl).toString();
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Origin": origin,
    },
    body: JSON.stringify({ api_key: apiKey }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Nonce request failed: ${text || `HTTP ${response.status}`}`);
  }

  return (await response.json()) as { nonce: string; challenge: string; difficulty: number };
}

function createNonceCommand(): Command {
  return new Command("nonce")
    .description("Request a nonce and Proof-of-Work challenge (step 1 of API key to JWT exchange)")
    .option("--api-key <key>", "API key to get nonce for")
    .action(
      withErrorHandler(async (...args: unknown[]) => {
        const cmd = args[args.length - 1] as Command;
        const nonceOpts = cmd.opts() as { apiKey?: string };
        const globalOpts = resolveOptions(cmd);
        const apiKey = nonceOpts.apiKey ?? globalOpts.apiKey;

        if (!apiKey) {
          printError("API key is required. Use --api-key or configure it with `geonic config set api-key <key>`.");
          process.exit(1);
        }
        if (!globalOpts.url) {
          printError("No URL configured. Use `geonic config set url <url>` or pass --url.");
          process.exit(1);
        }

        const baseUrl = validateUrl(globalOpts.url);
        const data = await fetchNonce(baseUrl, apiKey);
        const format = getFormat(cmd);
        outputResponse({ status: 200, headers: new Headers(), data }, format);
      }),
    );
}

function hasLeadingZeroBits(hash: Buffer, bits: number): boolean {
  const fullBytes = Math.floor(bits / 8);
  const remainingBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (hash[i] !== 0) return false;
  }
  if (remainingBits > 0) {
    const mask = 0xff << (8 - remainingBits);
    if ((hash[fullBytes] & mask) !== 0) return false;
  }
  return true;
}

const MAX_POW_ITERATIONS = 10_000_000;

function solvePoW(challenge: string, difficulty: number): number {
  for (let nonce = 0; nonce < MAX_POW_ITERATIONS; nonce++) {
    const hash = createHash("sha256")
      .update(`${challenge}${nonce}`)
      .digest();
    if (hasLeadingZeroBits(hash, difficulty)) return nonce;
  }
  throw new Error(`PoW could not be solved within ${MAX_POW_ITERATIONS} iterations`);
}

function createPlatformLoginCommand(): Command {
  return new Command("platform-login")
    .description(
      "Exchange current AWS IAM credentials (SigV4) for a 15-minute platform_admin token",
    )
    .option("--aws-profile <profile>", "AWS shared-credentials profile name")
    .option("--aws-region <region>", "AWS region for SigV4 (else AWS_REGION, else profile region)")
    .action(
      withErrorHandler(async (...args: unknown[]) => {
        const cmd = args[args.length - 1] as Command;
        const platOpts = cmd.opts() as { awsProfile?: string; awsRegion?: string };
        const globalOpts = resolveOptions(cmd);

        if (!globalOpts.url) {
          printError("No URL configured. Use `geonic config set url <url>` or pass --url.");
          process.exit(1);
        }

        let baseUrl: string;
        try {
          baseUrl = validateUrl(globalOpts.url);
        } catch (err) {
          printError((err as Error).message);
          process.exit(1);
        }

        let region: string;
        try {
          region = resolveAwsRegion({
            awsRegion: platOpts.awsRegion,
            awsProfile: platOpts.awsProfile,
          });
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }

        const dryRun = !!(cmd.optsWithGlobals() as { dryRun?: boolean }).dryRun;

        let result: Awaited<ReturnType<typeof requestPlatformToken>>;
        try {
          result = await requestPlatformToken({
            baseUrl,
            region,
            awsProfile: platOpts.awsProfile,
            dryRun,
          });
        } catch (err) {
          if (err instanceof PlatformLoginError) {
            printError(err.message);
            process.exit(1);
          }
          throw err;
        }

        if (result.dryRunCurl) {
          console.log(result.dryRunCurl);
          return;
        }

        const data = result.data!;
        const config = loadConfig(globalOpts.profile);
        config.url = baseUrl;
        config.token = data.accessToken;
        // platform_admin has no refresh and must not trigger auto-reauth (DESIGN).
        delete config.refreshToken;
        delete config.clientId;
        delete config.clientSecret;
        // platform_admin is tenantless — mirror auth login's tenantless branch.
        delete config.service;
        delete config.tenantId;
        delete config.availableTenants;
        saveConfig(config, globalOpts.profile);

        printSuccess(
          `Platform login successful (platform_admin). Token saved to config. ${formatExpiresInLabel(data.expiresIn)}`,
        );
      }),
    );
}

function createTokenExchangeCommand(): Command {
  return new Command("token-exchange")
    .description("Exchange an API key for a session JWT (fetches nonce, solves PoW, returns token)")
    .option("--api-key <key>", "API key to exchange")
    .option("--save", "Save the obtained token to profile config")
    .action(
      withErrorHandler(async (...args: unknown[]) => {
        const cmd = args[args.length - 1] as Command;
        const exchangeOpts = cmd.opts() as { apiKey?: string; save?: boolean };
        const globalOpts = resolveOptions(cmd);
        const apiKey = exchangeOpts.apiKey ?? globalOpts.apiKey;

        if (!apiKey) {
          printError("API key is required. Use --api-key or configure it with `geonic config set api-key <key>`.");
          process.exit(1);
        }
        if (!globalOpts.url) {
          printError("No URL configured. Use `geonic config set url <url>` or pass --url.");
          process.exit(1);
        }

        const baseUrl = validateUrl(globalOpts.url);
        const origin = new URL(baseUrl).origin;

        // Step 1: Get nonce
        const nonceData = await fetchNonce(baseUrl, apiKey);

        printInfo(`Nonce received. Solving PoW (difficulty=${nonceData.difficulty})...`);

        // Step 2: Solve PoW
        const powNonce = solvePoW(nonceData.challenge, nonceData.difficulty);

        // Step 3: Exchange for JWT
        const tokenUrl = new URL("/oauth/token", baseUrl).toString();
        const tokenResponse = await fetch(tokenUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Origin": origin,
          },
          body: JSON.stringify({
            grant_type: "api_key",
            api_key: apiKey,
            nonce: nonceData.nonce,
            proof: String(powNonce),
          }),
        });

        if (!tokenResponse.ok) {
          const text = await tokenResponse.text();
          throw new Error(`Token exchange failed: ${text || `HTTP ${tokenResponse.status}`}`);
        }

        const tokenData = (await tokenResponse.json()) as {
          access_token: string;
          token_type: string;
          expires_in?: number;
        };

        if (exchangeOpts.save) {
          const config = loadConfig(globalOpts.profile);
          config.url = baseUrl;
          config.token = tokenData.access_token;
          saveConfig(config, globalOpts.profile);
          printSuccess("Token exchange successful. Token saved to config.");
        } else {
          const format = getFormat(cmd);
          outputResponse({ status: tokenResponse.status, headers: tokenResponse.headers, data: tokenData }, format);
          printSuccess("Token exchange successful.");
        }
      }),
    );
}

export function registerAuthCommands(program: Command): void {
  // auth command group with login/logout subcommands
  const auth = program
    .command("auth")
    .description("Manage authentication");

  const login = createLoginCommand();
  addExamples(login, [
    {
      description: "Interactive login (email/password prompt)",
      command: "geonic auth login",
    },
    {
      description: "Login with OAuth client credentials",
      command:
        "geonic auth login --client-credentials --client-id MY_ID --client-secret MY_SECRET",
    },
    {
      description: "Login to a tenant by name or ID (multi-tenant accounts)",
      command: "geonic auth login --tenant miya",
    },
    {
      description: "Login by tenant ID only (rejects names — use --tenant for names)",
      command: "geonic auth login --tenant-id 7f3b1c-abcd-...",
    },
    {
      description: "Login via the --service flag (accepts name or ID, same as --tenant)",
      command: "geonic auth login -s demo_smartcity",
    },
  ]);
  auth.addCommand(login);

  const logout = createLogoutCommand();
  addExamples(logout, [
    {
      description: "Clear saved authentication token",
      command: "geonic auth logout",
    },
    {
      description: "Logout from a specific profile",
      command: "geonic auth logout --profile staging",
    },
  ]);
  auth.addCommand(logout);

  const nonce = createNonceCommand();
  addExamples(nonce, [
    {
      description: "Get a nonce for API key authentication",
      command: "geonic auth nonce --api-key gdb_abcdef...",
    },
    {
      description: "Use a pre-configured API key",
      command: "geonic auth nonce",
    },
  ]);
  auth.addCommand(nonce);

  const tokenExchange = createTokenExchangeCommand();
  addExamples(tokenExchange, [
    {
      description: "Exchange API key for a JWT and save it to the active profile",
      command: "geonic auth token-exchange --api-key gdb_abcdef... --save",
    },
    {
      description: "Exchange and print the JWT without saving",
      command: "geonic auth token-exchange --api-key gdb_abcdef...",
    },
    {
      description: "Use a pre-configured API key and save the resulting token",
      command: "geonic auth token-exchange --save",
    },
  ]);
  auth.addCommand(tokenExchange);

  const platformLogin = createPlatformLoginCommand();
  addExamples(platformLogin, [
    {
      description: "Exchange current AWS IAM credentials for a platform_admin token",
      command: "geonic auth platform-login --aws-region ap-northeast-1",
    },
    {
      description: "Use a named AWS profile",
      command: "geonic auth platform-login --aws-profile geonic-ops --aws-region ap-northeast-1",
    },
    {
      description: "Dry-run: print SigV4 curl (Authorization value masked)",
      command: "geonic auth platform-login --aws-region ap-northeast-1 --dry-run",
    },
  ]);
  auth.addCommand(platformLogin);

  auth.addCommand(createForgotPasswordCommand());

  // me command (top-level, maps to /me API endpoint)
  const me = program
    .command("me")
    .description("Display current authenticated user and manage user resources");

  // Default action: show user info when no subcommand is given
  const meInfo = me
    .command("info", { isDefault: true, hidden: true })
    .description("Display current authenticated user")
    .action(createMeAction());

  addExamples(me, [
    {
      description: "Show current user info",
      command: "geonic me",
    },
    {
      description: "List your OAuth clients",
      command: "geonic me oauth-clients list",
    },
    {
      description: "List your API keys",
      command: "geonic me api-keys list",
    },
    {
      description: "Change your password",
      command: "geonic me password",
    },
  ]);

  addExamples(meInfo, [
    {
      description: "Show current user info",
      command: "geonic me",
    },
  ]);

  // Add me oauth-clients subcommands
  addMeOAuthClientsSubcommand(me);

  // Add me api-keys subcommands
  addMeApiKeysSubcommand(me);

  // Add me password subcommand
  addMePasswordSubcommand(me);

  // Add me policies subcommands
  addMePoliciesSubcommand(me);

  // Backward-compatible hidden aliases
  program.addCommand(createLoginCommand(), { hidden: true });
  program.addCommand(createLogoutCommand(), { hidden: true });

  const hiddenWhoami = new Command("whoami")
    .description("Display current authenticated user")
    .action(createMeAction());
  program.addCommand(hiddenWhoami, { hidden: true });
}
