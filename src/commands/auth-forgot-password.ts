import { Command } from "commander";
import { withErrorHandler, resolveOptions } from "../helpers.js";
import { validateUrl } from "../config.js";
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
export async function requestPasswordReset(baseUrl: string, email: string): Promise<void> {
  const url = new URL("/auth/forgot-password", baseUrl).toString();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Password reset request failed: ${text || `HTTP ${response.status}`}`);
  }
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

        await requestPasswordReset(baseUrl, email);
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
