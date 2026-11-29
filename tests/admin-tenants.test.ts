import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockClient, mockResponse, createTestProgram, runCommand } from "./test-helpers.js";
import type { MockClient } from "./test-helpers.js";

vi.mock("../src/helpers.js", () => ({
  createClient: vi.fn(),
  getFormat: vi.fn(),
  outputResponse: vi.fn(),
  withErrorHandler: (fn: (...args: unknown[]) => unknown) => fn,
  resolveOptions: vi.fn(),
  parseNonNegativeInt: (value: string): number => {
    if (!/^\d+$/.test(value)) throw new Error("Invalid non-negative integer");
    return Number(value);
  },
  buildPaginationParams: (opts: { limit?: number; offset?: number }): Record<string, string> => {
    const params: Record<string, string> = {};
    if (opts.limit !== undefined) params["limit"] = String(opts.limit);
    if (opts.offset !== undefined) params["offset"] = String(opts.offset);
    return params;
  },
  // Single-request passthrough; the real page-following logic is unit-tested
  // in tests/helpers.test.ts against the unmocked implementation.
  fetchPaginatedList: async (
    client: { rawRequest: (method: string, path: string, options?: unknown) => Promise<unknown> },
    path: string,
    opts: { limit?: number; offset?: number },
    extraParams: Record<string, string> = {},
  ): Promise<unknown> => {
    const params: Record<string, string> = { ...extraParams };
    if (opts.limit !== undefined) params["limit"] = String(opts.limit);
    if (opts.offset !== undefined) params["offset"] = String(opts.offset);
    return client.rawRequest("GET", path, { params });
  },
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
}));

vi.mock("../src/commands/help.js", () => ({
  addExamples: vi.fn(),
  addNotes: vi.fn(),
}));

import { createClient, getFormat, outputResponse } from "../src/helpers.js";
import { parseJsonInput } from "../src/input.js";
import { printSuccess } from "../src/output.js";
import { DryRunSignal, GdbClient } from "../src/client.js";
import { registerTenantsCommand } from "../src/commands/admin/tenants.js";

describe("admin tenants commands", () => {
  let client: MockClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = createMockClient();
    vi.mocked(createClient).mockReturnValue(client as never);
    vi.mocked(getFormat).mockReturnValue("json");
  });

  function makeProgram() {
    return createTestProgram((prog) => {
      const admin = prog.command("admin");
      registerTenantsCommand(admin);
    });
  }

  describe("tenants list", () => {
    it("calls rawRequest GET /admin/tenants", async () => {
      client.rawRequest.mockResolvedValue(mockResponse([{ id: "t1" }]));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "list"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants", { params: {} });
      expect(outputResponse).toHaveBeenCalled();
    });

    it("forwards --limit and --offset", async () => {
      client.rawRequest.mockResolvedValue(mockResponse([]));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "list", "--limit", "10", "--offset", "5"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants", {
        params: { limit: "10", offset: "5" },
      });
    });
  });

  describe("tenants get", () => {
    it("calls rawRequest GET /admin/tenants/{id}", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "get", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1");
      expect(outputResponse).toHaveBeenCalled();
    });

    it("encodes special characters in id", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({ id: "urn:t:1" }));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "get", "urn:t:1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/urn%3At%3A1");
    });
  });

  describe("tenants create", () => {
    it("posts body and prints success", async () => {
      const body = { name: "new-tenant" };
      vi.mocked(parseJsonInput).mockResolvedValue(body);
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t2" }, 201));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "create", '{"name":"new-tenant"}']);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", { body });
      expect(outputResponse).toHaveBeenCalled();
      expect(printSuccess).toHaveBeenCalledWith("Tenant created.");
    });

    it("merges --allowed-origins into settings", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "production" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t2" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"production"}',
        "--allowed-origins",
        "https://a.example.com,https://b.example.com",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "production",
          settings: {
            allowedOrigins: ["https://a.example.com", "https://b.example.com"],
          },
        },
      });
    });

    it("preserves existing settings keys when merging --allowed-origins", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({
        name: "production",
        settings: { someOtherFlag: true },
      });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t2" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"production","settings":{"someOtherFlag":true}}',
        "--allowed-origins",
        "https://app.example.com",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "production",
          settings: {
            someOtherFlag: true,
            allowedOrigins: ["https://app.example.com"],
          },
        },
      });
    });

    it("treats wildcard --allowed-origins as ['*'] on create", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "dev" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t3" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"dev"}',
        "--allowed-origins",
        "*",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: { name: "dev", settings: { allowedOrigins: ["*"] } },
      });
    });

    it("treats empty --allowed-origins as [] on create", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "locked" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t4" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"locked"}',
        "--allowed-origins",
        "",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: { name: "locked", settings: { allowedOrigins: [] } },
      });
    });

    it("merges --allowed-origins into stdin/interactive body (no JSON arg)", async () => {
      // Simulates `cat tenant.json | geonic admin tenants create --allowed-origins ...`
      // and the TTY interactive case — both are routed through parseJsonInput(undefined).
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "from-stdin" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t5" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        "--allowed-origins",
        "https://app.example.com",
      ]);
      expect(parseJsonInput).toHaveBeenCalledWith(undefined);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "from-stdin",
          settings: { allowedOrigins: ["https://app.example.com"] },
        },
      });
    });

    it("falls back to parseJsonInput when no json and no --allowed-origins on create", async () => {
      const body = { name: "interactive" };
      vi.mocked(parseJsonInput).mockResolvedValue(body);
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t6" }, 201));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "create"]);
      expect(parseJsonInput).toHaveBeenCalledWith(undefined);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", { body });
    });

    it("does not add settings when --cadde-enabled and --require-data-model are omitted on create", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "plain" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t6b" }, 201));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "create", '{"name":"plain"}']);
      const body = (client.rawRequest.mock.calls[0][2] as { body: Record<string, unknown> }).body;
      expect(body).toEqual({ name: "plain" });
      expect(body).not.toHaveProperty("settings");
    });

    it("does not mix caddeEnabled/requireDataModel when creating with --allowed-origins alone", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "cors-only" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t6c" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"cors-only"}',
        "--allowed-origins",
        "https://app.example.com",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "cors-only",
          settings: { allowedOrigins: ["https://app.example.com"] },
        },
      });
      const body = (client.rawRequest.mock.calls[0][2] as { body: { settings: Record<string, unknown> } })
        .body;
      expect(body.settings).not.toHaveProperty("caddeEnabled");
      expect(body.settings).not.toHaveProperty("requireDataModel");
    });

    it("merges --cadde-enabled true into settings.caddeEnabled", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "cadde-tenant" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t7" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"cadde-tenant"}',
        "--cadde-enabled",
        "true",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "cadde-tenant",
          settings: { caddeEnabled: true },
        },
      });
    });

    it("merges --require-data-model false into settings.requireDataModel", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "strict" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t8" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"strict"}',
        "--require-data-model",
        "false",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "strict",
          settings: { requireDataModel: false },
        },
      });
    });

    it("preserves existing settings when merging --cadde-enabled and --require-data-model", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({
        name: "combo",
        settings: { allowedOrigins: ["https://app.example.com"] },
      });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t9" }, 201));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "create",
        '{"name":"combo","settings":{"allowedOrigins":["https://app.example.com"]}}',
        "--cadde-enabled",
        "true",
        "--require-data-model",
        "true",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants", {
        body: {
          name: "combo",
          settings: {
            allowedOrigins: ["https://app.example.com"],
            caddeEnabled: true,
            requireDataModel: true,
          },
        },
      });
    });

    it("rejects near-miss --cadde-enabled values other than true/false on create", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ name: "bad" });
      const program = makeProgram();
      for (const value of ["TRUE", "1", "yes", "true ", ""]) {
        await expect(
          runCommand(program, [
            "admin",
            "tenants",
            "create",
            '{"name":"bad"}',
            "--cadde-enabled",
            value,
          ]),
        ).rejects.toThrow(/--cadde-enabled must be true or false/);
      }
      expect(client.rawRequest).not.toHaveBeenCalled();
    });

    it("rejects invalid --cadde-enabled before parseJsonInput on create", async () => {
      vi.mocked(parseJsonInput).mockImplementation(async () => {
        throw new Error("parseJsonInput should not run for invalid flags");
      });
      const program = makeProgram();
      await expect(
        runCommand(program, [
          "admin",
          "tenants",
          "create",
          "--cadde-enabled",
          "yes",
        ]),
      ).rejects.toThrow(/--cadde-enabled must be true or false/);
      expect(parseJsonInput).not.toHaveBeenCalled();
      expect(client.rawRequest).not.toHaveBeenCalled();
    });
  });

  describe("tenants update", () => {
    it("patches body and prints success", async () => {
      const body = { name: "updated" };
      vi.mocked(parseJsonInput).mockResolvedValue(body);
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "update", "t1", '{"name":"updated"}']);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", { body });
      expect(outputResponse).toHaveBeenCalled();
      expect(printSuccess).toHaveBeenCalledWith("Tenant updated.");
    });

    it("falls back to parseJsonInput when no json argument", async () => {
      const body = { description: "interactive" };
      vi.mocked(parseJsonInput).mockResolvedValue(body);
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "update", "t1"]);
      expect(parseJsonInput).toHaveBeenCalledWith(undefined);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", { body });
    });

    it("merges --allowed-origins into stdin/interactive body (no JSON arg)", async () => {
      // Simulates `cat patch.json | geonic admin tenants update t1 --allowed-origins ...`
      // and the TTY interactive case — both are routed through parseJsonInput(undefined).
      vi.mocked(parseJsonInput).mockResolvedValue({ description: "from-stdin" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--allowed-origins",
        "https://app.example.com",
      ]);
      expect(parseJsonInput).toHaveBeenCalledWith(undefined);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: {
          description: "from-stdin",
          settings: { allowedOrigins: ["https://app.example.com"] },
        },
      });
    });

    it("treats wildcard --allowed-origins as ['*']", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--allowed-origins",
        "*",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: { settings: { allowedOrigins: ["*"] } },
      });
    });

    it("treats empty --allowed-origins as [] (deny all)", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--allowed-origins",
        "",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: { settings: { allowedOrigins: [] } },
      });
    });

    it("trims whitespace and ignores empty entries in --allowed-origins", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--allowed-origins",
        " https://a.example.com , , https://b.example.com ",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: {
          settings: {
            allowedOrigins: ["https://a.example.com", "https://b.example.com"],
          },
        },
      });
    });

    it("preserves existing settings keys from JSON when merging --allowed-origins", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({
        settings: { someOtherFlag: true },
      });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        '{"settings":{"someOtherFlag":true}}',
        "--allowed-origins",
        "https://app.example.com",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: {
          settings: {
            someOtherFlag: true,
            allowedOrigins: ["https://app.example.com"],
          },
        },
      });
    });

    it("overwrites existing settings.allowedOrigins from JSON when --allowed-origins is given", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({
        settings: { allowedOrigins: ["https://old.example.com"] },
      });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        '{"settings":{"allowedOrigins":["https://old.example.com"]}}',
        "--allowed-origins",
        "https://new.example.com",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: {
          settings: { allowedOrigins: ["https://new.example.com"] },
        },
      });
    });

    it("does not add settings field when --allowed-origins is not provided", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ description: "no flag" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        '{"description":"no flag"}',
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: { description: "no flag" },
      });
    });

    it("does not add settings when --cadde-enabled and --require-data-model are omitted", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({ description: "no bool flags" });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        '{"description":"no bool flags"}',
      ]);
      const call = client.rawRequest.mock.calls[0];
      const body = (call[2] as { body: Record<string, unknown> }).body;
      expect(body).toEqual({ description: "no bool flags" });
      expect(body).not.toHaveProperty("settings");
    });

    it("does not mix caddeEnabled/requireDataModel when updating with --allowed-origins alone", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--allowed-origins",
        "https://app.example.com",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: {
          settings: { allowedOrigins: ["https://app.example.com"] },
        },
      });
      const body = (client.rawRequest.mock.calls[0][2] as { body: { settings: Record<string, unknown> } })
        .body;
      expect(body.settings).not.toHaveProperty("caddeEnabled");
      expect(body.settings).not.toHaveProperty("requireDataModel");
    });

    it("merges --cadde-enabled false into settings.caddeEnabled", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--cadde-enabled",
        "false",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: { settings: { caddeEnabled: false } },
      });
    });

    it("merges --require-data-model true into settings.requireDataModel", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        "--require-data-model",
        "true",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: { settings: { requireDataModel: true } },
      });
    });

    it("overwrites JSON settings.caddeEnabled when --cadde-enabled is given", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({
        settings: { caddeEnabled: true, someOtherFlag: 1 },
      });
      client.rawRequest.mockResolvedValue(mockResponse({ id: "t1" }));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "update",
        "t1",
        '{"settings":{"caddeEnabled":true,"someOtherFlag":1}}',
        "--cadde-enabled",
        "false",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PATCH", "/admin/tenants/t1", {
        body: {
          settings: { caddeEnabled: false, someOtherFlag: 1 },
        },
      });
    });

    it("rejects near-miss --require-data-model values other than true/false on update", async () => {
      vi.mocked(parseJsonInput).mockResolvedValue({});
      const program = makeProgram();
      for (const value of ["False", "0", "no", " false"]) {
        await expect(
          runCommand(program, [
            "admin",
            "tenants",
            "update",
            "t1",
            "--require-data-model",
            value,
          ]),
        ).rejects.toThrow(/--require-data-model must be true or false/);
      }
      expect(client.rawRequest).not.toHaveBeenCalled();
    });

    it("rejects invalid --require-data-model before parseJsonInput on update", async () => {
      vi.mocked(parseJsonInput).mockImplementation(async () => {
        throw new Error("parseJsonInput should not run for invalid flags");
      });
      const program = makeProgram();
      await expect(
        runCommand(program, [
          "admin",
          "tenants",
          "update",
          "t1",
          "--require-data-model",
          "no",
        ]),
      ).rejects.toThrow(/--require-data-model must be true or false/);
      expect(parseJsonInput).not.toHaveBeenCalled();
      expect(client.rawRequest).not.toHaveBeenCalled();
    });
  });

  describe("tenants delete", () => {
    it("calls DELETE and prints success", async () => {
      client.rawRequest.mockResolvedValue(mockResponse(undefined, 204));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "delete", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("DELETE", "/admin/tenants/t1");
      expect(printSuccess).toHaveBeenCalledWith("Tenant deleted.");
    });
  });

  describe("tenants activate", () => {
    it("calls POST activate and prints success", async () => {
      client.rawRequest.mockResolvedValue(mockResponse(undefined));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "activate", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants/t1/activate");
      expect(printSuccess).toHaveBeenCalledWith("Tenant activated.");
    });
  });

  describe("tenants deactivate", () => {
    it("calls POST deactivate and prints success", async () => {
      client.rawRequest.mockResolvedValue(mockResponse(undefined));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "deactivate", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("POST", "/admin/tenants/t1/deactivate");
      expect(printSuccess).toHaveBeenCalledWith("Tenant deactivated.");
    });
  });

  describe("tenants quotas / usage / ip-restrictions / deletion-report", () => {
    it("quotas GETs without JSON and PUTs with JSON", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({}));
      await runCommand(makeProgram(), ["admin", "tenants", "quotas", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1/quotas");
      vi.mocked(parseJsonInput).mockResolvedValue({ maxEntities: 10 });
      await runCommand(makeProgram(), ["admin", "tenants", "quotas", "t1", '{"maxEntities":10}']);
      expect(client.rawRequest).toHaveBeenCalledWith("PUT", "/admin/tenants/t1/quotas", {
        body: { maxEntities: 10 },
      });
    });

    it("usage passes date and limit params", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({}));
      await runCommand(makeProgram(), [
        "admin", "tenants", "usage", "t1", "--start-date", "2026-11-01", "--limit", "5",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1/usage", {
        params: { startDate: "2026-11-01", limit: "5" },
      });
    });

    it("ip-restrictions supports get, put and --delete", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({}));
      await runCommand(makeProgram(), ["admin", "tenants", "ip-restrictions", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1/ip-restrictions");
      vi.mocked(parseJsonInput).mockResolvedValue({ scope: "admin" });
      await runCommand(makeProgram(), ["admin", "tenants", "ip-restrictions", "t1", '{"scope":"admin"}']);
      expect(client.rawRequest).toHaveBeenCalledWith("PUT", "/admin/tenants/t1/ip-restrictions", {
        body: { scope: "admin" },
      });
      await runCommand(makeProgram(), ["admin", "tenants", "ip-restrictions", "t1", "--delete"]);
      expect(client.rawRequest).toHaveBeenCalledWith("DELETE", "/admin/tenants/t1/ip-restrictions");
    });

    it("deletion-report GETs the report", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({}));
      await runCommand(makeProgram(), ["admin", "tenants", "deletion-report", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1/deletion-report");
    });
  });

  describe("tenants users", () => {
    it("calls GET /admin/tenants/{tenantId}/users", async () => {
      client.rawRequest.mockResolvedValue(mockResponse([{ userId: "u1", role: "user" }]));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "users", "t1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1/users", {
        params: {},
      });
      expect(outputResponse).toHaveBeenCalled();
    });

    it("encodes special characters in tenant-id", async () => {
      client.rawRequest.mockResolvedValue(mockResponse([]));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "users", "urn:t:1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/urn%3At%3A1/users", {
        params: {},
      });
    });

    it("forwards --limit and --offset", async () => {
      client.rawRequest.mockResolvedValue(mockResponse([]));
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "users",
        "t1",
        "--limit",
        "10",
        "--offset",
        "5",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("GET", "/admin/tenants/t1/users", {
        params: { limit: "10", offset: "5" },
      });
    });
  });

  describe("tenants add-user", () => {
    it("PUTs without body when --role is omitted (server defaults to user)", async () => {
      client.rawRequest.mockResolvedValue(
        mockResponse({ userId: "u1", tenantId: "t1", role: "user" }),
      );
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "add-user", "t1", "u1"]);
      expect(client.rawRequest).toHaveBeenCalledWith(
        "PUT",
        "/admin/tenants/t1/users/u1",
        undefined,
      );
      expect(outputResponse).toHaveBeenCalled();
      expect(printSuccess).toHaveBeenCalledWith(
        "User added to tenant (or membership role updated).",
      );
    });

    it("PUTs { role } when --role is set", async () => {
      client.rawRequest.mockResolvedValue(
        mockResponse({ userId: "u1", tenantId: "t1", role: "tenant_admin" }),
      );
      const program = makeProgram();
      await runCommand(program, [
        "admin",
        "tenants",
        "add-user",
        "t1",
        "u1",
        "--role",
        "tenant_admin",
      ]);
      expect(client.rawRequest).toHaveBeenCalledWith("PUT", "/admin/tenants/t1/users/u1", {
        body: { role: "tenant_admin" },
      });
    });

    it("encodes both tenant-id and user-id", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({}));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "add-user", "urn:t:1", "urn:u:2"]);
      expect(client.rawRequest).toHaveBeenCalledWith(
        "PUT",
        "/admin/tenants/urn%3At%3A1/users/urn%3Au%3A2",
        undefined,
      );
    });

    // Near-miss: principal roles accepted by users create must NOT pass as membership roles.
    it("rejects deployment_admin / super_admin / platform_admin as --role", async () => {
      const program = makeProgram();
      for (const bad of ["deployment_admin", "super_admin", "platform_admin", "admin", ""]) {
        await expect(
          runCommand(program, ["admin", "tenants", "add-user", "t1", "u1", "--role", bad]),
        ).rejects.toThrow(/--role must be one of: tenant_admin, user/);
      }
      expect(client.rawRequest).not.toHaveBeenCalled();
    });

    it("accepts user as an explicit --role", async () => {
      client.rawRequest.mockResolvedValue(mockResponse({ role: "user" }));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "add-user", "t1", "u1", "--role", "user"]);
      expect(client.rawRequest).toHaveBeenCalledWith("PUT", "/admin/tenants/t1/users/u1", {
        body: { role: "user" },
      });
    });

    it("--dry-run prints PUT curl and does not call fetch or print success", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      vi.mocked(createClient).mockReturnValue(
        new GdbClient({ baseUrl: "http://example.test", dryRun: true }) as never,
      );
      const program = makeProgram();
      await expect(
        runCommand(program, [
          "admin",
          "tenants",
          "add-user",
          "t1",
          "u1",
          "--role",
          "tenant_admin",
          "--dry-run",
        ]),
      ).rejects.toThrow(DryRunSignal);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(printSuccess).not.toHaveBeenCalled();
      const curl = String(logSpy.mock.calls[0]?.[0] ?? "");
      expect(curl).toContain("-X PUT");
      expect(curl).toContain("/admin/tenants/t1/users/u1");
      expect(curl).toContain('"role":"tenant_admin"');
      logSpy.mockRestore();
      fetchSpy.mockRestore();
    });
  });

  describe("tenants remove-user", () => {
    it("calls DELETE and prints success", async () => {
      client.rawRequest.mockResolvedValue(mockResponse(undefined, 204));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "remove-user", "t1", "u1"]);
      expect(client.rawRequest).toHaveBeenCalledWith("DELETE", "/admin/tenants/t1/users/u1");
      expect(printSuccess).toHaveBeenCalledWith("User removed from tenant.");
    });

    it("encodes both tenant-id and user-id", async () => {
      client.rawRequest.mockResolvedValue(mockResponse(undefined, 204));
      const program = makeProgram();
      await runCommand(program, ["admin", "tenants", "remove-user", "urn:t:1", "urn:u:2"]);
      expect(client.rawRequest).toHaveBeenCalledWith(
        "DELETE",
        "/admin/tenants/urn%3At%3A1/users/urn%3Au%3A2",
      );
    });

    it("--dry-run prints DELETE curl and does not call fetch or print success", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      vi.mocked(createClient).mockReturnValue(
        new GdbClient({ baseUrl: "http://example.test", dryRun: true }) as never,
      );
      const program = makeProgram();
      await expect(
        runCommand(program, ["admin", "tenants", "remove-user", "t1", "u1", "--dry-run"]),
      ).rejects.toThrow(DryRunSignal);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(printSuccess).not.toHaveBeenCalled();
      const curl = String(logSpy.mock.calls[0]?.[0] ?? "");
      expect(curl).toContain("-X DELETE");
      expect(curl).toContain("/admin/tenants/t1/users/u1");
      logSpy.mockRestore();
      fetchSpy.mockRestore();
    });
  });
});
