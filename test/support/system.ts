// The whole system for one seam-1 test: a fake OLIS at a simulated time, the ingest worker's full
// pull into a database in a disposable directory, and the MCP handler reading that database. It
// wires the production packages through their entry points, the way src/bin/ does.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as nodePause } from "node:timers/promises";
import { loadIngestConfig, loadServerConfig, type ServerConfig } from "#/packages/config/index.ts";
import { checkpointIndex } from "#/packages/database/checkpoint.ts";
import type { Embedder } from "#/packages/embedder/index.ts";
import {
  runFullPull,
  runIncrement,
  type FullPullResult,
  type IncrementResult,
  type IngestDeps,
} from "#/packages/ingest/index.ts";
import { runIngestLoop } from "#/packages/ingest/loop.ts";
import { committedAliasFilePath, readLegislatorAliases } from "#/packages/legislators/aliases.ts";
import { createSessionGatewayHandler, type SessionGatewayHandler } from "#/packages/mcp-server/handler.ts";
import { createSimulatedClock, type SimulatedClock } from "./clock.ts";
import { createFakeEmbedder } from "./fake-embedder.ts";
import { startFakeOlis, type FakeOlis, type FakeOlisOptions } from "./fake-olis.ts";
import { snapshotFixturePath } from "./oregonai-snapshot.ts";
import { modelPath } from "./real-embedder.ts";
import { templateCacheVariable } from "./template-cache.ts";
import { createTempDatabase, type TempDatabase } from "./temp-database.ts";

/** Seam 1 runs under a zone other than Pacific, so code that relies on local time fails (test/CLAUDE.md). */
function assertNotPacific(): void {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone === "America/Los_Angeles") {
    throw new Error(
      "The tests must run under a time zone other than Pacific: vitest.config.ts sets TZ for the workers",
    );
  }
}

/** A JSON report the worker wrote beside the database. */
function readReport(databasePath: string, name: string): Record<string, unknown> {
  const report: unknown = JSON.parse(readFileSync(join(dirname(databasePath), name), "utf8"));
  if (typeof report !== "object" || report === null || Array.isArray(report)) {
    throw new Error(`${name} is not a JSON object`);
  }
  return report as Record<string, unknown>;
}

export type SystemOptions = {
  /** An ISO-8601 instant with an offset: the simulated time of the fake OLIS, the worker and the server. */
  clockAt: string;
  /** The deployment's Session (the SESSION_KEY variable). */
  sessionKey?: string;
  /**
   * The path of the OregonAI snapshot file the worker builds with (the SNAPSHOT_PATH variable): the
   * committed fixture unless a test gives another.
   */
  snapshot?: string;
  /**
   * Whether the fake OLIS serves the rows that link documents, and the documents. Off by default:
   * pulling the fixture's 314 documents takes seconds, and a test of `get_measure` reads none.
   */
  documents?: boolean;
  olis?: Omit<FakeOlisOptions, "clock" | "documents">;
  /**
   * The Statutes Affected Table's URL for the worker (the STATUTES_AFFECTED_TABLE_URL variable), made from the fake
   * OLIS's origin: `tableUrlOn` (test/support/statutes-affected-table.ts) points it at the fixture's table. Unset by
   * default, as a deployment that does not load the table leaves it.
   */
  statutesAffectedTableUrl?: (olisOrigin: string) => string;
  /**
   * How long the worker waits for an answer, or for the next byte of one, before an attempt to fetch a document is given up
   * as stalled (OLIS_DOCUMENT_STALL_MS, ticket #167); a test that makes one hang or stall sets it short.
   */
  documentTimeoutMs?: number;
  /**
   * The overall cap on one attempt to fetch a document, however its bytes keep coming (OLIS_DOCUMENT_CAP_MS, ticket #167):
   * a test of a file that trickles past it sets it short.
   */
  documentCapMs?: number;
  /**
   * Makes the worker's pause between attempts to fetch a document the real one: `timers/promises` `setTimeout`, which
   * waits the real time and, when the signal aborts, rejects with an `AbortError` whose `cause` is the signal's reason
   * (ticket #113). Off by default, so the worker never pauses and a test reads how many attempts there were.
   */
  pauseLikeNode?: boolean;
  /**
   * Rewrites the fake OLIS's service root, ending in a slash, into the OLIS_BASE_URL the worker is
   * given. For writing the root the way docs/research/olis-odata.md does, without the slash.
   */
  olisBaseUrl?: (serviceRoot: string) => string;
  /**
   * The embedder the worker and the server share, as the entry scripts would make one. A fake by default
   * (test/support/fake-embedder.ts): a test of how well search ranks passes the real one
   * (`loadRealEmbedder()`, test/support/real-embedder.ts).
   */
  embedder?: Embedder;
  /** Further environment variables for the server's configuration (MCP_PATH, MCP_PORT, ...). */
  serverEnv?: Record<string, string>;
  /**
   * The `fetch` the server's handler reads OLIS with (the live lookup of get_measure), as the entry script passes the
   * global one, which is the default. A test that does something while a lookup waits wraps it (ticket #201).
   */
  serverFetch?: typeof fetch;
  /** The worker's rhythms (the INGEST_INCREMENTS and INGEST_FULL_PULL variables): unset, as a deployment leaves them. */
  ingest?: { increments?: string; fullPull?: string; hashSampleSize?: string };
  /**
   * The randomness the worker draws the hash sample's documents with (a number in [0, 1)), as the entry script would
   * pass `Math.random`. `() => 0` by default: the sample is the first documents by id, so a test can name them.
   */
  random?: () => number;
  /** The alias file the worker reads, as the entry script would pass it. The committed one by default. */
  legislatorAliasesPath?: string;
  /**
   * The transcript files in the folder the worker is pointed at (the TRANSCRIPTS_PATH variable, ticket #134), by file name
   * (`<eventId>.transcript.json`) and content: `madeUpTranscript` (test/support/made-up-transcript.ts) writes one. The folder
   * is made beside the database, so a copy of a template holds it. Unset, the worker is given no folder, as a deployment
   * that has no transcripts leaves it. The server's gate is `serverEnv`'s TRANSCRIPTS_PUBLISHED, which the template ignores.
   */
  transcripts?: Record<string, string>;
};

export type System = {
  clock: SimulatedClock;
  olis: FakeOlis;
  database: TempDatabase;
  /** The server's configuration, as the entry script would load it. */
  serverConfig: ServerConfig;
  /** The folder of transcript files the worker reads (`transcripts`), made when the system was given any; a case may write more files into it before it pulls again. */
  transcriptFolder: string;
  /** The MCP handler, serving the database the full pull wrote. */
  handler: SessionGatewayHandler;
  /**
   * The build report the worker wrote beside the database at the end of its last full pull
   * (`build-report.json`): what an operator reads to chase scans and failed fetches.
   */
  buildReport(): Record<string, unknown>;
  /**
   * The report the worker wrote beside the database at the end of its last nightly hash sample
   * (`hash-sample-report.json`, ticket #20): the mismatches an operator reads.
   */
  hashSampleReport(): Record<string, unknown>;
  /**
   * Runs the worker's full pull again, at the clock's time now, into the same database. `embedder` stands in for the
   * system's own for this pull, to make a pull fail part-way. `withoutTranscriptFolder` runs the pull of a worker whose
   * deployment no longer sets TRANSCRIPTS_PATH (ticket #134).
   */
  pullAgain(options?: { embedder?: Embedder; withoutTranscriptFolder?: boolean }): Promise<FullPullResult>;
  /**
   * Runs the worker's full pull for another Session (its first, so it is not an "again") into the same database, as a
   * deployment would that was pointed at a second Session (ticket #82). The server stays configured for the system's own Session.
   */
  pullAnotherSession(sessionKey: string): Promise<FullPullResult>;
  /**
   * Runs the worker's increment at the clock's time now, into the same database: what a test calls after it moves
   * the clock (and adds rows to the fake) to see what the next increment brings.
   */
  incrementAgain(): Promise<IncrementResult>;
  /**
   * Runs the worker's loop (`runIngestLoop`) from the clock's time now until the clock reaches `until`, an ISO-8601
   * instant. The loop's sleep is the harness's: it moves the simulated clock by the time it was asked to wait, so a
   * test runs a day of the worker's schedule at once and no timer runs. A run that fails throws out of this call.
   * A test that gives `stop` ends the loop when it aborts, as a SIGTERM to the worker does (ticket #113).
   */
  runSchedule(until: string, options?: { stop?: AbortSignal }): Promise<void>;
  /**
   * From now on every request to the fake OLIS, feed or document, moves the simulated clock on by this many
   * milliseconds: OLIS takes time, so a run can be seen to start before a moment and end after it.
   */
  everyRequestTakes(milliseconds: number): void;
  stop(): Promise<void>;
};

/**
 * A system built once, its database kept as a template (ticket #47). `start` gives a case a system of its own: a fresh
 * fake OLIS at the same clock, and a full copy of the template's database files in a directory of its own, so no case
 * can change another's data. A case that only reads takes the copy as it is; a case that changes state changes the
 * fake or the clock and runs `pullAgain`, which then fetches and embeds only what the change adds.
 */
export type SystemTemplate = {
  /**
   * Starts a system on a copy of the template's database. A case may add `serverEnv`, and give `snapshot`, the path of
   * a copy of the snapshot the template was built with that the case then changes (the database holds no path).
   */
  start(extra?: { serverEnv?: Record<string, string>; snapshot?: string; serverFetch?: typeof fetch }): Promise<System>;
};

/** Where the templates of one test run are kept for every file to share: made by the global setup, removed at its end. */
const cacheVariable = templateCacheVariable;

/**
 * The name of the database a system's options build, or undefined when they build one that is not worth keeping. It
 * hashes everything that decides what the full pull writes (the clock, the Session, the documents, the rows the fake
 * adds, the snapshot's bytes, the table's address, the alias file) and leaves out what only the server reads
 * (`serverEnv`). A test that gives its own embedder gets no key: an embedder is code, not data.
 */
function templateKey(options: SystemOptions): string | undefined {
  if (options.embedder !== undefined) return undefined;
  const origin = "http://olis.invalid:1";
  const description = {
    clockAt: options.clockAt,
    sessionKey: options.sessionKey,
    snapshot: createHash("sha256")
      .update(readFileSync(options.snapshot ?? snapshotFixturePath))
      .digest("hex"),
    documents: options.documents,
    olis: options.olis,
    statutesAffectedTableUrl: options.statutesAffectedTableUrl?.(origin),
    documentTimeoutMs: options.documentTimeoutMs,
    documentCapMs: options.documentCapMs,
    olisBaseUrl: options.olisBaseUrl?.(`${origin}/`),
    transcripts: options.transcripts,
    legislatorAliasesPath:
      options.legislatorAliasesPath === undefined
        ? undefined
        : createHash("sha256").update(readFileSync(options.legislatorAliasesPath)).digest("hex"),
  };
  return createHash("sha256").update(JSON.stringify(description)).digest("hex").slice(0, 32);
}

/**
 * Runs `startSystem(options)` once, checkpoints the WAL into the database file, and keeps the files in a directory
 * of their own (the test run's cache when there is one, so that every file asking for the same options shares it).
 * The template is the state the full pull leaves, so use it only for cases whose subject is not the pull itself
 * (test/CLAUDE.md, "Database").
 */
async function buildDirectory(options: SystemOptions, key: string | undefined): Promise<string> {
  const cache = process.env[cacheVariable];
  const target = cache === undefined || key === undefined ? undefined : join(cache, key);
  if (target !== undefined && existsSync(target)) return target;
  const first = await startSystem(options);
  const directory = mkdtempSync(join(cache ?? tmpdir(), "session-gateway-template-"));
  try {
    // The copy leaves out the WAL, so a page left in it would go missing from every copy: the checkpoint throws if it
    // was held back.
    checkpointIndex(first.database.path);
    // After the checkpoint the database file holds everything, so the WAL and its shared-memory file are left out.
    cpSync(dirname(first.database.path), directory, {
      recursive: true,
      filter: (path) => !path.endsWith("-wal") && !path.endsWith("-shm"),
    });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    await first.stop();
  }
  if (target === undefined) {
    // A directory of this process alone: nothing else removes it.
    process.once("exit", () => {
      rmSync(directory, { recursive: true, force: true });
    });
    return directory;
  }
  try {
    renameSync(directory, target);
  } catch (error) {
    // Another file's worker built the same database first and its rename won: use that one. Any other failure is real.
    const code = (error as NodeJS.ErrnoException).code;
    rmSync(directory, { recursive: true, force: true });
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
  return target;
}

const built = new Map<string, Promise<string>>();

/**
 * A template that is built when the first case asks for a system, and only then: a file whose cases all pull for
 * themselves never pays for it. The database is built once for every file of the run that gives the same options.
 */
export function systemTemplate(options: SystemOptions): SystemTemplate {
  const key = templateKey(options);
  const directory = (): Promise<string> => {
    if (key === undefined) return buildDirectory(options, key);
    const known = built.get(key);
    if (known !== undefined) return known;
    const made = buildDirectory(options, key);
    built.set(key, made);
    return made;
  };
  return {
    start: async (extra = {}) =>
      startSystem(
        {
          ...options,
          serverEnv: { ...options.serverEnv, ...extra.serverEnv },
          ...(extra.snapshot === undefined ? {} : { snapshot: extra.snapshot }),
          ...(extra.serverFetch === undefined ? {} : { serverFetch: extra.serverFetch }),
        },
        await directory(),
      ),
  };
}

/**
 * `startSystem` for a case that only reads, or that changes state after the pull: the system is a copy of the template
 * for these options, built the first time any file of the run asks for them.
 */
export function startCopiedSystem(options: SystemOptions): Promise<System> {
  return systemTemplate(options).start();
}

/**
 * `startCopiedSystem` for a case that needs made-up feed rows and the files they link but is not about how the pull
 * reads them: it copies the template of the fixture's pull, adds the rows (`addRows`) and the files
 * (`addStrayDocuments`), and pulls, which fetches and embeds only what it adds.
 */
export async function startCopiedSystemWith(
  options: SystemOptions,
  added: { rows?: Record<string, readonly Record<string, unknown>[]>; documents?: Record<string, string> },
): Promise<System> {
  const system = await startCopiedSystem(options);
  for (const [entitySet, rows] of Object.entries(added.rows ?? {})) system.olis.addRows(entitySet, rows);
  if (added.documents !== undefined) system.olis.addStrayDocuments(added.documents);
  await system.pullAgain();
  return system;
}

/** Starts the fake OLIS, runs the ingest worker's full pull and starts the server's handler. */
export async function startSystem(options: SystemOptions, copyOf?: string): Promise<System> {
  assertNotPacific();
  const clock = createSimulatedClock(options.clockAt);
  let requestTakesMs = 0;
  const olis = await startFakeOlis({
    clock,
    documents: options.documents ?? false,
    ...options.olis,
    onRequest: () => {
      clock.advance(requestTakesMs);
    },
  });
  const database = createTempDatabase();
  if (copyOf !== undefined) cpSync(copyOf, dirname(database.path), { recursive: true });
  const embedder = options.embedder ?? (await createFakeEmbedder());
  const shutdown = new AbortController();
  // Inside the database's directory, so the copy of a template holds the files its pull read.
  const transcriptFolder = join(dirname(database.path), "transcripts");
  if (options.transcripts !== undefined) {
    mkdirSync(transcriptFolder, { recursive: true });
    for (const [name, text] of Object.entries(options.transcripts)) writeFileSync(join(transcriptFolder, name), text);
  }
  const env = {
    SESSION_KEY: options.sessionKey ?? "2025R1",
    OLIS_BASE_URL: options.olisBaseUrl === undefined ? olis.baseUrl : options.olisBaseUrl(olis.baseUrl),
    DATABASE_PATH: database.path,
    OLIS_DOCUMENT_ORIGIN: olis.origin,
    SNAPSHOT_PATH: options.snapshot ?? snapshotFixturePath,
    // The entry scripts load the model from here. The harness is given its embedder, so nothing reads it.
    MODEL_PATH: modelPath(),
    ...(options.transcripts === undefined ? {} : { TRANSCRIPTS_PATH: transcriptFolder }),
    ...(options.ingest?.increments === undefined ? {} : { INGEST_INCREMENTS: options.ingest.increments }),
    ...(options.ingest?.fullPull === undefined ? {} : { INGEST_FULL_PULL: options.ingest.fullPull }),
    ...(options.ingest?.hashSampleSize === undefined ? {} : { INGEST_HASH_SAMPLE_SIZE: options.ingest.hashSampleSize }),
    ...(options.documentTimeoutMs === undefined ? {} : { OLIS_DOCUMENT_STALL_MS: String(options.documentTimeoutMs) }),
    ...(options.documentCapMs === undefined ? {} : { OLIS_DOCUMENT_CAP_MS: String(options.documentCapMs) }),
    ...(options.statutesAffectedTableUrl === undefined
      ? {}
      : { STATUTES_AFFECTED_TABLE_URL: options.statutesAffectedTableUrl(olis.origin) }),
  };
  const workerDeps = (workerEmbedder: Embedder): IngestDeps => ({
    fetch,
    clock,
    // Wall time, so it is generous: a full pull of the fixture can take longer than 30 s on a loaded machine.
    signal: AbortSignal.timeout(120_000),
    // By default the worker does not wait between attempts to fetch a document: a test reads how many there were.
    pause:
      options.pauseLikeNode === true
        ? (milliseconds, signal) => nodePause(milliseconds, undefined, { signal })
        : () => Promise.resolve(),
    legislatorAliases: readLegislatorAliases(options.legislatorAliasesPath ?? committedAliasFilePath),
    embedder: workerEmbedder,
  });
  const pull = (
    pullOptions: { embedder?: Embedder; withoutTranscriptFolder?: boolean } = {},
  ): Promise<FullPullResult> => {
    // A worker whose deployment no longer names a transcript folder: TRANSCRIPTS_PATH is unset for this pull.
    const withoutFolder: Record<string, string | undefined> = { ...env, TRANSCRIPTS_PATH: undefined };
    return runFullPull(
      loadIngestConfig(pullOptions.withoutTranscriptFolder === true ? withoutFolder : env),
      workerDeps(pullOptions.embedder ?? embedder),
    );
  };
  const pullSession = (sessionKey: string): Promise<FullPullResult> =>
    runFullPull(loadIngestConfig({ ...env, SESSION_KEY: sessionKey }), workerDeps(embedder));
  const schedule = async (until: string, scheduleOptions: { stop?: AbortSignal } = {}): Promise<void> => {
    const stop = new AbortController();
    const end = new Date(until).getTime();
    const failures: unknown[] = [];
    await runIngestLoop(loadIngestConfig(env), {
      ...workerDeps(embedder),
      signal: scheduleOptions.stop === undefined ? stop.signal : AbortSignal.any([stop.signal, scheduleOptions.stop]),
      random: options.random ?? (() => 0),
      sleep: (milliseconds) => {
        clock.advance(milliseconds);
        if (clock.now().getTime() >= end) stop.abort();
        return Promise.resolve();
      },
      onRunFailed: (_run, error) => {
        failures.push(error);
      },
    });
    if (failures.length > 0) throw new Error("A run of the worker's loop failed", { cause: failures[0] });
  };
  const increment = (): Promise<IncrementResult> => runIncrement(loadIngestConfig(env), workerDeps(embedder));
  try {
    if (copyOf === undefined) await pull();
    const serverConfig = loadServerConfig({ ...env, ...options.serverEnv });
    const handler = createSessionGatewayHandler(serverConfig, {
      clock,
      fetch: options.serverFetch ?? fetch,
      signal: shutdown.signal,
      onLiveLookupFailed: () => {},
      embedder,
    });
    return {
      clock,
      olis,
      database,
      serverConfig,
      transcriptFolder,
      handler,
      buildReport: () => readReport(database.path, "build-report.json"),
      hashSampleReport: () => readReport(database.path, "hash-sample-report.json"),
      pullAgain: pull,
      pullAnotherSession: pullSession,
      incrementAgain: increment,
      runSchedule: schedule,
      everyRequestTakes: (milliseconds) => {
        requestTakesMs = milliseconds;
      },
      stop: async () => {
        shutdown.abort();
        await handler.close();
        await olis.close();
        database.remove();
      },
    };
  } catch (error) {
    await olis.close();
    database.remove();
    throw error;
  }
}
