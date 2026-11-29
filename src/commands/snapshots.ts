import { InvalidArgumentError, type Command } from "commander";
import {
  withErrorHandler,
  createClient,
  getFormat,
  outputResponse,
} from "../helpers.js";
import { printSuccess } from "../output.js";
import { parseJsonInput } from "../input.js";
import { addExamples } from "./help.js";

function parsePriority(value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > 10) {
    throw new InvalidArgumentError("Must be an integer from 1 to 10.");
  }
  return n;
}

export function registerSnapshotsCommand(program: Command): void {
  const snapshots = program
    .command("snapshots")
    .description("Manage point-in-time snapshots of entity data for backup and cloning");

  // snapshots list
  const list = snapshots
    .command("list")
    .description("List all available snapshots with their IDs, timestamps, and status")
    .option("--limit <n>", "Maximum number of snapshots to return", parseInt)
    .option("--offset <n>", "Skip first N snapshots", parseInt)
    .action(
      withErrorHandler(async (_opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        const format = getFormat(cmd);
        const cmdOpts = cmd.opts();

        const params: Record<string, string> = {};

        if (cmdOpts.limit !== undefined) params["limit"] = String(cmdOpts.limit);
        if (cmdOpts.offset !== undefined) params["offset"] = String(cmdOpts.offset);

        const response = await client.get("/snapshots", params);
        outputResponse(response, format);
      }),
    );

  addExamples(list, [
    {
      description: "List all snapshots",
      command: "geonic snapshots list",
    },
    {
      description: "List the 10 most recent snapshots",
      command: "geonic snapshots list --limit 10",
    },
    {
      description: "Paginate through snapshots",
      command: "geonic snapshots list --limit 5 --offset 10",
    },
    {
      description: "List snapshots in table format",
      command: "geonic snapshots list --format table",
    },
  ]);

  // snapshots get
  const get = snapshots
    .command("get <id>")
    .description("Retrieve details of a specific snapshot including its status and metadata")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        const format = getFormat(cmd);

        const response = await client.get(
          `/snapshots/${encodeURIComponent(String(id))}`,
        );
        outputResponse(response, format);
      }),
    );

  addExamples(get, [
    {
      description: "Get details of a snapshot by its ID",
      command: "geonic snapshots get abc123",
    },
    {
      description: "Get snapshot details in table format",
      command: "geonic snapshots get abc123 --format table",
    },
  ]);

  // snapshots create
  const create = snapshots
    .command("create")
    .description(
      "Create a snapshot: a legacy copy of all entity data, or (with --query) an asynchronous frozen view of query results",
    )
    .option(
      "--query <json>",
      "ETSI frozen-view Query object or array (JSON, @file or -); makes this an asynchronous frozen-view snapshot",
    )
    .option("--id <uri>", "Snapshot ID (frozen view only; duplicate is a 409)")
    .option("--priority <n>", "Snapshot priority 1-10, default 5 (frozen view only)", parsePriority)
    .option("--lifetime <iso8601>", "Snapshot lifetime, e.g. PT1H (max 24h; frozen view only)")
    .action(
      withErrorHandler(async (opts: Record<string, unknown>, cmd: Command) => {
        const client = createClient(cmd);

        if (opts.query === undefined) {
          if (opts.id !== undefined || opts.priority !== undefined || opts.lifetime !== undefined) {
            throw new Error("--id, --priority and --lifetime require --query (frozen-view snapshot)");
          }
          // The server requires a body for snapshot creation ("Request body is
          // required") — a body-less POST only ever appeared to work against
          // `createServer`, which fabricated `{}` for it (geolonia/geonicdb#2118).
          // An explicit `{}` works everywhere, and the client injects the JSON-LD
          // `@context` clause 6.3.5 demands of an ld+json object body.
          await client.post("/snapshots", {});
          printSuccess("Snapshot created.");
          return;
        }

        const parsed = await parseJsonInput(String(opts.query));
        const queries = (Array.isArray(parsed) ? parsed : [parsed]).map((q) =>
          typeof q === "object" && q !== null && !("type" in q) ? { type: "Query", ...q } : q,
        );
        const body: Record<string, unknown> = { type: "Snapshot", snapshotQueries: queries };
        if (opts.id !== undefined) body.id = String(opts.id);
        if (opts.priority !== undefined) body.snapshotPriority = opts.priority;
        if (opts.lifetime !== undefined) body.snapshotLifetime = String(opts.lifetime);

        const response = await client.post("/snapshots", body);
        const location = response.headers.get("location");
        const id = location ? decodeURIComponent(location.split("/").pop() ?? "") : undefined;
        printSuccess(
          id
            ? `Snapshot accepted (preparing): ${id}. Poll with: geonic snapshots get ${id}`
            : "Snapshot accepted (preparing).",
        );
      }),
    );

  addExamples(create, [
    {
      description: "Create a snapshot of the current entity data",
      command: "geonic snapshots create",
    },
    {
      description: "Create a snapshot before performing a bulk update",
      command: "geonic snapshots create && geonic batch upsert @bulk-update.json",
    },
    {
      description: "Create an asynchronous frozen view of Room temperatures for 2 hours",
      command:
        "geonic snapshots create --query '{entities:[{type:\"Room\"}],attrs:[\"temperature\"]}' --lifetime PT2H",
    },
    {
      description: "Read the frozen view once its snapshotStatus is success",
      command: "geonic entities list --snapshot <id>",
    },
  ]);

  // snapshots delete
  const del = snapshots
    .command("delete <id>")
    .description("Permanently delete a snapshot to free storage")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);

        await client.delete(
          `/snapshots/${encodeURIComponent(String(id))}`,
        );
        printSuccess("Snapshot deleted.");
      }),
    );

  addExamples(del, [
    {
      description: "Delete a snapshot by its ID",
      command: "geonic snapshots delete abc123",
    },
    {
      description: "Delete an old snapshot to reclaim storage",
      command: "geonic snapshots delete old-backup-id",
    },
  ]);

  // snapshots clone
  const clone = snapshots
    .command("clone <id>")
    .description("Clone a snapshot to create a duplicate for testing or migration")
    .action(
      withErrorHandler(async (id: unknown, _opts: unknown, cmd: Command) => {
        const client = createClient(cmd);
        const format = getFormat(cmd);

        const response = await client.post(
          `/snapshots/${encodeURIComponent(String(id))}/clone`,
        );
        if (response.data !== undefined && response.data !== "") {
          outputResponse(response, format);
        } else {
          printSuccess("Snapshot cloned.");
        }
      }),
    );

  addExamples(clone, [
    {
      description: "Clone a snapshot for use in a test environment",
      command: "geonic snapshots clone abc123",
    },
    {
      description: "Clone a production snapshot to a staging profile",
      command: "geonic snapshots clone abc123 --profile staging",
    },
  ]);
}
