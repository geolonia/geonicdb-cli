import { Command } from "commander";
import { withErrorHandler, resolveOptions } from "../helpers.js";
import { validateUrl } from "../config.js";
import { GdbClient } from "../client.js";
import { sanitizeServerText } from "../sanitize.js";
import type { NgsiError } from "../types.js";
import { printSuccess, printError, printInfo } from "../output.js";
import { isInteractive, promptEmail } from "../prompt.js";
import { addExamples, addNotes } from "./help.js";

/** Same limit as the server's `email` field on POST /auth/forgot-password. */
const MAX_EMAIL_LENGTH = 254;

/**
 * POST /auth/forgot-password (geonicdb#4006). Unauthenticated: no token or API key
 * is sent, because the person has usually lost access. The server always answers
 * 202 with an empty body, whether or not the address has an account, so the CLI
 * cannot and does not say whether a mail was sent.
 */
export async function requestPasswordReset(
  baseUrl: string,
  email: string,
  options: { dryRun?: boolean } = {},
): Promise<{ dryRunCurl?: string }> {
  const url = new URL("/auth/forgot-password", baseUrl).toString();
  const headers = { "Content-Type": "application/json" };
  const body = JSON.stringify({ email });
  // A real request sends an email, so --dry-run must stop before fetch.
  if (options.dryRun) {
    return { dryRunCurl: GdbClient.buildCurlCommand("POST", url, headers, body) };
  }
  const response = await fetch(url, { method: "POST", headers, body });
  if (!response.ok) {
    const text = await response.text();
    let err: NgsiError | undefined;
    try {
      err = text ? (JSON.parse(text) as NgsiError) : undefined;
    } catch {
      err = undefined;
    }
    const detail =
      err?.description || err?.detail || err?.error || err?.title || text;
    // A plain Error, not GdbClientError: withErrorHandler replaces a 401 (and some 403s)
    // with a "log in again" hint, which is wrong for a request that sends no credentials.
    // Strip control characters from server text ourselves (#183).
    throw new Error(sanitizeServerText(`Password reset request failed: ${detail ? `${detail} (HTTP ${response.status})` : `HTTP ${response.status}`}`));
  }
  return {};
}

export function createForgotPasswordCommand(): Command {
  const command = new Command("forgot-password")
    .description("Request a password reset email for an account on this deployment")
    .argument("[email]", "Email address of the account (prompted if omitted)")
    .action(
      withErrorHandler(async (...args: unknown[]) => {
        const cmd = args[args.length - 1] as Command;
        const globalOpts = resolveOptions(cmd);

        if (!globalOpts.url) {
          printError("No URL configured. Use `geonic config set url <url>` or pass --url.");
          process.exit(1);
        }
        const baseUrl = validateUrl(globalOpts.url);

        let email = (args[0] as string | undefined)?.trim();
        if (!email) {
          if (!isInteractive()) {
            printError("Email is required. Pass it as an argument in non-interactive mode.");
            process.exit(1);
          }
          email = (await promptEmail()).trim();
        }
        if (!email.includes("@") || email.length > MAX_EMAIL_LENGTH) {
          printError(`Invalid email address (must contain "@" and be at most ${MAX_EMAIL_LENGTH} characters).`);
          process.exit(1);
        }

        const result = await requestPasswordReset(baseUrl, email, { dryRun: globalOpts.dryRun });
        if (result.dryRunCurl) {
          console.log(result.dryRunCurl);
          return;
        }
        printSuccess(
          `Request sent. If ${email} has an account on ${new URL(baseUrl).host}, a password reset email is on its way.`,
        );
        printInfo("The link in the email works once and expires after 1 hour. Then log in with `geonic auth login`.");
      }),
    );

  addNotes(command, [
    "The server gives the same answer whether or not the account exists, so this command never tells you if an email was sent.",
    "No email arrives if the deployment has not turned on password recovery, the account is inactive, or the address is in a reserved domain such as example.com.",
    "The deployment is chosen by the URL (--url or the active profile), for example https://<subdomain>.geonicdb.jp.",
    "Repeated requests for the same address are limited by the server and get the same answer, so wait for the email before asking again.",
    "--dry-run prints the curl command and sends nothing.",
  ]);

  addExamples(command, [
    {
      description: "Request a reset email for an account",
      command: "geonic auth forgot-password person@example.org",
    },
    {
      description: "Prompt for the email address",
      command: "geonic auth forgot-password",
    },
    {
      description: "Request it on a specific deployment",
      command: "geonic auth forgot-password person@example.org --url https://acme.geonicdb.geolonia.com",
    },
  ]);

  return command;
}
