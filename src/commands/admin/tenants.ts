import type { Command } from "commander";
import { withErrorHandler, createClient, getFormat, outputResponse, parseNonNegativeInt, fetchPaginatedList } from "../../helpers.js";
import { parseJsonInput } from "../../input.js";
import { printSuccess } from "../../output.js";
import { addExamples, addNotes } from "../help.js";

/** Ensure body.settings is a mutable plain object (preserve existing keys). */
function ensureSettings(body: Record<string, unknown>): Record<string, unknown> {
  const existing = body.settings;
  const settings: Record<string, unknown> =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  body.settings = settings;
  return settings;
}

/**
 * Apply --allowed-origins flag to body.settings.allowedOrigins.
 * Empty string → []. Wildcard / max-length validation is left to the server.
 */
function applyAllowedOriginsFlag(
  body: Record<string, unknown>,
  opts: { allowedOrigins?: string },
): void {
  if (opts.allowedOrigins === undefined) return;
  const origins = opts.allowedOrigins
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  ensureSettings(body).allowedOrigins = origins;
}

/** Parse strict true/false for tenant settings boolean flags. */
function parseTrueFalse(flagName: string, value: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`--${flagName} must be true or false.`);
}

/**
 * Apply a boolean settings flag (e.g. --cadde-enabled → settings.caddeEnabled).
 * Only the literal strings "true" / "false" are accepted.
 */
function applyBooleanSettingsFlag(
  body: Record<string, unknown>,
  key: "caddeEnabled" | "requireDataModel",
  raw: string | undefined,
  flagName: string,
): void {
  if (raw === undefined) return;
  ensureSettings(body)[key] = parseTrueFalse(flagName, raw);
}

type TenantSettingsOpts = {
  allowedOrigins?: string;
  caddeEnabled?: string;
  requireDataModel?: string;
};

/**
 * Validate boolean settings flags before parseJsonInput (interactive / stdin).
 * Rejects near-miss values without waiting on JSON parsing.
 */
function validateBooleanSettingsFlags(opts: TenantSettingsOpts): void {
  if (opts.caddeEnabled !== undefined) {
    parseTrueFalse("cadde-enabled", opts.caddeEnabled);
  }
  if (opts.requireDataModel !== undefined) {
    parseTrueFalse("require-data-model", opts.requireDataModel);
  }
}

/** Merge all tenant settings CLI flags into body.settings. */
function applyTenantSettingsFlags(
  body: Record<string, unknown>,
  opts: TenantSettingsOpts,
): void {
  applyAllowedOriginsFlag(body, opts);
  applyBooleanSettingsFlag(body, "caddeEnabled", opts.caddeEnabled, "cadde-enabled");
  applyBooleanSettingsFlag(
    body,
    "requireDataModel",
    opts.requireDataModel,
    "require-data-model",
  );
}

export function registerTenantsCommand(parent: Command): void {
  const tenants = parent
    .command("tenants")
    .description("Manage tenants");

  // tenants list
  const list = tenants
    .command("list")
    .description("List all tenants in the system, including their status and configuration")
    .option("--limit <n>", "Maximum number of results", parseNonNegativeInt)
    .option("--offset <n>", "Skip N results", parseNonNegativeInt)
    .action(
      withErrorHandler(async (_opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        const format = getFormat(cmd);
        const response = await fetchPaginatedList(client, "/admin/tenants", cmd.opts());
        outputResponse(response, format);
      }),
    );

  addExamples(list, [
    {
      description: "List all tenants",
      command: "geonic admin tenants list",
    },
    {
      description: "List tenants in table format",
      command: "geonic admin tenants list --format table",
    },
    {
      description: "List with pagination",
      command: "geonic admin tenants list --limit 50 --offset 100",
    },
  ]);

  // tenants get
  const get = tenants
    .command("get <id>")
    .description("Get a tenant's details — name, description, status, and creation date")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        const format = getFormat(cmd);
        const response = await client.rawRequest(
          "GET",
          `/admin/tenants/${encodeURIComponent(String(id))}`,
        );
        outputResponse(response, format);
      }),
    );

  addExamples(get, [
    {
      description: "Get tenant details by ID",
      command: "geonic admin tenants get <tenant-id>",
    },
    {
      description: "Get tenant details in table format",
      command: "geonic admin tenants get <tenant-id> --format table",
    },
  ]);

  // tenants quotas / usage / ip-restrictions / deletion-report
  const tenantPath = (id: unknown, sub: string) =>
    `/admin/tenants/${encodeURIComponent(String(id))}/${sub}`;

  const quotas = tenants
    .command("quotas <id> [json]")
    .description("Show a tenant's quotas, or update them when JSON (inline, @file or -) is given")
    .action(
      withErrorHandler(async (id: unknown, json: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        if (json === undefined) {
          outputResponse(await client.rawRequest("GET", tenantPath(id, "quotas")), getFormat(cmd));
          return;
        }
        const body = await parseJsonInput(String(json));
        outputResponse(
          await client.rawRequest("PUT", tenantPath(id, "quotas"), { body }),
          getFormat(cmd),
        );
      }),
    );
  addExamples(quotas, [
    { description: "Show quotas", command: "geonic admin tenants quotas <tenant-id>" },
    {
      description: "Update quotas from a file",
      command: "geonic admin tenants quotas <tenant-id> @quotas.json",
    },
  ]);

  const usage = tenants
    .command("usage <id>")
    .description("Show a tenant's usage history")
    .option("--start-date <date>", "Start date (YYYY-MM-DD)")
    .option("--end-date <date>", "End date (YYYY-MM-DD)")
    .option("--limit <n>", "Maximum number of records", parseNonNegativeInt)
    .action(
      withErrorHandler(async (id: unknown, opts: Record<string, unknown>, cmd: Command) => {
        const client = createClient(cmd);
        const params: Record<string, string> = {};
        if (opts.startDate) params.startDate = String(opts.startDate);
        if (opts.endDate) params.endDate = String(opts.endDate);
        if (opts.limit !== undefined) params.limit = String(opts.limit);
        outputResponse(
          await client.rawRequest("GET", tenantPath(id, "usage"), { params }),
          getFormat(cmd),
        );
      }),
    );
  addExamples(usage, [
    { description: "Show recent usage", command: "geonic admin tenants usage <tenant-id> --limit 30" },
  ]);

  const ipRestrictions = tenants
    .command("ip-restrictions <id> [json]")
    .description("Show a tenant's IP restrictions, or set them when JSON (inline, @file or -) is given")
    .option("--delete", "Remove the tenant-level IP restrictions")
    .action(
      withErrorHandler(async (id: unknown, json: unknown, opts: Record<string, unknown>, cmd: Command) => {
        const client = createClient(cmd);
        if (opts.delete) {
          await client.rawRequest("DELETE", tenantPath(id, "ip-restrictions"));
          printSuccess("IP restrictions removed.");
          return;
        }
        if (json === undefined) {
          outputResponse(
            await client.rawRequest("GET", tenantPath(id, "ip-restrictions")),
            getFormat(cmd),
          );
          return;
        }
        const body = await parseJsonInput(String(json));
        outputResponse(
          await client.rawRequest("PUT", tenantPath(id, "ip-restrictions"), { body }),
          getFormat(cmd),
        );
      }),
    );
  addExamples(ipRestrictions, [
    { description: "Show IP restrictions", command: "geonic admin tenants ip-restrictions <tenant-id>" },
    {
      description: "Restrict the Admin API to one CIDR",
      command:
        "geonic admin tenants ip-restrictions <tenant-id> '{scope:\"admin\",allowedIps:[\"203.0.113.0/24\"]}'",
    },
    { description: "Remove restrictions", command: "geonic admin tenants ip-restrictions <tenant-id> --delete" },
  ]);

  const deletionReport = tenants
    .command("deletion-report <id>")
    .description("Show the deletion report of a tenant")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        outputResponse(
          await client.rawRequest("GET", tenantPath(id, "deletion-report")),
          getFormat(cmd),
        );
      }),
    );
  addExamples(deletionReport, [
    { description: "Show deletion report", command: "geonic admin tenants deletion-report <tenant-id>" },
  ]);

  // tenants create
  const create = tenants
    .command("create [json]")
    .summary("Create a new tenant")
    .description(
      "Create a new tenant\n\n" +
        "JSON payload example:\n" +
        "  {\n" +
        '    "name": "production",\n' +
        '    "description": "Production environment tenant"\n' +
        "  }",
    )
    .option(
      "--allowed-origins <origins>",
      "Comma-separated allowed origins for CORS (empty string = deny all, '*' = allow all)",
    )
    .option(
      "--cadde-enabled <true|false>",
      "Enable or disable /cadde/** for this tenant (settings.caddeEnabled)",
    )
    .option(
      "--require-data-model <true|false>",
      "Require an active data model for entity writes (settings.requireDataModel)",
    )
    .action(
      withErrorHandler(async (json: unknown, _opts: unknown, cmd: Command) => {
        const opts = cmd.opts() as TenantSettingsOpts;
        validateBooleanSettingsFlags(opts);
        const body = (await parseJsonInput(json as string | undefined)) as Record<string, unknown>;
        applyTenantSettingsFlags(body, opts);
        const client = createClient(cmd);
        const format = getFormat(cmd);
        const response = await client.rawRequest("POST", "/admin/tenants", {
          body,
        });
        outputResponse(response, format);
        printSuccess("Tenant created.");
      }),
    );

  addNotes(create, [
    "--allowed-origins maps to settings.allowedOrigins (CORS).",
    "  Unset = allow all origins (backward-compatible default).",
    "  '' (empty string) = explicit empty array — deny all.",
    "  '*' = wildcard — allow all origins (including non-browser clients).",
    "  Otherwise = comma-separated list of origins (max 50), each either an exact match",
    "  or a subdomain wildcard 'https://*.example.com' (matches https://a.example.com and",
    "  https://a.b.example.com; does NOT match the apex https://example.com or a hyphenated",
    "  domain like https://evil-example.com; scheme and port must match exactly).",
    "--cadde-enabled maps to settings.caddeEnabled (geonicdb #3580).",
    "  true = opt-in; CADDE routes are reachable when CADDE is configured.",
    "  false / unset = /cadde/** returns 403.",
    "  Only the literals true and false are accepted.",
    "--require-data-model maps to settings.requireDataModel (geonicdb #3478).",
    "  true = entity writes require an active data model for every type.",
    "  false / unset = skip model check (server default).",
    "  Only the literals true and false are accepted.",
  ]);

  addExamples(create, [
    {
      description: "Create with inline JSON",
      command: `geonic admin tenants create '{"name":"my-tenant","description":"My first tenant"}'`,
    },
    {
      description: "Minimal (name only)",
      command: `geonic admin tenants create '{"name":"production"}'`,
    },
    {
      description: "Create from a JSON file",
      command: "geonic admin tenants create @tenant.json",
    },
    {
      description: "Create from stdin pipe",
      command: "cat tenant.json | geonic admin tenants create",
    },
    {
      description: "Interactive mode (omit JSON argument)",
      command: "geonic admin tenants create",
    },
    {
      description: "Restrict CORS allowed origins on creation",
      command: `geonic admin tenants create '{"name":"production"}' --allowed-origins "https://app.example.com,https://admin.example.com"`,
    },
    {
      description: "Enable CADDE routes for the new tenant",
      command: `geonic admin tenants create '{"name":"cadde-tenant"}' --cadde-enabled true`,
    },
    {
      description: "Require data models on entity writes",
      command: `geonic admin tenants create '{"name":"strict"}' --require-data-model true`,
    },
  ]);

  // tenants update
  const update = tenants
    .command("update <id> [json]")
    .summary("Update a tenant")
    .description(
      "Update a tenant\n\n" +
        "JSON payload: only specified fields are updated.\n" +
        '  e.g. {"name": "new-name", "description": "Updated description"}',
    )
    .option(
      "--allowed-origins <origins>",
      "Comma-separated allowed origins for CORS (empty string = deny all, '*' = allow all)",
    )
    .option(
      "--cadde-enabled <true|false>",
      "Enable or disable /cadde/** for this tenant (settings.caddeEnabled)",
    )
    .option(
      "--require-data-model <true|false>",
      "Require an active data model for entity writes (settings.requireDataModel)",
    )
    .action(
      withErrorHandler(
        async (id: unknown, json: unknown, _opts: unknown, cmd: Command) => {
          const opts = cmd.opts() as TenantSettingsOpts;
          validateBooleanSettingsFlags(opts);
          const body = (await parseJsonInput(json as string | undefined)) as Record<string, unknown>;
          applyTenantSettingsFlags(body, opts);
          const client = createClient(cmd);
          const format = getFormat(cmd);
          const response = await client.rawRequest(
            "PATCH",
            `/admin/tenants/${encodeURIComponent(String(id))}`,
            { body },
          );
          outputResponse(response, format);
          printSuccess("Tenant updated.");
        },
      ),
    );

  addNotes(update, [
    "--allowed-origins maps to settings.allowedOrigins (CORS).",
    "  '' (empty string) = explicit empty array — deny all.",
    "  '*' = wildcard — allow all origins (including non-browser clients).",
    "  Otherwise = comma-separated list of origins (max 50), each either an exact match",
    "  or a subdomain wildcard 'https://*.example.com' (matches https://a.example.com and",
    "  https://a.b.example.com; does NOT match the apex https://example.com or a hyphenated",
    "  domain like https://evil-example.com; scheme and port must match exactly).",
    "  Existing settings.* keys in JSON payload are preserved.",
    "--cadde-enabled maps to settings.caddeEnabled (geonicdb #3580).",
    "  true = opt-in; CADDE routes are reachable when CADDE is configured.",
    "  false = /cadde/** returns 403.",
    "  Only the literals true and false are accepted.",
    "--require-data-model maps to settings.requireDataModel (geonicdb #3478).",
    "  true = entity writes require an active data model for every type.",
    "  false = skip model check.",
    "  Only the literals true and false are accepted.",
  ]);

  addExamples(update, [
    {
      description: "Update description with inline JSON",
      command: `geonic admin tenants update <tenant-id> '{"description":"Updated description"}'`,
    },
    {
      description: "Rename a tenant",
      command: `geonic admin tenants update <tenant-id> '{"name":"new-name"}'`,
    },
    {
      description: "Update from a JSON file",
      command: "geonic admin tenants update <tenant-id> @patch.json",
    },
    {
      description: "Update from stdin pipe",
      command: "cat patch.json | geonic admin tenants update <tenant-id>",
    },
    {
      description: "Interactive mode",
      command: "geonic admin tenants update <tenant-id>",
    },
    {
      description: "Restrict CORS to a single origin",
      command: `geonic admin tenants update <tenant-id> --allowed-origins "https://app.example.com"`,
    },
    {
      description: "Allow all origins (wildcard)",
      command: `geonic admin tenants update <tenant-id> --allowed-origins "*"`,
    },
    {
      description: "Deny all origins (empty array)",
      command: `geonic admin tenants update <tenant-id> --allowed-origins ""`,
    },
    {
      description: "Enable CADDE routes for the tenant",
      command: `geonic admin tenants update <tenant-id> '{}' --cadde-enabled true`,
    },
    {
      description: "Disable CADDE routes (403 on /cadde/**)",
      command: `geonic admin tenants update <tenant-id> '{}' --cadde-enabled false`,
    },
    {
      description: "Require data models on entity writes",
      command: `geonic admin tenants update <tenant-id> '{}' --require-data-model true`,
    },
  ]);

  // tenants delete
  const del = tenants
    .command("delete <id>")
    .description("Permanently delete a tenant and all its associated data. This action cannot be undone")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        await client.rawRequest(
          "DELETE",
          `/admin/tenants/${encodeURIComponent(String(id))}`,
        );
        printSuccess("Tenant deleted.");
      }),
    );

  addExamples(del, [
    {
      description: "Delete a tenant by ID",
      command: "geonic admin tenants delete <tenant-id>",
    },
    {
      description: "Delete with verbose output to confirm",
      command: "geonic admin tenants delete <tenant-id> --verbose",
    },
  ]);

  // tenants activate
  const activate = tenants
    .command("activate <id>")
    .description("Activate a tenant, restoring API access for all its users")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        await client.rawRequest(
          "POST",
          `/admin/tenants/${encodeURIComponent(String(id))}/activate`,
        );
        printSuccess("Tenant activated.");
      }),
    );

  addExamples(activate, [
    {
      description: "Activate a deactivated tenant",
      command: "geonic admin tenants activate <tenant-id>",
    },
  ]);

  // tenants deactivate
  const deactivate = tenants
    .command("deactivate <id>")
    .description("Deactivate a tenant, blocking API access for all its users until reactivated")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        await client.rawRequest(
          "POST",
          `/admin/tenants/${encodeURIComponent(String(id))}/deactivate`,
        );
        printSuccess("Tenant deactivated.");
      }),
    );

  addExamples(deactivate, [
    {
      description: "Deactivate a tenant to temporarily suspend access",
      command: "geonic admin tenants deactivate <tenant-id>",
    },
  ]);

  // tenants users — list members of a tenant
  const users = tenants
    .command("users <tenant-id>")
    .description("List users who are members of a tenant")
    .option("--limit <n>", "Maximum number of results", parseNonNegativeInt)
    .option("--offset <n>", "Skip N results", parseNonNegativeInt)
    .action(
      withErrorHandler(async (tenantId: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        const format = getFormat(cmd);
        const response = await fetchPaginatedList(
          client,
          `/admin/tenants/${encodeURIComponent(String(tenantId))}/users`,
          cmd.opts(),
        );
        outputResponse(response, format);
      }),
    );

  addExamples(users, [
    {
      description: "List members of a tenant",
      command: "geonic admin tenants users <tenant-id>",
    },
    {
      description: "List with pagination",
      command: "geonic admin tenants users <tenant-id> --limit 50 --offset 0",
    },
  ]);

  // tenants add-user — add (or update role of) a user in a tenant
  const addUser = tenants
    .command("add-user <tenant-id> <user-id>")
    .summary("Add a user to a tenant (or update role)")
    .description(
      "Add an existing user to a tenant, or update their membership role if already a member.\n\n" +
        "Maps to PUT /admin/tenants/{tenantId}/users/{userId} (upsert: add or role update).\n" +
        "Role defaults to \"user\" when --role is omitted (server default).\n" +
        "Membership roles: tenant_admin, user.",
    )
    .option("--role <role>", "Membership role: tenant_admin or user (default: user)")
    .action(
      withErrorHandler(
        async (tenantId: unknown, userId: unknown, _opts: unknown, cmd: Command) => {
          const roleOpt = (cmd.opts() as { role?: string }).role;
          const body =
            roleOpt === undefined
              ? undefined
              : { role: parseTenantMemberRole(roleOpt) };
          const client = createClient(cmd);
          const format = getFormat(cmd);
          const path =
            `/admin/tenants/${encodeURIComponent(String(tenantId))}` +
            `/users/${encodeURIComponent(String(userId))}`;
          const response = await client.rawRequest(
            "PUT",
            path,
            body === undefined ? undefined : { body },
          );
          outputResponse(response, format);
          printSuccess("User added to tenant (or membership role updated).");
        },
      ),
    );

  addExamples(addUser, [
    {
      description: "Add a user as a regular member (default role)",
      command: "geonic admin tenants add-user <tenant-id> <user-id>",
    },
    {
      description: "Add a user as tenant_admin (or update an existing member's role)",
      command: "geonic admin tenants add-user <tenant-id> <user-id> --role tenant_admin",
    },
  ]);

  // tenants remove-user — remove a user from a tenant
  const removeUser = tenants
    .command("remove-user <tenant-id> <user-id>")
    .description("Remove a user from a tenant (does not delete the user account)")
    .action(
      withErrorHandler(
        async (tenantId: unknown, userId: unknown, _opts: unknown, cmd: Command) => {
          const client = createClient(cmd);
          const path =
            `/admin/tenants/${encodeURIComponent(String(tenantId))}` +
            `/users/${encodeURIComponent(String(userId))}`;
          await client.rawRequest("DELETE", path);
          printSuccess("User removed from tenant.");
        },
      ),
    );

  addExamples(removeUser, [
    {
      description: "Remove a user from a tenant",
      command: "geonic admin tenants remove-user <tenant-id> <user-id>",
    },
  ]);
}

/** Membership roles accepted by PUT /admin/tenants/{tenantId}/users/{userId}. */
const TENANT_MEMBER_ROLES = ["tenant_admin", "user"] as const;

function parseTenantMemberRole(role: string): (typeof TENANT_MEMBER_ROLES)[number] {
  if (!(TENANT_MEMBER_ROLES as readonly string[]).includes(role)) {
    throw new Error(`--role must be one of: ${TENANT_MEMBER_ROLES.join(", ")}.`);
  }
  return role as (typeof TENANT_MEMBER_ROLES)[number];
}
