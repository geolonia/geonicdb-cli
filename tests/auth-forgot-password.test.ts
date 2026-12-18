import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTestProgram, runCommand } from "./test-helpers.js";

vi.mock("../src/helpers.js", () => ({
  createClient: vi.fn(),
  getFormat: vi.fn(),
  outputResponse: vi.fn(),
  withErrorHandler: (fn: (...args: unknown[]) => unknown) => fn,
  resolveOptions: vi.fn(),
  parseNonNegativeInt: (value: string): number => Number(value),
  buildPaginationParams: (): Record<string, string> => ({}),
}));

vi.mock("../src/input.js", () => ({
  parseJsonInput: vi.fn(),
}));

vi.mock("../src/output.js", () => ({
  printSuccess: vi.fn(),
  printError: vi.fn(),
  printInfo: vi.fn(),
  printWarning: vi.fn(),
  printOutput: vi.fn(),
  printCount: vi.fn(),
  printApiKeyBox: vi.fn(),
}));

vi.mock("../src/commands/help.js", () => ({
  addExamples: vi.fn(),
  addNotes: vi.fn(),
}));

vi.mock("../src/config.js", () => ({
  loadConfig: vi.fn().mockImplementation(() => ({})),
  saveConfig: vi.fn(),
  validateUrl: vi.fn().mockImplementation((url: string) => url),
  getCurrentProfile: vi.fn().mockReturnValue("default"),
}));

vi.mock("../src/token.js", () => ({
  getTokenStatus: vi.fn().mockReturnValue({}),
  formatDuration: vi.fn(),
}));

vi.mock("../src/oauth.js", () => ({
  clientCredentialsGrant: vi.fn(),
}));

vi.mock("../src/prompt.js", () => ({
  isInteractive: vi.fn().mockReturnValue(true),
  promptPassword: vi.fn(),
  promptEmail: vi.fn(),
}));

import { createClient, resolveOptions } from "../src/helpers.js";
import { printSuccess, printError } from "../src/output.js";
import { promptEmail, isInteractive } from "../src/prompt.js";
import { registerAuthCommands } from "../src/commands/auth.js";

describe("auth forgot-password", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  function makeProgram() {
    return createTestProgram((prog) => {
      registerAuthCommands(prog);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    vi.mocked(isInteractive).mockReturnValue(true);
    vi.mocked(resolveOptions).mockReturnValue({
      url: "https://acme.geonicdb.geolonia.com",
      profile: "default",
      token: "stale-token",
      apiKey: "gdb_key",
    } as never);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("POSTs the email to /auth/forgot-password on the configured deployment", async () => {
    await runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("https://acme.geonicdb.geolonia.com/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "person@example.org" }),
    });
    expect(printSuccess).toHaveBeenCalledWith(
      "Request sent. If person@example.org has an account on acme.geonicdb.geolonia.com, a password reset email is on its way.",
    );
  });

  it("sends no token or API key, and does not use the authenticated client", async () => {
    await runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"]);

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(init.headers).not.toHaveProperty("Authorization");
    expect(init.headers).not.toHaveProperty("X-Api-Key");
    expect(createClient).not.toHaveBeenCalled();
  });

  it("trims the email before sending", async () => {
    await runCommand(makeProgram(), ["auth", "forgot-password", "  person@example.org  "]);

    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ body: JSON.stringify({ email: "person@example.org" }) });
  });

  it("prompts for the email when none is given in an interactive terminal", async () => {
    vi.mocked(promptEmail).mockResolvedValue("prompted@example.org");

    await runCommand(makeProgram(), ["auth", "forgot-password"]);

    expect(promptEmail).toHaveBeenCalled();
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ body: JSON.stringify({ email: "prompted@example.org" }) });
  });

  it("exits without a request when no email is given in a non-interactive terminal", async () => {
    vi.mocked(isInteractive).mockReturnValue(false);

    await expect(runCommand(makeProgram(), ["auth", "forgot-password"])).rejects.toThrow("process.exit");

    expect(printError).toHaveBeenCalledWith("Email is required. Pass it as an argument in non-interactive mode.");
    expect(promptEmail).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an address without @ before sending", async () => {
    await expect(runCommand(makeProgram(), ["auth", "forgot-password", "not-an-email"])).rejects.toThrow(
      "process.exit",
    );

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("accepts an address of exactly 254 characters and rejects 255", async () => {
    const at254 = `${"a".repeat(254 - "@example.org".length)}@example.org`;
    expect(at254).toHaveLength(254);
    await runCommand(makeProgram(), ["auth", "forgot-password", at254]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const at255 = `a${at254}`;
    await expect(runCommand(makeProgram(), ["auth", "forgot-password", at255])).rejects.toThrow("process.exit");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("exits without a request when no URL is configured", async () => {
    vi.mocked(resolveOptions).mockReturnValue({ profile: "default" } as never);

    await expect(runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"])).rejects.toThrow(
      "process.exit",
    );

    expect(printError).toHaveBeenCalledWith("No URL configured. Use `geonic config set url <url>` or pass --url.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails with the server's message on a non-2xx answer", async () => {
    fetchSpy.mockResolvedValue(new Response("Too Many Requests", { status: 429 }));

    await expect(runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"])).rejects.toThrow(
      "Password reset request failed: Too Many Requests (HTTP 429)",
    );
    expect(printSuccess).not.toHaveBeenCalled();
  });

  it("--dry-run prints the curl command and sends nothing", async () => {
    vi.mocked(resolveOptions).mockReturnValue({
      url: "https://acme.geonicdb.geolonia.com",
      profile: "default",
      dryRun: true,
    } as never);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(printSuccess).not.toHaveBeenCalled();
    const printed = String(logSpy.mock.calls[0][0]);
    expect(printed).toContain("curl");
    expect(printed).toContain("https://acme.geonicdb.geolonia.com/auth/forgot-password");
    expect(printed).toContain('{"email":"person@example.org"}');
    logSpy.mockRestore();
  });

  it("shows the description from a JSON error body (e.g. 400 invalid email)", async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: "BadRequest", description: "Invalid email address" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(runCommand(makeProgram(), ["auth", "forgot-password", "a@b"])).rejects.toThrow(
      "Password reset request failed: Invalid email address (HTTP 400)",
    );
  });

  it("strips control characters from the server's error text", async () => {
    fetchSpy.mockResolvedValue(new Response("bad\u001b[31mred", { status: 400 }));

    const error = await runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"]).catch(
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("\u001b");
  });

  it.each([401, 403])(
    "keeps the server's message on %i through the real error handler (no login hint)",
    async (status) => {
      const { withErrorHandler: realWithErrorHandler } =
        await vi.importActual<typeof import("../src/helpers.js")>("../src/helpers.js");
      const { requestPasswordReset } = await import("../src/commands/auth-forgot-password.js");
      fetchSpy.mockResolvedValue(
        new Response(JSON.stringify({ error: "Forbidden", description: "invalid token from proxy" }), { status }),
      );

      const run = realWithErrorHandler(async () => {
        await requestPasswordReset("https://acme.geonicdb.geolonia.com", "person@example.org");
      });
      await expect(run()).rejects.toThrow("process.exit");

      expect(printError).toHaveBeenCalledTimes(1);
      expect(printError).toHaveBeenCalledWith(
        `Password reset request failed: invalid token from proxy (HTTP ${status})`,
      );
    },
  );

  it("falls back to the HTTP status when the error answer has no body", async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 503 }));

    await expect(runCommand(makeProgram(), ["auth", "forgot-password", "person@example.org"])).rejects.toThrow(
      "Password reset request failed: HTTP 503",
    );
  });
});
