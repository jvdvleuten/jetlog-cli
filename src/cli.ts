#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { Command } from "commander";
import { VERSION } from "./version.js";
import { getProposeChangesJsonSchema } from "./changes-schema.js";
import { getJsonSchema, formatJsonSchemaAsMarkdown } from "./json-schema.js";
import { validatePayload, payloadSchema, type ImportMode } from "./schema.js";
import { convertFile, convertFiles, type ConvertFormat, type DateFormat } from "./convert/index.js";
import { buildImportLinks, openLink, type DeeplinkScheme } from "./deeplink.js";
import { createProvider, aiConvert, ANTHROPIC_DEFAULT_MODEL, OPENAI_DEFAULT_MODEL } from "./ai/index.js";
import { computeFileEntryTimes, computeFileTotals, computeProfileTotals } from "./times/fromFile.js";
import { useLoggedInAirportsIfAvailable } from "./airports/index.js";
import type { Period } from "./times/period.js";
import { login } from "./commands/login.js";
import { rosterRemove, rosterSet, rosterShow, rosterUpdate, rosterUpload, ROSTER_DAY_TYPES } from "./commands/roster.js";
import { logout } from "./commands/logout.js";
import { whoami } from "./commands/whoami.js";
import { entriesList, requireClient } from "./commands/entries.js";
import { peopleList } from "./commands/people.js";
import { aircraftList } from "./commands/aircraft.js";
import { placesList } from "./commands/places.js";
import { runExport } from "./commands/export.js";
import { runImport } from "./commands/import.js";
import { batchesList, batchesRemove, batchesRemoveAllCli } from "./commands/batches.js";
import { changesShow, changesApply, changesPropose } from "./commands/changes.js";
import { PUSH_DESCRIPTION, runPush } from "./commands/push.js";
import { attachmentsAdd, attachmentsGet, attachmentsList, attachmentsRemove } from "./commands/attachments.js";
import { photosGet, photosSet } from "./commands/photos.js";
import {
  signaturesAttach,
  signaturesAttachMany,
  signaturesGet,
  signaturesRemove,
  signaturesRequest,
  signaturesRevoke,
  signaturesShow,
  signaturesUnwaive,
  signaturesWaive
} from "./commands/signatures.js";
import { parseOutputFormat } from "./commands/output.js";
import { ApiError } from "./api/client.js";
import { formatEntryTimesTable, formatTotalsSummary } from "./commands/times-format.js";
import { terminalNoticeLines, type ImportNotice } from "./import/warnings.js";
import { printUpdateNoticeIfDue } from "./update-notice.js";

const program = new Command();
// Subcommands such as `roster set` reuse the option names of their parent (--from, --to, --json): with positional
// options the parent only takes the options written before the subcommand name.
program.enablePositionalOptions();
program
  .name("jetlog")
  .description("Convert, import and read pilot logbook data for Jetlog (https://jetlog.app)")
  .version(VERSION)
  .addHelpText(
    "after",
    "\nCoding agents (Claude Code, Codex): run `jetlog skill install`, then `jetlog guide` prints what the agent needs to know.\n" +
      "https://github.com/jvdvleuten/jetlog-cli/blob/main/docs/AI.md covers which commands write to the account and the confirm-first rule.\n" +
      "Chat apps can use `jetlog mcp`, a local MCP server."
  );

/** Closing line for a file-based `times`/`totals` run. Entries with no person marked as the user are still
 * calculated (role-free times only); a wrong `--self` is flagged by a warning from `computeFileEntryTimes`. */
function reportSelfOutcome(computed: number, verb: string): void {
  console.error(`${verb} ${computed} entr${computed === 1 ? "y" : "ies"}`);
}

function printNotices(notices: ImportNotice[]): void {
  for (const line of terminalNoticeLines(notices)) console.error(line);
}

async function readInput(file: string): Promise<string> {
  if (file === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf-8");
  }
  return readFile(file, "utf-8");
}

function printValidationErrors(result: ReturnType<typeof validatePayload>): void {
  for (const e of result.structuralErrors) {
    console.error(`error: ${e.path || "(root)"}: ${e.message}`);
  }
  for (const e of result.modeErrors) {
    console.error(`error: entries[${e.index}]: ${e.message}`);
  }
  for (const line of result.textErrors) console.error(`error: ${line}`);
}

/** Whether `jetlog import` would take the payload: valid, and no text it would refuse. */
function importable(result: ReturnType<typeof validatePayload>): boolean {
  return result.valid && result.textErrors.length === 0;
}

function printTextNotes(result: ReturnType<typeof validatePayload>): void {
  for (const line of result.textNotes) console.error(`note: ${line}`);
}

program
  .command("schema")
  .description("Print the JSON Schema for the Jetlog import payload")
  .option("--format <format>", "json-schema or markdown", "json-schema")
  .option("--changes", "print the JSON Schema of the `jetlog changes propose` payload instead")
  .action((opts: { format: string; changes?: boolean }) => {
    if (opts.changes) {
      console.log(JSON.stringify(getProposeChangesJsonSchema(), null, 2));
    } else if (opts.format === "markdown") {
      console.log(formatJsonSchemaAsMarkdown());
    } else {
      console.log(JSON.stringify(getJsonSchema(), null, 2));
    }
  });

program
  .command("validate")
  .description("Validate a Jetlog import payload")
  .argument("<file>", "file to validate, or - for stdin")
  .option("--mode <mode>", "deeplink or api")
  .option("--json", "machine-readable output")
  .action(async (file: string, opts: { mode?: ImportMode; json?: boolean }) => {
    const content = await readInput(file);
    let data: unknown;
    try {
      data = JSON.parse(content);
    } catch (err) {
      console.error(`error: invalid JSON: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }
    const result = validatePayload(data, opts.mode);
    if (opts.json) {
      console.log(JSON.stringify({ ...result, valid: importable(result) }, null, 2));
    } else if (importable(result)) {
      const entries = result.payload?.entries?.length ?? 0;
      console.log(`valid: ${entries} entr${entries === 1 ? "y" : "ies"}`);
      printTextNotes(result);
    } else {
      printValidationErrors(result);
      printTextNotes(result);
    }
    if (!importable(result)) process.exitCode = 1;
  });

program
  .command("convert")
  .description("Convert a logbook file to Jetlog JSON")
  .argument("<files...>", "file(s) to convert, pass several for a multi-file export (e.g. RB Logbook's flights/aircraft/people CSVs)")
  .requiredOption(
    "--from <format>",
    "csv | foreflight | logten | pilotlog | flylog | safelog | skylife | chrono | rblogbook | flightlogger | excel | monthly-overview | jetlog-csv | deeplink-json | jetlog | auto"
  )
  .option("-o, --output <file>", "output file (default: stdout)")
  .option("--self-role <role>", "assign ref_id SELF this role on every entry")
  .option("--self <name>", "which crew name in the file is you (LogTen); default: the name that appears most often")
  .option("--map <mappings>", "field=Header,field2=Header2 header overrides")
  .option("--date-format <format>", "YMD | DMY | MDY (for ambiguous slash dates)", "YMD")
  .option(
    "--include-future",
    "keep rows dated after today (by default, formats whose source can contain not-yet-flown rostered rows have them dropped, see https://github.com/jvdvleuten/jetlog-cli/blob/main/docs/IMPORTERS.md)"
  )
  .option("--profile <name>", "credential profile whose airport catalog and places are used when logged in", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .option("--offline", "do not fetch the airport catalog: resolve no airports (night time and distance-based figures are then not computed)")
  .action(
    async (
      files: string[],
      opts: {
        from: ConvertFormat;
        output?: string;
        selfRole?: string;
        self?: string;
        map?: string;
        dateFormat: DateFormat;
        includeFuture?: boolean;
        profile: string;
        baseUrl?: string;
        offline?: boolean;
      }
    ) => {
      await useLoggedInAirportsIfAvailable({ profile: opts.profile, baseUrl: opts.baseUrl, offline: opts.offline });
      const map: Record<string, string> = {};
      if (opts.map) {
        for (const pair of opts.map.split(",")) {
          const [field, header] = pair.split("=");
          if (field && header) map[field.trim()] = header.trim();
        }
      }

      const loaded = await Promise.all(
        files.map(async (file) => {
          const buffer = await readFile(file);
          return { content: buffer.toString("utf-8"), buffer, filename: basename(file) };
        })
      );

      const convertOptions = {
        selfRole: opts.selfRole,
        selfName: opts.self,
        map,
        dateFormat: opts.dateFormat,
        includeFuture: opts.includeFuture
      };

      const first = loaded[0]!;
      const { payload, skipped, notices, droppedFieldCount, droppedEntryCount, futureEntriesExcludedCount } =
        loaded.length === 1
          ? await convertFile(opts.from, first.content, { ...convertOptions, filename: first.filename }, first.buffer)
          : await convertFiles(opts.from, loaded, convertOptions);

      // Importer-backed formats report row-aware, grouped notices; the plain CSV presets report skipped rows only.
      const skippedCount = notices ? notices.filter((n) => n.kind === "skipped").length : skipped.length;
      if (notices) printNotices(notices);
      else for (const row of skipped) console.error(`skipped row ${row.row}: ${row.reason}`);

      const result = validatePayload(payload);
      printTextNotes(result);
      if (!importable(result)) {
        printValidationErrors(result);
        process.exitCode = 1;
        return;
      }

      const output = JSON.stringify(result.payload, null, 2);
      if (opts.output) {
        await writeFile(opts.output, output, "utf-8");
      } else {
        console.log(output);
      }
      console.error(`converted ${payload.entries?.length ?? 0} entries, ${skippedCount} skipped`);
      if (droppedEntryCount) {
        console.error(`${droppedEntryCount} parsed entr${droppedEntryCount === 1 ? "y" : "ies"} dropped (no public payload slot, e.g. FSTD sessions)`);
      }
      if (droppedFieldCount) {
        console.error(
          `${droppedFieldCount} field${droppedFieldCount === 1 ? "" : "s"} dropped converting to the public payload format (approaches, manual time overrides, IFR flag, actual route, see src/import/to-payload.ts)`
        );
      }
      if (futureEntriesExcludedCount) {
        console.error(
          `${futureEntriesExcludedCount} planned/future row${futureEntriesExcludedCount === 1 ? "" : "s"} excluded (not yet flown; pass --include-future to keep them)`
        );
      }
    }
  );

program
  .command("link")
  .description("Build jetlog.app import deeplinks for a payload")
  .argument("<file>", "file to read, or - for stdin")
  .option("--scheme <scheme>", "https or jetlog", "https")
  .option("--max-length <n>", "max URL length per link", "6000")
  .option("--open", "open the first link with the OS opener")
  .action(
    async (
      file: string,
      opts: { scheme: DeeplinkScheme; maxLength: string; open?: boolean }
    ) => {
      const content = await readInput(file);
      const data = JSON.parse(content);
      const result = validatePayload(data);
      printTextNotes(result);
      if (!importable(result) || !result.payload) {
        printValidationErrors(result);
        process.exitCode = 1;
        return;
      }
      const links = buildImportLinks(result.payload, {
        scheme: opts.scheme,
        maxLength: Number.parseInt(opts.maxLength, 10)
      });
      for (const link of links) console.log(link);
      if (opts.open && links[0]) {
        await openLink(links[0]);
      }
    }
  );

program
  .command("push")
  .description(PUSH_DESCRIPTION)
  .argument("<file>", "file to read, or - for stdin")
  .option("--base-url <url>", "override API base URL", "https://jetlog.app")
  .option("--dry-run", "only validate, do not send")
  .action(async (file: string, opts: { baseUrl: string; dryRun?: boolean }) => {
    await runPush(await readInput(file), opts);
  });

const ai = program.command("ai").description("AI-assisted conversion (bring your own API key)");

ai.command("convert")
  .description("Convert a logbook file to Jetlog JSON using an LLM")
  .argument("<file>", "file to convert (csv, tsv, txt, json, md)")
  .option("--provider <provider>", "anthropic or openai", "anthropic")
  .option("--model <model>", "model override")
  .option("-o, --output <file>", "output file (default: stdout)")
  .option("--instructions <text>", "extra instructions for the model")
  .action(
    async (
      file: string,
      opts: { provider: "anthropic" | "openai"; model?: string; output?: string; instructions?: string }
    ) => {
      const apiKeyEnv = opts.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const apiKey = process.env[apiKeyEnv];
      if (!apiKey) {
        console.error(`error: ${apiKeyEnv} is not set`);
        process.exitCode = 1;
        return;
      }
      const content = await readFile(file, "utf-8");
      const provider = createProvider(opts.provider, apiKey);
      const model =
        opts.model ??
        process.env.JETLOG_AI_MODEL ??
        (opts.provider === "anthropic" ? ANTHROPIC_DEFAULT_MODEL : OPENAI_DEFAULT_MODEL);

      const { payload, warnings } = await aiConvert(content, {
        provider,
        model,
        instructions: opts.instructions,
        jsonSchema: getJsonSchema()
      });

      for (const warning of warnings) console.error(`warning: ${warning}`);

      const parsed = payloadSchema.safeParse(payload);
      const entries = parsed.success ? parsed.data.entries ?? [] : [];
      if (parsed.success) {
        const text = validatePayload(payload);
        printTextNotes(text);
        for (const line of text.textErrors) console.error(`error: ${line}`);
        if (text.textErrors.length > 0) process.exitCode = 1;
      }
      const dates = entries.map((e) => e.date).sort();
      const range = dates.length > 0 ? `${dates[0]} to ${dates[dates.length - 1]}` : "n/a";
      console.error(`converted ${entries.length} entries, date range ${range}`);
      console.error("nothing was written to Jetlog. Use `jetlog link` or `jetlog import --from deeplink-json` to import it.");

      const output = JSON.stringify(payload, null, 2);
      if (opts.output) {
        await writeFile(opts.output, output, "utf-8");
      } else {
        console.log(output);
      }
    }
  );

/** `--since`/`--until` as a derived-date period; undefined when neither is given. */
function parsePeriod(since: string | undefined, until: string | undefined): Period | undefined {
  for (const [flag, value] of [["--since", since], ["--until", until]] as const) {
    if (value !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${flag} must be a date like 2026-01-31`);
  }
  return since || until ? { from: since, to: until } : undefined;
}

async function runReadCommand(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof ApiError) {
      console.error(`error: ${err.message}`);
    } else {
      console.error(`error: ${(err as Error).message}`);
    }
    process.exitCode = 1;
  }
}

program
  .command("login")
  .description("Log in to Jetlog via the device-code flow")
  .option("--scope <scope>", 'read or write (files and signatures are requested along with it; for write, also switch on "Make changes to your logbook" in the app)', "read")
  .option("--roster", "also ask for the roster permission: read your roster, and change it together with --scope write (off unless you ask)")
  .option("--profile <name>", "credential profile to save under", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .option("--no-qr", "don't print the QR code in the terminal")
  .option("--open", "also open the sign-in link in a browser")
  .action(async (opts: { scope: string; roster?: boolean; profile: string; baseUrl?: string; qr: boolean; open?: boolean }) => {
    const scope = opts.scope;
    if (scope !== "read" && scope !== "write") {
      console.error("error: --scope must be read or write");
      process.exitCode = 1;
      return;
    }
    await runReadCommand(() =>
      login({ profile: opts.profile, scope, roster: opts.roster, baseUrl: opts.baseUrl, qr: opts.qr, open: opts.open })
    );
  });

program
  .command("logout")
  .description("Remove the locally stored Jetlog credential")
  .option("--profile <name>", "credential profile to remove", "default")
  .action(async (opts: { profile: string }) => {
    await runReadCommand(() => logout(opts.profile));
  });

program
  .command("whoami")
  .description("Show the account and token behind the active login")
  .option("--profile <name>", "credential profile", "default")
  .option("--json", "machine-readable output")
  .action(async (opts: { profile: string; json?: boolean }) => {
    await runReadCommand(() => whoami(opts.profile, { json: opts.json }));
  });

const token = program.command("token").description("Manage the stored credential");

token
  .command("print")
  .description("Print the active token (explicit opt-in only; never printed otherwise)")
  .option("--profile <name>", "credential profile", "default")
  .action(async (opts: { profile: string }) => {
    const { resolveToken } = await import("./auth/credentials.js");
    const value = await resolveToken(opts.profile);
    if (!value) {
      console.error(`error: not logged in (profile: ${opts.profile})`);
      process.exitCode = 1;
      return;
    }
    console.log(value);
  });

function addReadFormatOptions<T extends Command>(cmd: T): T {
  return cmd
    .option("--profile <name>", "credential profile", "default")
    .option("--base-url <url>", "override API base URL (for local dev)")
    .option("--json", "JSON output")
    .option("--csv", "CSV output")
    .option("--table", "table output (default)") as T;
}

interface EntryFilterOpts {
  profile: string;
  baseUrl?: string;
  json?: boolean;
  csv?: boolean;
  table?: boolean;
  from?: string;
  to?: string;
  type?: string;
  registration?: string;
  airport?: string;
  flightNumber?: string;
  personId?: string;
  role?: string;
  includeDeleted?: boolean;
  limit?: string;
  all?: boolean;
}

function addEntryFilters<T extends Command>(cmd: T): T {
  return cmd
    .option("--from <date>", "YYYY-MM-DD, inclusive")
    .option("--to <date>", "YYYY-MM-DD, inclusive")
    .option("--type <type>", "flight or fstd")
    .option("--registration <reg>", "aircraft registration")
    .option("--airport <icao>", "departure or arrival airport")
    .option("--flight-number <n>", "flight number")
    .option("--person-id <id>", "crew person id")
    .option("--role <role>", "crew role")
    .option("--include-deleted", "include soft-deleted entries")
    .option("--limit <n>", "page size, max 200", "50")
    .option("--all", "fetch every page instead of just the first") as T;
}

const entries = program.command("entries").description("Query your logbook entries");

for (const sub of [entries.command("list").description("List entries"), entries.command("search").description("Search entries (alias of list)")]) {
  addEntryFilters(addReadFormatOptions(sub)).action(async (opts: EntryFilterOpts) => {
    await runReadCommand(() =>
      entriesList({
        profile: opts.profile,
        baseUrl: opts.baseUrl,
        format: parseOutputFormat(opts),
        from: opts.from,
        to: opts.to,
        type: opts.type,
        registration: opts.registration,
        airport: opts.airport,
        flightNumber: opts.flightNumber,
        personId: opts.personId,
        role: opts.role,
        includeDeleted: opts.includeDeleted,
        limit: opts.limit ? Number.parseInt(opts.limit, 10) : undefined,
        all: opts.all
      })
    );
  });
}

addReadFormatOptions(program.command("people").description("List people in your logbook")).action(
  async (opts: { profile: string; baseUrl?: string; json?: boolean; csv?: boolean; table?: boolean }) => {
    await runReadCommand(() => peopleList({ profile: opts.profile, baseUrl: opts.baseUrl, format: parseOutputFormat(opts) }));
  }
);

addReadFormatOptions(program.command("aircraft").description("List aircraft in your logbook")).action(
  async (opts: { profile: string; baseUrl?: string; json?: boolean; csv?: boolean; table?: boolean }) => {
    await runReadCommand(() => aircraftList({ profile: opts.profile, baseUrl: opts.baseUrl, format: parseOutputFormat(opts) }));
  }
);

addReadFormatOptions(
  program
    .command("places")
    .description("List the places in your logbook (airports and your own places), or search them")
    .option("--search <text>", "code prefix (code, ICAO or IATA) or part of the name, any case")
    .option("--limit <n>", "one page of this many places, max 1000 (default: every place)")
    .option("--offset <n>", "start the page at this offset (default: every place)")
).action(
  async (opts: { profile: string; baseUrl?: string; json?: boolean; csv?: boolean; table?: boolean; search?: string; limit?: string; offset?: string }) => {
    await runReadCommand(() =>
      placesList({
        profile: opts.profile,
        baseUrl: opts.baseUrl,
        format: parseOutputFormat(opts),
        search: opts.search,
        limit: opts.limit !== undefined ? Number(opts.limit) : undefined,
        offset: opts.offset !== undefined ? Number(opts.offset) : undefined
      })
    );
  }
);

program
  .command("export")
  .description("Export your full logbook (paginated, streamed to disk)")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .option("-o, --output <file>", "output file (default: stdout)")
  .option("--format <format>", "json or csv", "json")
  .option("--include-deleted", "include soft-deleted entries")
  .action(
    async (opts: { profile: string; baseUrl?: string; output?: string; format: "json" | "csv"; includeDeleted?: boolean }) => {
      await runReadCommand(() =>
        runExport({
          profile: opts.profile,
          baseUrl: opts.baseUrl,
          output: opts.output,
          format: opts.format,
          includeDeleted: opts.includeDeleted
        })
      );
    }
  );

program
  .command("times")
  .description("Compute per-entry flight times (PIC, night, IFR, EASA columns, ...) for a logbook file")
  .argument("<file>", "file to convert and compute times for")
  .requiredOption(
    "--from <format>",
    "csv | foreflight | logten | pilotlog | flylog | safelog | skylife | chrono | rblogbook | flightlogger | excel | monthly-overview | jetlog-csv | deeplink-json | jetlog | auto"
  )
  .option("--self <name>", "which crew name in the file is you (LogTen); default: the name that appears most often")
  .option("--self-role <role>", "credit yourself this role on every entry (csv, foreflight: formats whose rows do not say)")
  .option("--json", "print the per-entry calculation as JSON instead of a table")
  .option("--profile <name>", "credential profile whose airport catalog and places are used when logged in", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .option("--offline", "do not fetch the airport catalog: resolve no airports (night time and distance-based figures are then not computed)")
  .action(
    async (
      file: string,
      opts: { from: ConvertFormat; self?: string; selfRole?: string; json?: boolean; profile: string; baseUrl?: string; offline?: boolean }
    ) => {
      const content = await readFile(file, "utf-8");
      await useLoggedInAirportsIfAvailable({ profile: opts.profile, baseUrl: opts.baseUrl, offline: opts.offline });
      const { calculated, parseWarnings, notes } = await computeFileEntryTimes(opts.from, content, basename(file), {
        selfRole: opts.selfRole,
        selfName: opts.self
      });

      for (const warning of parseWarnings) console.error(`warning: ${warning}`);
      for (const note of notes) console.error(note);

      if (opts.json) {
        console.log(JSON.stringify(calculated, null, 2));
      } else if (calculated.length > 0) {
        console.log(formatEntryTimesTable(calculated));
      }
      reportSelfOutcome(calculated.length, "computed times for");
    }
  );

program
  .command("totals")
  .description("Compute aggregate flight-time totals for a logbook file, or for your logged-in Jetlog data")
  .argument("[file]", "file to convert and total up, or omit to use your logged-in Jetlog data")
  .option(
    "--from <format>",
    "csv | foreflight | logten | pilotlog | flylog | safelog | skylife | chrono | rblogbook | flightlogger | excel | monthly-overview | jetlog-csv | deeplink-json | jetlog | auto (required when a file is given)"
  )
  .option("--self <name>", "which crew name in the file is you (LogTen); default: the name that appears most often")
  .option("--self-role <role>", "credit yourself this role on every entry (csv, foreflight: formats whose rows do not say)")
  .option("--json", "print the totals as a JSON object instead of a summary")
  .option("--since <date>", "only count entries whose derived date is on or after this date (YYYY-MM-DD)")
  .option("--until <date>", "only count entries whose derived date is on or before this date (YYYY-MM-DD)")
  .option("--profile <name>", "credential profile (when no file is given, and for the airport catalog when logged in)", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .option("--offline", "do not fetch the airport catalog: resolve no airports (night time and distance-based figures are then not computed)")
  .action(
    async (
      file: string | undefined,
      opts: {
        from?: ConvertFormat;
        self?: string;
        selfRole?: string;
        json?: boolean;
        since?: string;
        until?: string;
        profile: string;
        baseUrl?: string;
        offline?: boolean;
      }
    ) => {
      await runReadCommand(async () => {
        const period = parsePeriod(opts.since, opts.until);
        if (file) {
          if (!opts.from) {
            throw new Error("--from is required when a file is given");
          }
          const content = await readFile(file, "utf-8");
          await useLoggedInAirportsIfAvailable({ profile: opts.profile, baseUrl: opts.baseUrl, offline: opts.offline });
          const { entryTimesResult, ...totals } = await computeFileTotals(opts.from, content, basename(file), {
            period,
            selfRole: opts.selfRole,
            selfName: opts.self
          });

          for (const warning of entryTimesResult.parseWarnings) console.error(`warning: ${warning}`);
          for (const note of entryTimesResult.notes) console.error(note);
          console.log(opts.json ? JSON.stringify(totals, null, 2) : formatTotalsSummary(totals, period));
          reportSelfOutcome(entryTimesResult.calculated.length, "computed totals from");
        } else {
          const client = await requireClient(opts.profile, opts.baseUrl);
          const { notes, ...totals } = await computeProfileTotals(client, {
            profile: opts.profile,
            offline: opts.offline,
            period
          });
          for (const note of notes) console.error(note);
          console.log(opts.json ? JSON.stringify(totals, null, 2) : formatTotalsSummary(totals, period));
        }
      });
    }
  );

program
  .command("import")
  .description("Import a logbook file into your Jetlog account (requires `jetlog login --scope write`)")
  .argument("<files...>", "file(s) to import, see `jetlog convert`'s --from for multi-file formats (e.g. rblogbook)")
  .requiredOption(
    "--from <format>",
    "logten | pilotlog | flylog | safelog | skylife | chrono | rblogbook | flightlogger | excel | monthly-overview | jetlog-csv | deeplink-json | auto"
  )
  .option("--dry-run", "parse, match and preview only, never writes")
  .option("--yes", "skip the confirmation prompt")
  .option("--label <text>", "label for the import batch (shown in `jetlog batches list` and the app's Settings screen)")
  .option("--self <name>", "which crew name in the file is you (LogTen); default: the name that appears most often")
  .option("--include-future", "keep rows dated after today (see `jetlog convert --include-future`)")
  .option(
    "--as-new",
    "materialize every row that would otherwise match an existing entry as an independent new entry instead " +
      "(all-or-nothing for this run, see https://github.com/jvdvleuten/jetlog-cli/blob/main/docs/IMPORTERS.md)"
  )
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(
    async (
      files: string[],
      opts: {
        from: string;
        dryRun?: boolean;
        yes?: boolean;
        label?: string;
        self?: string;
        includeFuture?: boolean;
        asNew?: boolean;
        profile: string;
        baseUrl?: string;
      }
    ) => {
      await runReadCommand(() =>
        runImport({
          files,
          from: opts.from,
          dryRun: opts.dryRun,
          yes: opts.yes,
          label: opts.label,
          self: opts.self,
          includeFuture: opts.includeFuture,
          asNew: opts.asNew,
          profile: opts.profile,
          baseUrl: opts.baseUrl
        })
      );
    }
  );

const batches = program.command("batches").description("Manage CLI import batches");

addReadFormatOptions(batches.command("list").description("List import batches")).action(
  async (opts: { profile: string; baseUrl?: string; json?: boolean; csv?: boolean; table?: boolean }) => {
    await runReadCommand(() => batchesList({ profile: opts.profile, baseUrl: opts.baseUrl, format: parseOutputFormat(opts) }));
  }
);

batches
  .command("remove")
  .description("Remove an import batch's created entries (soft-delete), previewing first")
  .argument("[id]", "import batch id, omit when passing --all-cli")
  .option("--all-cli", "remove every CLI-created entry across all import batches, ignoring [id]")
  .option("--include-link-signed", "also remove entries that were signed through a signing link a token created (kept by default)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(
    async (
      id: string | undefined,
      opts: { allCli?: boolean; includeLinkSigned?: boolean; yes?: boolean; profile: string; baseUrl?: string }
    ) => {
      await runReadCommand(() => {
        if (opts.allCli) {
          return batchesRemoveAllCli({ profile: opts.profile, baseUrl: opts.baseUrl, yes: opts.yes, includeLinkSigned: opts.includeLinkSigned });
        }
        if (!id) throw new Error("either pass <id> or --all-cli");
        return batchesRemove({ profile: opts.profile, baseUrl: opts.baseUrl, id, yes: opts.yes, includeLinkSigned: opts.includeLinkSigned });
      });
    }
  );

batches
  .command("remove-all-cli")
  .description("Remove every CLI-created entry across all import batches, previewing first")
  .option("--include-link-signed", "also remove entries that were signed through a signing link a token created (kept by default)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (opts: { includeLinkSigned?: boolean; yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() =>
      batchesRemoveAllCli({ profile: opts.profile, baseUrl: opts.baseUrl, yes: opts.yes, includeLinkSigned: opts.includeLinkSigned })
    );
  });

const roster = program
  .command("roster")
  .enablePositionalOptions()
  .description(
    "Read your roster, change roster days and upload a roster file (needs `jetlog login --roster`; changes and upload also need --scope write). " +
      "With no subcommand it lists the roster."
  )
  .option("--from <date>", "YYYY-MM-DD, inclusive (default: today, UTC)")
  .option("--to <date>", "YYYY-MM-DD, inclusive (default: 30 days after --from; at most 62 days in all)")
  .option("--json", "print the server answer as JSON")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .addHelpText(
    "after",
    `
Times are UTC. Roster days are duty, standby, ground and off days, with the
planned and flown flights under their day. The last column of a day is its id,
which \`roster update\` and \`roster remove\` take.

Changing a day only proposes the change and prints a preview. Nothing is written
until \`jetlog changes apply <id>\`, which asks for a confirmation.

A roster file you upload is not read by the server: the Jetlog app on your own
device picks it up and imports it.`
  )
  .action(async (opts: { from?: string; to?: string; json?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => rosterShow({ profile: opts.profile, baseUrl: opts.baseUrl, from: opts.from, to: opts.to, json: opts.json }));
  });

interface RosterDayOpts {
  start?: string;
  end?: string;
  from?: string;
  to?: string;
  code?: string;
  remarks?: string;
  json?: boolean;
  profile: string;
  baseUrl?: string;
}

function addRosterDayOptions<T extends Command>(cmd: T): T {
  return cmd
    .option("--start <HH:MM>", "start, UTC time of day (duty and standby days need start and end)")
    .option("--end <HH:MM>", "end, UTC time of day (before the start means the next day)")
    .option("--from <ICAO>", "first airport")
    .option("--to <ICAO>", "last airport")
    .option("--code <code>", "roster code, at most 16 characters")
    .option("--remarks <text>", "remarks")
    .option("--json", "machine-readable output")
    .option("--profile <name>", "credential profile", "default")
    .option("--base-url <url>", "override API base URL (for local dev)") as T;
}

addRosterDayOptions(
  roster
    .command("set")
    .description("Propose a new roster day (needs the roster and write permissions). Writes nothing until `jetlog changes apply`")
    .argument("<date>", "YYYY-MM-DD")
    .argument("<type>", ROSTER_DAY_TYPES.join(", "))
).action(async (date: string, type: string, opts: RosterDayOpts) => {
  await runReadCommand(() => rosterSet({ ...opts, date, type }));
});

addRosterDayOptions(
  roster
    .command("update")
    .description("Propose a change to one roster day. The type cannot change: remove the day and set another")
    .argument("<id>", "roster day id, the last column of `jetlog roster`")
    .option("--date <date>", "move the day to this date, YYYY-MM-DD")
).action(async (id: string, opts: RosterDayOpts & { date?: string }) => {
  await runReadCommand(() => rosterUpdate({ ...opts, id }));
});

roster
  .command("remove")
  .description("Propose to remove one roster day. Writes nothing until `jetlog changes apply`")
  .argument("<id>", "roster day id, the last column of `jetlog roster`")
  .option("--json", "machine-readable output")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (id: string, opts: { json?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => rosterRemove({ ...opts, id }));
  });

roster
  .command("upload")
  .description("Hand a roster file to your Jetlog account (PDF, ICS, CSV, TXT, HTML, XLSX, PNG, JPEG or HEIC, up to 10 MiB; needs the roster and write permissions)")
  .argument("<file>", "local roster file")
  .option("--json", "print the server answer as JSON")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (file: string, opts: { json?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => rosterUpload({ ...opts, file }));
  });

const attachments = program.command("attachments").description("Files on logbook entries (add needs `jetlog login --scope write`)");

addReadFormatOptions(attachments.command("list").description("List the files on an entry").argument("<entry-id>", "entry id")).action(
  async (entryId: string, opts: { profile: string; baseUrl?: string; json?: boolean; csv?: boolean; table?: boolean }) => {
    await runReadCommand(() => attachmentsList({ profile: opts.profile, baseUrl: opts.baseUrl, entryId, format: parseOutputFormat(opts) }));
  }
);

attachments
  .command("add")
  .description("Upload files and attach them to an entry (PNG, JPEG, HEIC or PDF, up to 25 MiB, 20 per entry)")
  .argument("<entry-id>", "entry id")
  .argument("<files...>", "local file(s) to attach")
  .option("--name <file_name>", "file name to store (a single file only), default: the local file name")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryId: string, files: string[], opts: { name?: string; yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => attachmentsAdd({ profile: opts.profile, baseUrl: opts.baseUrl, entryId, files, name: opts.name, yes: opts.yes }));
  });

attachments
  .command("get")
  .description("Download an entry file by its attachment id (signature images need `signatures get`)")
  .argument("<attachment-id>", "attachment id, as shown by `attachments list`")
  .option("-o, --output <path>", "file or directory to write to (default: the current directory)")
  .option("--force", "overwrite an existing file")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (attachmentId: string, opts: { output?: string; force?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() =>
      attachmentsGet({ profile: opts.profile, baseUrl: opts.baseUrl, attachmentId, output: opts.output, force: opts.force })
    );
  });

attachments
  .command("remove")
  .description("Remove a file from its entry")
  .argument("<entry-attachment-id>", "file row id, the first column of `attachments list`")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (id: string, opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => attachmentsRemove({ profile: opts.profile, baseUrl: opts.baseUrl, id, yes: opts.yes }));
  });

const photos = program.command("photos").description("Photos of people in your logbook (set needs `jetlog login --scope write`)");

photos
  .command("set")
  .description("Set a person's photo (PNG or JPEG, up to 2 MiB)")
  .argument("<person-id>", "person id")
  .argument("<image>", "local image file")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (personId: string, image: string, opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => photosSet({ profile: opts.profile, baseUrl: opts.baseUrl, personId, image, yes: opts.yes }));
  });

photos
  .command("get")
  .description("Download a person's photo")
  .argument("<person-id>", "person id")
  .option("-o, --output <path>", "file or directory to write to (default: the current directory)")
  .option("--force", "overwrite an existing file")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (personId: string, opts: { output?: string; force?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => photosGet({ profile: opts.profile, baseUrl: opts.baseUrl, personId, output: opts.output, force: opts.force }));
  });

const signatures = program
  .command("signatures")
  .description("Signatures on logbook entries (changes need `jetlog login --scope write`; images need the signatures permission). Attach, replace and remove are recorded in your audit log.");

signatures
  .command("show")
  .description("Show an entry's signature state and checksum (the image itself: `signatures get`)")
  .argument("<entry-id>", "entry id")
  .option("--json", "machine-readable output")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryId: string, opts: { json?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesShow({ profile: opts.profile, baseUrl: opts.baseUrl, entryId, json: opts.json }));
  });

signatures
  .command("get")
  .description("Download the signature image of a signed entry (needs the signatures permission)")
  .argument("<entry-id>", "entry id")
  .option("-o, --output <path>", "file or directory to write to (default: the current directory)")
  .option("--force", "overwrite an existing file")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryId: string, opts: { output?: string; force?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesGet({ profile: opts.profile, baseUrl: opts.baseUrl, entryId, output: opts.output, force: opts.force }));
  });

signatures
  .command("attach")
  .description("Attach a PNG image (up to 5 MiB) as the signature of an entry. On a signed entry it replaces the signature")
  .argument("<entry-id>", "entry id")
  .argument("<image>", "local PNG file")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryId: string, image: string, opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesAttach({ profile: opts.profile, baseUrl: opts.baseUrl, entryId, image, yes: opts.yes }));
  });

signatures
  .command("attach-many")
  .description("Attach signature images to many entries in one write (one line in `jetlog batches list`, one notification)")
  .argument("<list>", 'JSON file: an array of { "entry_id": "...", "file": "signature.png" }, relative paths are read from the list\'s folder')
  .option("--replace", "replace the signature of entries that are already signed (they are skipped otherwise)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (list: string, opts: { replace?: boolean; yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesAttachMany({ profile: opts.profile, baseUrl: opts.baseUrl, list, replace: opts.replace, yes: opts.yes }));
  });

signatures
  .command("remove")
  .description("Remove the signature image from signed entries (they go back to unsigned)")
  .argument("<entry-id...>", "entry id(s)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryIds: string[], opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesRemove({ profile: opts.profile, baseUrl: opts.baseUrl, entryIds, yes: opts.yes }));
  });

signatures
  .command("waive")
  .description("Waive the signature on unsigned entries")
  .argument("<entry-id...>", "entry id(s)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryIds: string[], opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesWaive({ profile: opts.profile, baseUrl: opts.baseUrl, entryIds, yes: opts.yes }));
  });

signatures
  .command("unwaive")
  .description("Undo a waived signature")
  .argument("<entry-id...>", "entry id(s)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryIds: string[], opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesUnwaive({ profile: opts.profile, baseUrl: opts.baseUrl, entryIds, yes: opts.yes }));
  });

signatures
  .command("request")
  .description("Create a remote signing link for up to 20 entries (valid 48 hours, printed once)")
  .argument("<entry-id...>", "entry id(s)")
  .option("--yes", "skip the confirmation prompt")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (entryIds: string[], opts: { yes?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesRequest({ profile: opts.profile, baseUrl: opts.baseUrl, entryIds, yes: opts.yes }));
  });

signatures
  .command("revoke")
  .description("Revoke a signing link this login created")
  .argument("<request-id>", "request id, as printed by `signatures request`")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (requestId: string, opts: { profile: string; baseUrl?: string }) => {
    await runReadCommand(() => signaturesRevoke({ profile: opts.profile, baseUrl: opts.baseUrl, requestId }));
  });

const changes = program
  .command("changes")
  .description(
    "Propose, inspect and apply targeted edits to existing entries, people, aircraft and places " +
      "(requires `jetlog login --scope write`). Propose writes nothing; apply writes after a confirmation."
  );

changes
  .command("propose")
  .description("Propose changes from a JSON payload (file or stdin). Writes nothing, prints a preview and the apply command")
  .argument("[file]", "JSON payload file, or - (the default) for stdin")
  .option("--json", "machine-readable output")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .addHelpText(
    "after",
    `
Payload: {"summary": "...", "operations": [{"op", "resource", "id", "data"}]}.
op is create, update or delete. resource is entry, person, aircraft, fstd,
place, entry_attachment or signature_link. Print the full JSON Schema with
\`jetlog changes schema\`. Times are UTC, "HH:MM". A place takes only icao,
iata, code, name, latitude, longitude, country_code, timezone, kind and
is_deleted (see \`jetlog places\` for the ids).

Example, correct the registration of one entry:

  echo '{
    "summary": "Correct the registration on the 2026-03-14 flight",
    "operations": [
      { "op": "update", "resource": "entry", "id": "<entry id>", "data": { "registration": "PH-EZA" } }
    ]
  }' | jetlog changes propose -

Nothing is written. The preview shows before and after per field, plus the
change id. Show it to the pilot, and only after an explicit yes run
\`jetlog changes apply <id>\`. Needs \`jetlog login --scope write\`.`
  )
  .action(async (file: string | undefined, opts: { json?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => changesPropose({ profile: opts.profile, baseUrl: opts.baseUrl, file, json: opts.json }));
  });

changes
  .command("schema")
  .description("Print the JSON Schema of the `changes propose` payload")
  .action(() => {
    console.log(JSON.stringify(getProposeChangesJsonSchema(), null, 2));
  });

changes
  .command("show")
  .description("Show a pending change's preview and status")
  .argument("<id>", "pending change id")
  .option("--json", "machine-readable output")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (id: string, opts: { json?: boolean; profile: string; baseUrl?: string }) => {
    await runReadCommand(() => changesShow({ profile: opts.profile, baseUrl: opts.baseUrl, id, json: opts.json }));
  });

changes
  .command("apply")
  .description("Apply a pending change for real, previewing and confirming first")
  .argument("<id>", "pending change id")
  .option("--yes", "skip the confirmation prompt. Agents: pass this only after the pilot said yes to this exact preview in chat")
  .option("--operation-indices <indices>", "comma-separated subset of operation indices to apply")
  .option("--profile <name>", "credential profile", "default")
  .option("--base-url <url>", "override API base URL (for local dev)")
  .action(async (id: string, opts: { yes?: boolean; operationIndices?: string; profile: string; baseUrl?: string }) => {
    await runReadCommand(() =>
      changesApply({
        profile: opts.profile,
        baseUrl: opts.baseUrl,
        id,
        yes: opts.yes,
        operationIndices: opts.operationIndices
          ? opts.operationIndices.split(",").map((s) => Number.parseInt(s.trim(), 10))
          : undefined
      })
    );
  });

program
  .command("guide")
  .description("Print the guide for coding agents (Claude Code, Codex) that work with the pilot's logbook through this CLI")
  .action(async () => {
    const { printGuide } = await import("./commands/guide.js");
    printGuide();
  });

const skill = program
  .command("skill")
  .description("Install the Jetlog agent skill, so Claude Code and Codex know how to use this CLI");

function skillAction(run: "skillInstall" | "skillUninstall") {
  return async (opts: { claude?: boolean; codex?: boolean; project?: boolean }) => {
    await runReadCommand(async () => {
      const mod = await import("./commands/skill.js");
      await mod[run](opts);
    });
  };
}

skill
  .command("install")
  .description(
    "Write the skill for Claude Code (~/.claude/skills/jetlog) and Codex (~/.agents/skills/jetlog). " +
      "Overwrites an older Jetlog skill. With no flag, installs for both."
  )
  .option("--claude", "install for Claude Code only")
  .option("--codex", "install for Codex only")
  .option("--project", "install in this project (.claude/skills, .agents/skills) instead of your home folder")
  .action(skillAction("skillInstall"));

skill
  .command("uninstall")
  .description("Remove the Jetlog skill again (same flags as install)")
  .option("--claude", "remove from Claude Code only")
  .option("--codex", "remove from Codex only")
  .option("--project", "remove from this project instead of your home folder")
  .action(skillAction("skillUninstall"));

/** Set by `jetlog mcp`: stdout carries the protocol there, and the notice goes to the model instead. */
let mcpMode = false;

program
  .command("mcp")
  .description("Run a stdio MCP server exposing Jetlog import tools")
  .action(async () => {
    mcpMode = true;
    const { runMcpServer } = await import("./mcp.js");
    await runMcpServer();
  });

// After the command, one stderr line when the server said a newer jetlog-cli exists (at most once a day).
void program.parseAsync(process.argv).then(async () => {
  if (!mcpMode) await printUpdateNoticeIfDue();
});
