/**
 * `jetlog roster`: read the roster, propose changes to roster days, and hand a roster file to the pilot's app.
 *
 * Needs the `roster` permission (`jetlog login --roster`). Changing days and uploading need `write` as well.
 * Day changes go through the same propose, apply and undo path as `jetlog changes`: `set`, `update` and
 * `remove` only propose and print the preview, `jetlog changes apply <id>` writes after a confirmation.
 * A roster file is NOT read by the server: the Jetlog app on the pilot's own device imports it.
 */
import { lstat, readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { ApiError, type ApiClient, type PendingChangeOperationInput } from "../api/client.js";
import { proposeAndPrint } from "./changes.js";
import { requireClient } from "./entries.js";
import { formatBytes } from "./format.js";
import { sanitizeForTerminal } from "./output.js";

/** Longest range the server answers, both dates included (`RosterRead.max_days`). */
export const MAX_ROSTER_DAYS = 62;
/** The roster file size cap of the server (`RosterInbox.max_bytes`, 10 MiB). */
export const MAX_ROSTER_FILE_BYTES = 10 * 1024 * 1024;
/** Days after today the default range ends. */
export const DEFAULT_ROSTER_SPAN_DAYS = 30;
export const ROSTER_DAY_TYPES = ["duty", "standby", "ground", "off"] as const;
export type RosterDayType = (typeof ROSTER_DAY_TYPES)[number];
/** What the server accepts as a roster file (`RosterInbox`): the file name extension is checked here before sending. */
export const ROSTER_FILE_EXTENSIONS = [".pdf", ".ics", ".csv", ".txt", ".html", ".htm", ".xlsx", ".png", ".jpg", ".jpeg", ".heic"];

interface Common {
  profile: string;
  baseUrl?: string;
}

export interface RosterDay {
  id: string;
  type: string;
  code: string | null;
  date: string;
  start: string | null;
  end: string | null;
  from: string | null;
  to: string | null;
  pickup_time?: string | null;
}

export interface RosterFlight {
  id: string;
  date: string;
  flight_number: string | null;
  from: string | null;
  to: string | null;
  registration?: string | null;
  scheduled_off_blocks?: string | null;
  scheduled_on_blocks?: string | null;
  estimated_off_blocks?: string | null;
  estimated_on_blocks?: string | null;
  actual_off_blocks?: string | null;
  actual_on_blocks?: string | null;
}

export interface RosterAnswer {
  from: string;
  to: string;
  days: RosterDay[];
  flights: RosterFlight[];
}

// ---------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------

function parseDate(value: string, flag: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : undefined;
  if (!match || !date || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`${flag} must be a date like 2026-12-01`);
  }
  return date;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/**
 * The range a read asks for: `from` defaults to today (UTC), `to` to 30 days after `from`. Refuses a reversed range
 * and one over 62 days (both ends included) before anything is sent, like the server does.
 */
export function resolveRosterRange(opts: { from?: string; to?: string }, now: Date = new Date()): { from: string; to: string } {
  const from = opts.from !== undefined ? parseDate(opts.from, "--from") : parseDate(isoDate(now), "today");
  const to = opts.to !== undefined ? parseDate(opts.to, "--to") : addDays(from, DEFAULT_ROSTER_SPAN_DAYS);
  if (to < from) throw new Error("--to must not be before --from");
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
  if (days > MAX_ROSTER_DAYS) {
    throw new Error(`the range is at most ${MAX_ROSTER_DAYS} days, both dates included (you asked for ${days}). Ask for a shorter range.`);
  }
  return { from: isoDate(from), to: isoDate(to) };
}

// ---------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------

/** The sign-in command that grants the roster permission, with the profile when it is not the default. */
function loginHint(profile: string, write: boolean): string {
  return `jetlog login${write ? " --scope write" : ""} --roster${profile === "default" ? "" : ` --profile ${profile}`}`;
}

/** Turns an API error of a roster call into one plain line. Anything unknown keeps the client's own message. */
export function rosterError(err: unknown, profile: string, needsWrite: boolean): Error {
  if (!(err instanceof ApiError)) return err as Error;
  const body = err.body ?? {};
  if (err.status === 403 && err.code === "insufficient_scope") {
    const missing = Array.isArray(body.missing_scopes) ? body.missing_scopes.filter((s): s is string => typeof s === "string") : [];
    if (missing.length === 0 || missing.includes("roster")) {
      return new Error(
        `this login does not have the roster permission. Run \`${loginHint(profile, needsWrite)}\` and tick the roster permission in the Jetlog app.`
      );
    }
    return new Error(
      `this login is missing the ${missing.join(", ")} permission. Run \`${loginHint(profile, needsWrite)}\` again` +
        (missing.includes("write") ? ' and switch on "Make changes to your logbook" in the Jetlog app first.' : ".")
    );
  }
  switch (err.code) {
    case "invalid_parameter": {
      const field = typeof body.field === "string" ? `${sanitizeForTerminal(body.field)}: ` : "";
      const message = typeof body.message === "string" ? sanitizeForTerminal(body.message) : "the request was not valid.";
      return new Error(`${field}${message}`);
    }
    case "file_too_large":
      return new Error("a roster file is at most 10 MiB.");
    case "unsupported_type":
      return new Error("this file type is not accepted. Roster files can be PDF, ICS, CSV, TXT, HTML, XLSX, PNG, JPEG or HEIC.");
    case "invalid_content":
      return new Error("the file is empty or is not a valid file of its type.");
    case "inbox_full":
      return new Error("your roster inbox already holds 20 pending files. Import or dismiss some in the Jetlog app first.");
    case "storage_unavailable":
      return new Error("the file could not be stored. Try again.");
    case "invalid_roster_day":
      return new Error("the server does not accept this roster day. Check the type, date, times and code.");
    default:
      return err;
  }
}

async function withRosterErrors<T>(profile: string, needsWrite: boolean, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw rosterError(err, profile, needsWrite);
  }
}

// ---------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------

/** "05:15:00" or "2026-12-02T05:15:00Z" as "05:15Z"; empty when the value has no time. */
function zulu(value: string | null | undefined): string {
  const match = typeof value === "string" ? /(\d{2}:\d{2})(?::\d{2})?/.exec(value) : null;
  return match ? `${match[1]}Z` : "";
}

function timeRange(start: string | null | undefined, end: string | null | undefined): string {
  const [a, b] = [zulu(start), zulu(end)];
  return a || b ? `${a || "?"}-${b || "?"}` : "";
}

function route(from: string | null | undefined, to: string | null | undefined): string {
  return from || to ? `${from ?? "?"}-${to ?? "?"}` : "";
}

/**
 * One line per day in date order, flights under their day, UTC times with `Z`, aligned columns:
 * date, type (or `flight`), code (or flight number), times, route, then the day's id (what `roster remove` takes).
 */
export function formatRoster(answer: RosterAnswer): string {
  type Row = { date: string; order: number; cells: string[]; tail: string };
  const clean = (v: string | null | undefined): string => (v ? sanitizeForTerminal(v) : "");
  const rows: Row[] = [];

  for (const day of answer.days) {
    rows.push({
      date: day.date,
      order: 0,
      cells: [clean(day.type), clean(day.code), timeRange(day.start, day.end), route(clean(day.from), clean(day.to))],
      tail: clean(day.id)
    });
  }
  for (const flight of answer.flights) {
    const off = flight.actual_off_blocks ?? flight.estimated_off_blocks ?? flight.scheduled_off_blocks;
    const on = flight.actual_on_blocks ?? flight.estimated_on_blocks ?? flight.scheduled_on_blocks;
    rows.push({
      date: flight.date,
      order: 1,
      cells: ["flight", clean(flight.flight_number), timeRange(off, on), route(clean(flight.from), clean(flight.to))],
      tail: clean(flight.registration)
    });
  }
  // Stable sort: days before flights on a date, the server's order kept within each.
  rows.sort((a, b) => (a.date === b.date ? a.order - b.order : a.date < b.date ? -1 : 1));

  const widths = [0, 1, 2, 3].map((i) => Math.max(0, ...rows.map((r) => r.cells[i]!.length)));
  const lines = [`Roster ${answer.from} to ${answer.to} (times are UTC)`];
  if (rows.length === 0) {
    lines.push("No roster days or flights in this range.");
    return lines.join("\n");
  }
  let lastDate = "";
  for (const row of rows) {
    const date = row.date === lastDate ? "".padEnd(10) : row.date;
    lastDate = row.date;
    const cells = row.cells.map((c, i) => c.padEnd(widths[i]!));
    lines.push([date, ...cells, row.tail].join("  ").trimEnd());
  }
  return lines.join("\n");
}

export function fetchRoster(client: ApiClient, range: { from: string; to: string }, profile: string): Promise<RosterAnswer> {
  return withRosterErrors(profile, false, () => client.get<RosterAnswer>("/api/cli/v1/roster", range));
}

export async function rosterShow(opts: Common & { from?: string; to?: string; json?: boolean; now?: Date }): Promise<void> {
  const range = resolveRosterRange(opts, opts.now);
  const client = await requireClient(opts.profile, opts.baseUrl);
  const answer = await fetchRoster(client, range, opts.profile);
  if (opts.json) {
    console.log(JSON.stringify(answer, null, 2));
    return;
  }
  console.log(formatRoster(answer));
}

// ---------------------------------------------------------------------
// Change roster days (propose only, `jetlog changes apply` writes)
// ---------------------------------------------------------------------

export interface RosterDayFields {
  start?: string;
  end?: string;
  from?: string;
  to?: string;
  code?: string;
  remarks?: string;
}

function parseTime(value: string, flag: string): string {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3] ?? 0) > 59) {
    throw new Error(`${flag} must be a UTC time of day like 05:15`);
  }
  return value;
}

function dayData(fields: RosterDayFields): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  if (fields.start !== undefined) data.start_time = parseTime(fields.start, "--start");
  if (fields.end !== undefined) data.end_time = parseTime(fields.end, "--end");
  if (fields.from !== undefined) data.from = fields.from;
  if (fields.to !== undefined) data.to = fields.to;
  if (fields.code !== undefined) data.duty_code = fields.code;
  if (fields.remarks !== undefined) data.remarks = fields.remarks;
  return data;
}

export async function rosterSet(opts: Common & RosterDayFields & { date: string; type: string; json?: boolean }): Promise<void> {
  if (!(ROSTER_DAY_TYPES as readonly string[]).includes(opts.type)) {
    throw new Error(`the type must be one of ${ROSTER_DAY_TYPES.join(", ")}`);
  }
  parseDate(opts.date, "the date");
  const data: Record<string, unknown> = { type: opts.type, date: opts.date, ...dayData(opts) };
  const timed = data.start_time !== undefined || data.end_time !== undefined;
  const both = data.start_time !== undefined && data.end_time !== undefined;
  if ((opts.type === "duty" || opts.type === "standby") && !both) {
    throw new Error(`a ${opts.type} day needs both --start and --end`);
  }
  if (timed && !both) throw new Error("give both --start and --end, or neither");

  const operation: PendingChangeOperationInput = { op: "create", resource: "entry", data };
  await withRosterErrors(opts.profile, true, () =>
    proposeAndPrint(opts, `Add a ${opts.type} day on ${opts.date}`, [operation])
  );
}

export async function rosterUpdate(opts: Common & RosterDayFields & { id: string; date?: string; json?: boolean }): Promise<void> {
  const data = dayData(opts);
  if (opts.date !== undefined) data.date = isoDate(parseDate(opts.date, "--date"));
  if (Object.keys(data).length === 0) {
    throw new Error("nothing to change. Pass at least one of --date, --start, --end, --from, --to, --code, --remarks.");
  }
  const operation: PendingChangeOperationInput = { op: "update", resource: "entry", id: opts.id, data };
  await withRosterErrors(opts.profile, true, () => proposeAndPrint(opts, `Change roster day ${opts.id}`, [operation]));
}

export async function rosterRemove(opts: Common & { id: string; json?: boolean }): Promise<void> {
  const operation: PendingChangeOperationInput = { op: "delete", resource: "entry", id: opts.id, data: {} };
  await withRosterErrors(opts.profile, true, () => proposeAndPrint(opts, `Remove roster day ${opts.id}`, [operation]));
}

// ---------------------------------------------------------------------
// Upload a roster file
// ---------------------------------------------------------------------

export interface RosterFileAnswer {
  roster_file: { id: string; file_name: string; content_type?: string; byte_size: number; state: string };
}

/** Checks a local file against the server's rules (type by extension, not empty, at most 10 MiB) and sends it. */
export async function sendRosterFile(client: ApiClient, file: string, profile: string): Promise<RosterFileAnswer> {
  const extension = extname(file).toLowerCase();
  if (!ROSTER_FILE_EXTENSIONS.includes(extension)) {
    throw new Error(`${extension || "this file"} is not a roster file type. Accepted: PDF, ICS, CSV, TXT, HTML, XLSX, PNG, JPEG and HEIC.`);
  }
  let stat;
  try {
    stat = await lstat(file);
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
  if (!stat.isFile()) throw new Error(`${file} is not a regular file.`);
  if (stat.size === 0) throw new Error(`${file} is empty.`);
  if (stat.size > MAX_ROSTER_FILE_BYTES) {
    throw new Error(`${file} is ${stat.size} bytes. A roster file is at most 10 MiB (${MAX_ROSTER_FILE_BYTES} bytes).`);
  }
  const bytes = await readFile(file);
  return withRosterErrors(profile, true, () =>
    client.post<RosterFileAnswer>("/api/cli/v1/roster/files", undefined, {
      bytes,
      query: { filename: basename(file) },
      // A lost answer must not store the file twice.
      retryNetworkErrors: false
    })
  );
}

export async function rosterUpload(opts: Common & { file: string; json?: boolean }): Promise<void> {
  // Local checks run first inside sendRosterFile, but a missing login is reported before reading the file's bytes.
  const client = await requireClient(opts.profile, opts.baseUrl);
  const answer = await sendRosterFile(client, opts.file, opts.profile);
  if (opts.json) {
    console.log(JSON.stringify(answer, null, 2));
    return;
  }
  const file = answer.roster_file;
  console.log(`Uploaded ${sanitizeForTerminal(file.file_name)} (${formatBytes(file.byte_size)}). Open Jetlog on your iPhone or iPad to review and import it.`);
}
