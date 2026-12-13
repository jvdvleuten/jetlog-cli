import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveProfile } from "../../src/auth/credentials.js";
import {
  formatRoster,
  MAX_ROSTER_FILE_BYTES,
  resolveRosterRange,
  rosterError,
  rosterRemove,
  rosterSet,
  rosterShow,
  rosterUpdate,
  rosterUpload,
  type RosterAnswer
} from "../../src/commands/roster.js";
import { ApiError } from "../../src/api/client.js";
import { TestServer, jsonHandler } from "../helpers/test-server.js";

const execFileAsync = promisify(execFile);

const SAMPLE: RosterAnswer = {
  from: "2026-12-01",
  to: "2026-12-31",
  days: [
    { code: "DUTY", date: "2026-12-02", end: "14:40:00", from: "EHAM", id: "11111111-1111-4111-8111-111111111111", pickup_time: null, start: "05:15:00", to: "EHAM", type: "duty" },
    { code: "OFF", date: "2026-12-03", end: null, from: null, id: "22222222-2222-4222-8222-222222222222", pickup_time: null, start: null, to: null, type: "off" }
  ],
  flights: [
    {
      actual_off_blocks: null,
      actual_on_blocks: null,
      arrival_gate: null,
      date: "2026-12-02",
      departure_gate: null,
      departure_stand: null,
      estimated_off_blocks: null,
      estimated_on_blocks: null,
      flight_number: "KL1000",
      from: "EHAM",
      id: "33333333-3333-4333-8333-333333333333",
      registration: null,
      scheduled_off_blocks: null,
      scheduled_on_blocks: null,
      to: "EGLL"
    } as RosterAnswer["flights"][number]
  ]
};

const PENDING = {
  id: "pc-1",
  status: "pending",
  summary: "x",
  operations: [],
  preview: [{ index: 0, op: "create", resource: "entry", id: "e-1", before: null, after: {}, changed_fields: ["type"] }],
  counts: { creates: 1, updates: 0, deletes: 0 },
  expires_at: "2026-12-01T00:00:00Z"
};

describe("jetlog roster", () => {
  let dir: string;
  const originalXdg = process.env.XDG_CONFIG_HOME;
  let out: string[];
  let server: TestServer | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jetlog-cli-roster-"));
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    delete process.env.JETLOG_TOKEN;
    delete process.env.JETLOG_BASE_URL;
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.stop();
    server = undefined;
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await rm(dir, { recursive: true, force: true });
  });

  async function serve(...handlers: ReturnType<typeof jsonHandler>[]): Promise<TestServer> {
    server = new TestServer(handlers);
    await server.start();
    await saveProfile("default", { token: "jlp_abc", baseUrl: server.baseUrl });
    return server;
  }

  describe("read", () => {
    it("prints one line per day in date order with the flights under their day, UTC times with Z", async () => {
      const s = await serve(jsonHandler(200, SAMPLE));
      await rosterShow({ profile: "default", from: "2026-12-01", to: "2026-12-31" });
      expect(s.requests[0]!.method).toBe("GET");
      expect(s.requests[0]!.path).toBe("/api/cli/v1/roster?from=2026-12-01&to=2026-12-31");
      expect(s.requests[0]!.headers.authorization).toBe("Bearer jlp_abc");
      expect(out.join("\n")).toBe(
        [
          "Roster 2026-12-01 to 2026-12-31 (times are UTC)",
          "2026-12-02  duty    DUTY    05:15Z-14:40Z  EHAM-EHAM  11111111-1111-4111-8111-111111111111",
          "            flight  KL1000                 EHAM-EGLL",
          "2026-12-03  off     OFF                               22222222-2222-4222-8222-222222222222"
        ].join("\n")
      );
    });

    it("shows the actual time over the estimated one over the scheduled one for a flight", () => {
      const flight = { ...SAMPLE.flights[0]!, scheduled_off_blocks: "08:00:00", scheduled_on_blocks: "09:10:00", estimated_off_blocks: "08:05:00", actual_off_blocks: "08:07:00", registration: "PH-XYZ" };
      const text = formatRoster({ ...SAMPLE, days: [], flights: [flight] });
      expect(text).toContain("08:07Z-09:10Z");
      expect(text).toContain("PH-XYZ");
    });

    it("lists a date that has only flights, and says so when nothing is in the range", () => {
      const lone = formatRoster({ ...SAMPLE, days: [], flights: [{ ...SAMPLE.flights[0]!, date: "2026-12-09" }] });
      expect(lone).toContain("2026-12-09  flight  KL1000");
      expect(formatRoster({ from: "2026-12-01", to: "2026-12-31", days: [], flights: [] })).toContain("No roster days or flights in this range.");
    });

    it("strips control characters of server strings", () => {
      const text = formatRoster({ ...SAMPLE, flights: [], days: [{ ...SAMPLE.days[1]!, code: "OFF\u001b[31m" }] });
      expect(text).not.toContain("\u001b");
    });

    it("--json prints the server answer", async () => {
      await serve(jsonHandler(200, SAMPLE));
      await rosterShow({ profile: "default", from: "2026-12-01", to: "2026-12-31", json: true });
      expect(JSON.parse(out.join("\n"))).toEqual(SAMPLE);
    });

    it("asks for today to today plus 30 days when no range is given", async () => {
      const s = await serve(jsonHandler(200, { ...SAMPLE, days: [], flights: [] }));
      await rosterShow({ profile: "default", now: new Date("2026-12-01T23:30:00Z") });
      expect(s.requests[0]!.path).toBe("/api/cli/v1/roster?from=2026-12-01&to=2026-12-31");
    });
  });

  describe("range", () => {
    const now = new Date("2026-11-27T10:00:00Z");

    it("defaults to today and 30 days later, and 30 days after --from when only --from is given", () => {
      expect(resolveRosterRange({}, now)).toEqual({ from: "2026-11-27", to: "2026-12-27" });
      expect(resolveRosterRange({ from: "2026-02-01" }, now)).toEqual({ from: "2026-02-01", to: "2026-03-03" });
      expect(resolveRosterRange({ to: "2026-12-01" }, now)).toEqual({ from: "2026-11-27", to: "2026-12-01" });
    });

    it("accepts exactly 62 days and refuses 63, both ends included", () => {
      expect(resolveRosterRange({ from: "2026-12-01", to: "2027-01-31" }, now)).toEqual({ from: "2026-12-01", to: "2027-01-31" });
      expect(() => resolveRosterRange({ from: "2026-12-01", to: "2027-02-01" }, now)).toThrow("at most 62 days");
    });

    it("refuses a reversed range and a bad date before anything is sent", async () => {
      expect(() => resolveRosterRange({ from: "2026-12-05", to: "2026-12-01" }, now)).toThrow("--to must not be before --from");
      expect(() => resolveRosterRange({ from: "2026-02-30" }, now)).toThrow("--from must be a date like 2026-12-01");
      expect(() => resolveRosterRange({ to: "tomorrow" }, now)).toThrow("--to must be a date");
      const s = await serve();
      await expect(rosterShow({ profile: "default", from: "2026-01-01", to: "2026-12-31" })).rejects.toThrow("at most 62 days");
      expect(s.requests).toHaveLength(0);
    });
  });

  describe("errors", () => {
    const apiError = (status: number, code: string, body: Record<string, unknown> = { error: code }) => new ApiError(code, status, code, undefined, { body });

    it("a missing roster scope says how to get it", async () => {
      await serve(jsonHandler(403, { error: "insufficient_scope", message: "x", missing_scopes: ["roster"] }));
      await expect(rosterShow({ profile: "default", from: "2026-12-01", to: "2026-12-02" })).rejects.toThrow(
        "this login does not have the roster permission. Run `jetlog login --roster` and tick the roster permission in the Jetlog app."
      );
    });

    it("the hint adds --scope write for a change or upload and keeps a named profile", () => {
      const err = apiError(403, "insufficient_scope", { error: "insufficient_scope", missing_scopes: ["roster"] });
      expect(rosterError(err, "work", true).message).toContain("`jetlog login --scope write --roster --profile work`");
    });

    it("a missing write scope is named as such", () => {
      const err = apiError(403, "insufficient_scope", { error: "insufficient_scope", missing_scopes: ["write"] });
      expect(rosterError(err, "default", true).message).toContain("missing the write permission");
    });

    it.each([
      ["file_too_large", 413, "a roster file is at most 10 MiB."],
      ["unsupported_type", 415, "Roster files can be PDF, ICS, CSV, TXT, HTML, XLSX, PNG, JPEG or HEIC."],
      ["invalid_content", 422, "the file is empty or is not a valid file of its type."],
      ["inbox_full", 429, "your roster inbox already holds 20 pending files"],
      ["storage_unavailable", 503, "the file could not be stored. Try again."]
    ])("maps %s", (code, status, text) => {
      expect(rosterError(apiError(status, code), "default", true).message).toContain(text);
    });

    it("names the field of an invalid_parameter", () => {
      const err = apiError(400, "invalid_parameter", { error: "invalid_parameter", field: "to", message: "the range is at most 62 days, both dates included" });
      expect(rosterError(err, "default", false).message).toBe("to: the range is at most 62 days, both dates included");
    });

    it("leaves an unknown error and a plain Error alone", () => {
      const plain = new Error("boom");
      expect(rosterError(plain, "default", false)).toBe(plain);
      const other = apiError(500, "oops");
      expect(rosterError(other, "default", false)).toBe(other);
    });
  });

  describe("upload", () => {
    const answer = { roster_file: { id: "f-1", file_name: "plan.ics", content_type: "text/calendar", byte_size: 48, state: "pending" } };

    it("sends the raw bytes as octet-stream with the file name in the query and says what happens next", async () => {
      const s = await serve(jsonHandler(201, answer));
      const file = join(dir, "my plan.ics");
      const bytes = Buffer.from([0x42, 0x45, 0x47, 0x00, 0xff, 0x0a]);
      await writeFile(file, bytes);
      await rosterUpload({ profile: "default", file });
      const req = s.requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.path).toBe("/api/cli/v1/roster/files?filename=my+plan.ics");
      expect(new URL(req.path, "http://x").searchParams.get("filename")).toBe("my plan.ics");
      expect(req.headers["content-type"]).toBe("application/octet-stream");
      expect(req.headers.authorization).toBe("Bearer jlp_abc");
      expect(req.rawBody.equals(bytes)).toBe(true);
      expect(out.join("\n")).toBe("Uploaded plan.ics (48 B). Open Jetlog on your iPhone or iPad to review and import it.");
    });

    it("--json prints the server answer", async () => {
      await serve(jsonHandler(201, answer));
      const file = join(dir, "plan.ics");
      await writeFile(file, "x");
      await rosterUpload({ profile: "default", file, json: true });
      expect(JSON.parse(out.join("\n"))).toEqual(answer);
    });

    it("checks extension, emptiness and size before sending", async () => {
      const s = await serve();
      const docx = join(dir, "plan.docx");
      const empty = join(dir, "empty.pdf");
      const big = join(dir, "big.pdf");
      await writeFile(docx, "x");
      await writeFile(empty, "");
      await writeFile(big, Buffer.alloc(MAX_ROSTER_FILE_BYTES + 1));
      await expect(rosterUpload({ profile: "default", file: docx })).rejects.toThrow(".docx is not a roster file type");
      await expect(rosterUpload({ profile: "default", file: empty })).rejects.toThrow("is empty");
      await expect(rosterUpload({ profile: "default", file: big })).rejects.toThrow("at most 10 MiB");
      await expect(rosterUpload({ profile: "default", file: join(dir, "gone.pdf") })).rejects.toThrow("cannot read");
      expect(s.requests).toHaveLength(0);
    });

    it("accepts a file of exactly 10 MiB", async () => {
      const s = await serve(jsonHandler(201, answer));
      const file = join(dir, "exact.pdf");
      await writeFile(file, Buffer.alloc(MAX_ROSTER_FILE_BYTES));
      await rosterUpload({ profile: "default", file });
      expect(s.requests[0]!.rawBody.length).toBe(MAX_ROSTER_FILE_BYTES);
    });

    it("maps a server refusal and a missing scope to their messages", async () => {
      const file = join(dir, "plan.ics");
      await writeFile(file, "x");
      await serve(jsonHandler(415, { error: "unsupported_type", message: "Accepted: ..." }));
      await expect(rosterUpload({ profile: "default", file })).rejects.toThrow("Roster files can be PDF, ICS");
      await server!.stop();
      await serve(jsonHandler(403, { error: "insufficient_scope", missing_scopes: ["roster"] }));
      await expect(rosterUpload({ profile: "default", file })).rejects.toThrow("jetlog login --scope write --roster");
    });

    it("does not retry a full inbox", async () => {
      const s = await serve(jsonHandler(429, { error: "inbox_full", message: "full" }, { "retry-after": "1" }));
      const file = join(dir, "plan.ics");
      await writeFile(file, "x");
      await expect(rosterUpload({ profile: "default", file })).rejects.toThrow("20 pending files");
      expect(s.requests).toHaveLength(1);
    });
  });

  describe("day changes", () => {
    it("set proposes one entry create with the roster day fields, and writes nothing", async () => {
      const s = await serve(jsonHandler(201, { pending_change: PENDING }));
      await rosterSet({ profile: "default", date: "2026-12-02", type: "duty", start: "05:15", end: "14:40", from: "EHAM", to: "EHAM", code: "DUTY", remarks: "early" });
      expect(s.requests).toHaveLength(1);
      expect(s.requests[0]!.method).toBe("POST");
      expect(s.requests[0]!.path).toBe("/api/pending_changes");
      expect(s.requests[0]!.body).toEqual({
        summary: "Add a duty day on 2026-12-02",
        operations: [
          {
            op: "create",
            resource: "entry",
            data: { type: "duty", date: "2026-12-02", start_time: "05:15", end_time: "14:40", from: "EHAM", to: "EHAM", duty_code: "DUTY", remarks: "early" }
          }
        ]
      });
      expect(out.join("\n")).toContain("jetlog changes apply pc-1");
    });

    it("an off day needs no times", async () => {
      const s = await serve(jsonHandler(201, { pending_change: PENDING }));
      await rosterSet({ profile: "default", date: "2026-12-03", type: "off", code: "OFF" });
      expect((s.requests[0]!.body as { operations: { data: unknown }[] }).operations[0]!.data).toEqual({ type: "off", date: "2026-12-03", duty_code: "OFF" });
    });

    it("refuses what the server would, before sending", async () => {
      const s = await serve();
      await expect(rosterSet({ profile: "default", date: "2026-12-02", type: "duty", start: "05:15" })).rejects.toThrow("a duty day needs both --start and --end");
      await expect(rosterSet({ profile: "default", date: "2026-12-02", type: "standby" })).rejects.toThrow("needs both");
      await expect(rosterSet({ profile: "default", date: "2026-12-02", type: "ground", start: "08:00" })).rejects.toThrow("both --start and --end, or neither");
      await expect(rosterSet({ profile: "default", date: "2026-12-02", type: "flight" })).rejects.toThrow("the type must be one of duty, standby, ground, off");
      await expect(rosterSet({ profile: "default", date: "2026-13-02", type: "off" })).rejects.toThrow("the date must be a date");
      await expect(rosterSet({ profile: "default", date: "2026-12-02", type: "ground", start: "25:00", end: "26:00" })).rejects.toThrow("--start must be a UTC time of day");
      expect(s.requests).toHaveLength(0);
    });

    it("update proposes an entry update with the id and only the given fields", async () => {
      const s = await serve(jsonHandler(201, { pending_change: PENDING }));
      await rosterUpdate({ profile: "default", id: "day-1", end: "15:00", code: "D2" });
      expect(s.requests[0]!.body).toEqual({
        summary: "Change roster day day-1",
        operations: [{ op: "update", resource: "entry", id: "day-1", data: { end_time: "15:00", duty_code: "D2" } }]
      });
      await expect(rosterUpdate({ profile: "default", id: "day-1" })).rejects.toThrow("nothing to change");
    });

    it("remove proposes an entry delete", async () => {
      const s = await serve(jsonHandler(201, { pending_change: PENDING }));
      await rosterRemove({ profile: "default", id: "day-1" });
      expect(s.requests[0]!.body).toEqual({
        summary: "Remove roster day day-1",
        operations: [{ op: "delete", resource: "entry", id: "day-1", data: {} }]
      });
    });

    it("a token without the roster scope is told how to get it", async () => {
      await serve(
        jsonHandler(422, {
          error: { message: "Invalid", code: "validation_failed", errors: [{ index: 0, field: "type", message: "must be flight or fstd (roster days are written by the app only)" }] }
        })
      );
      await expect(rosterSet({ profile: "default", date: "2026-12-03", type: "off" })).rejects.toThrow("jetlog login --scope write --roster");
    });

    it("a rejected day shows the server's field errors", async () => {
      await serve(
        jsonHandler(422, { error: { message: "Invalid", code: "validation_failed", errors: [{ index: 0, field: "duty_code", message: "must be at most 16 characters" }] } })
      );
      await expect(rosterSet({ profile: "default", date: "2026-12-03", type: "off", code: "X".repeat(17) })).rejects.toThrow("operation 0, duty_code: must be at most 16 characters");
    });
  });

  describe("command line", () => {
    const run = (args: string[]) =>
      execFileAsync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
        env: { ...process.env, NO_COLOR: "1", XDG_CONFIG_HOME: join(dir, "config") }
      });

    it("gives --from, --to and --json after a subcommand to the subcommand, and before it to roster", async () => {
      const s = await serve(jsonHandler(201, { pending_change: PENDING }), jsonHandler(200, { ...SAMPLE, days: [], flights: [] }));
      const set = await run(["roster", "set", "2026-12-02", "duty", "--start", "05:15", "--end", "14:40", "--from", "EHAM", "--to", "EHAM", "--json"]);
      expect(JSON.parse(set.stdout)).toMatchObject({ id: "pc-1" });
      expect((s.requests[0]!.body as { operations: { data: Record<string, unknown> }[] }).operations[0]!.data).toMatchObject({ from: "EHAM", to: "EHAM" });

      await run(["roster", "--from", "2026-12-01", "--to", "2026-12-05", "--json"]);
      expect(s.requests[1]!.path).toBe("/api/cli/v1/roster?from=2026-12-01&to=2026-12-05");
    }, 30_000);
  });
});
