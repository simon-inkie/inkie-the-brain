import { isEmbedDryRun } from "../dry-run.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "fs/promises";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";
import { config } from "../config.js";
import { log } from "../log.js";

// ---------------------------------------------------------------------------
// Shared embedding gate — used by text.ts AND assets.ts.
//
// Centralises EMBED_DRY_RUN, MAX_EMBEDS_PER_TICK, tickCounter, and telemetry
// so every embedding path (text, image, PDF, audio) is governed by the same
// controls. A bypass in any individual embedder file is structurally prevented.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Dry-run mode
// Read once on first call, cached for the process lifetime.
// Set EMBED_DRY_RUN=true in env to observe indexer behaviour without spending
// real Gemini tokens. Zero-vectors are returned; Qdrant mutations are skipped
// at the caller (messages.ts).
// ---------------------------------------------------------------------------

let DRY_RUN: boolean | null = null;

export function isDryRun(): boolean {
  if (DRY_RUN === null) {
    DRY_RUN = isEmbedDryRun(process.env.EMBED_DRY_RUN);
    if (DRY_RUN) {
      console.error(
        "[embedder] ⚠️  EMBED_DRY_RUN=true — no embedding calls will be made; zero-vectors returned; Qdrant mutations skipped at indexer layer"
      );
    }
  }
  return DRY_RUN;
}

/** Return a zero-vector of the configured embedding dimension. */
export function dryRunVector(): number[] {
  return new Array(config.embeddingDimensions).fill(0);
}

// ---------------------------------------------------------------------------
// Hard kill-switch — MAX_EMBEDS_PER_TICK (default 5000).
// Counter resets each indexer tick via resetTickCounter().
// Throws EmbedQuotaExceededError if exceeded — indexer halts loud rather
// than bleeding cost silently.
// Shared across text + asset paths so the budget is system-wide.
// ---------------------------------------------------------------------------

export const MAX_EMBEDS_PER_TICK = parseInt(
  process.env.MAX_EMBEDS_PER_TICK ?? "5000",
  10
);

export class EmbedQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedQuotaExceededError";
  }
}

const defaultTick = { count: 0 };
const openClawTick = new AsyncLocalStorage<{ count: number }>();

function currentTick() {
  return openClawTick.getStore() ?? defaultTick;
}

/** Give each message its own tick while tracking shared hosted spend. */
export function withOpenClawEmbeddingTick<T>(run: () => T): T {
  return openClawTick.run({ count: 0 }, run);
}

export function resetTickCounter(): void {
  currentTick().count = 0;
}

/**
 * Read-only view of how much of this tick's embed budget is left.
 *
 * This does NOT relax the kill-switch — chargeTick still throws exactly when it
 * throws today. It exists so a caller can SIZE a unit of work to fit the tick
 * instead of discovering the ceiling by being thrown out of it (which discards
 * the whole unit's progress). Pure read, no mutation, no side effects.
 *
 * Floors at 0: chargeTick increments the counter BEFORE throwing, so after a
 * halt the counter can sit above the cap and the raw subtraction goes negative.
 */
export function remainingTickBudget(): number {
  return Math.max(0, MAX_EMBEDS_PER_TICK - currentTick().count);
}

// ---------------------------------------------------------------------------
// Per-tick telemetry accumulator.
// Flushed to ~/.the-brain/logs/embed-telemetry.jsonl at end of each tick
// via flushTelemetry() (called by the indexer after saveState()).
// ---------------------------------------------------------------------------

interface TelemetryRecord {
  ts: string;
  agentName: string;
  callsThisTick: number;
  textsThisTick: number;
  charsThisTick: number;
  dryRun: boolean;
  estimatedCostUsd: number;
}

let telemetryAccumulator: {
  callsThisTick: number;
  textsThisTick: number;
  charsThisTick: number;
  estimatedCostUsd: number;
} = { callsThisTick: 0, textsThisTick: 0, charsThisTick: 0, estimatedCostUsd: 0 };

function resetTelemetryAccumulator(): void {
  telemetryAccumulator = { callsThisTick: 0, textsThisTick: 0, charsThisTick: 0, estimatedCostUsd: 0 };
}

const TELEMETRY_LOG = join(homedir(), ".the-brain", "logs", "embed-telemetry.jsonl");

export async function flushTelemetry(): Promise<void> {
  if (telemetryAccumulator.callsThisTick === 0) return;

  const record: TelemetryRecord = {
    ts: new Date().toISOString(),
    agentName: process.env.AGENT_NAME ?? "unknown",
    ...telemetryAccumulator,
    dryRun: isDryRun(),
  };

  try {
    await mkdir(dirname(TELEMETRY_LOG), { recursive: true });
    await appendFile(TELEMETRY_LOG, JSON.stringify(record) + "\n", "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[embedder] telemetry flush failed: ${msg}`);
  }

  resetTelemetryAccumulator();
}

// ---------------------------------------------------------------------------
// chargeTick — increment the shared tick counter + accumulate telemetry.
// Called at the top of every embed function before doing any real work.
// count    = number of embedding units (texts, images, etc.)
// chars    = total character/byte size (0 for binary assets is fine)
// estCostUsd = caller's estimate of the cost of this call
// ---------------------------------------------------------------------------

export function admitEmbeddingUnits(count: number): void {
  const tick = currentTick();
  tick.count += count;
  checkEmbeddingUnits(tick.count);
}

function checkEmbeddingUnits(nextCount: number): void {
  if (nextCount > MAX_EMBEDS_PER_TICK) {
    throw new EmbedQuotaExceededError(
      `Embed quota exceeded: ${nextCount} > ${MAX_EMBEDS_PER_TICK} per tick. ` +
        `Indexer halted to prevent cost regression. ` +
        `Investigate before resetting MAX_EMBEDS_PER_TICK.`
    );
  }
}

function recordTelemetry(count: number, chars: number, estCostUsd: number): void {
  telemetryAccumulator.callsThisTick += 1;
  telemetryAccumulator.textsThisTick += count;
  telemetryAccumulator.charsThisTick += chars;
  telemetryAccumulator.estimatedCostUsd += estCostUsd;
}

export function chargeTick(count: number, chars: number, estCostUsd: number): void {
  admitEmbeddingUnits(count);
  chargeSpendLedger({ tokens: Math.round(chars / 4), costUsd: estCostUsd, calls: 1 });
  recordTelemetry(count, chars, estCostUsd);
}

interface TextAttemptEstimate {
  chars: number;
  costUsd: number;
}

/** Reserve all hosted first attempts in one durable transaction and return its UTC day. */
export function reserveHostedTextBatch(estimates: readonly TextAttemptEstimate[]): string {
  const tick = currentTick();
  const nextCount = tick.count + estimates.length;
  checkEmbeddingUnits(nextCount);

  const charge = { tokens: 0, costUsd: 0, calls: estimates.length };
  for (const estimate of estimates) {
    charge.tokens += Math.round(estimate.chars / 4);
    charge.costUsd += estimate.costUsd;
  }
  const day = chargeSpendLedger(charge, !!openClawTick.getStore());
  tick.count = nextCount;
  return day;
}

/** First attempts require a current reservation. Retries need their own admission. */
export function chargeTextAttempt(
  { chars, costUsd }: TextAttemptEstimate,
  reservationDay: string | undefined,
  isRetry: boolean,
): void {
  if (reservationDay !== undefined) {
    if (isRetry) {
      chargeSpendLedger({ tokens: Math.round(chars / 4), costUsd, calls: 1 }, !!openClawTick.getStore());
    } else if (reservationDay !== utcDay()) {
      throw new EmbedBudgetExceededError(`Hosted embedding first-attempt reservation for ${reservationDay} expired`);
    }
  }
  recordTelemetry(1, chars, costUsd);
}

// ---------------------------------------------------------------------------
// estimateCostUsd — text cost estimate helper (Gemini text embedding pricing).
//
// The rate is derived from a real invoice, not from the list price. An earlier
// hardcoded $0.000025/1K was 7.6x too low, and a budget alert built on a rate
// that low fires 7.6x too late — which is exactly how an embedding cost spike
// goes unnoticed until the bill arrives.
//
// Derivation: a month of real EmbedContent usage over ~24.3M tokens worked out
// at roughly $0.00019/1K. An invoice-derived rate captures real batching and
// overhead, which is what a budget alert has to be calibrated against.
//
// Override per-environment with GEMINI_EMBED_USD_PER_1K_TOKENS if Google
// changes pricing — no code change needed.
//
// chars/4 ≈ tokens for English.
// ---------------------------------------------------------------------------

export const GEMINI_EMBED_USD_PER_1K_TOKENS = parseFloat(
  process.env.GEMINI_EMBED_USD_PER_1K_TOKENS ?? "0.00019"
);

export function estimateCostUsd(chars: number): number {
  return (chars / 4 / 1000) * GEMINI_EMBED_USD_PER_1K_TOKENS;
}

// ---------------------------------------------------------------------------
// Daily cumulative spend circuit breaker.
//
// Layered on top of (not replacing) the per-tick kill-switch. The per-tick
// kill-switch catches one explosive tick; this catches slow bleed over days.
//
// Ledger file: EMBED_SPEND_LEDGER_PATH (default ~/.the-brain/logs/embed-spend-ledger.json)
//   Shape: { "YYYY-MM-DD": { tokens: number, costUsd: number, calls: number } }
//   UTC day buckets. Paid charges are recorded before dispatch.
//
// Soft threshold: EMBED_DAILY_BUDGET_USD (default "5")
//   Crossing logs a warn once per process per day. Does NOT halt.
//
// Hard cap: EMBED_DAILY_HARD_CAP_USD (default "20")
//   Crossing throws EmbedBudgetExceededError. Halts mid-tick loud.
//
// Dry-run estimates check thresholds in memory without recording actual spend.
// ---------------------------------------------------------------------------

/** Override the ledger path in tests to avoid writing the real file. */
const DEFAULT_LEDGER_PATH = join(homedir(), ".the-brain", "logs", "embed-spend-ledger.json");

export const EMBED_SPEND_LEDGER_PATH: string =
  process.env.EMBED_SPEND_LEDGER_PATH ?? DEFAULT_LEDGER_PATH;

/** Soft daily budget in USD — logs warn on crossing, does NOT halt. Default $5. */
export const EMBED_DAILY_BUDGET_USD = parseFloat(
  process.env.EMBED_DAILY_BUDGET_USD ?? "5"
);

/** Hard daily cap in USD — throws EmbedBudgetExceededError on crossing. Default $20. */
export const EMBED_DAILY_HARD_CAP_USD = parseFloat(
  process.env.EMBED_DAILY_HARD_CAP_USD ?? "20"
);

export class EmbedBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedBudgetExceededError";
  }
}

interface SpendCharge {
  tokens: number;
  costUsd: number;
  calls: number;
}

interface DayBucket extends SpendCharge {
  openClawHostedCalls?: number;
}

type SpendLedger = Record<string, DayBucket>;

let simulatedLedger: SpendLedger | null = null;

/** Tracks whether the soft-budget warn has already fired today (per process). */
let softBudgetWarnFiredForDay: string | null = null;

function readLedger(path: string): SpendLedger {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // Preserve compatibility with older malformed ledger files.
    return {};
  }
}

function chargeDay(ledger: SpendLedger, today: string, charge: SpendCharge, openClaw: boolean): DayBucket {
  const before = Object.hasOwn(ledger, today) ? ledger[today] : { tokens: 0, costUsd: 0, calls: 0 };
  if (!before || !Number.isFinite(before.costUsd) || before.costUsd < 0 ||
      !Number.isSafeInteger(before.tokens) || before.tokens < 0 ||
      !Number.isSafeInteger(before.calls) || before.calls < 0) {
    throw new Error('Embed spend ledger has an invalid current UTC day bucket');
  }
  if (!Number.isFinite(charge.costUsd) || charge.costUsd < 0 ||
      !Number.isFinite(EMBED_DAILY_HARD_CAP_USD) || EMBED_DAILY_HARD_CAP_USD <= 0) {
    throw new Error('Embed spend requires a valid estimate and positive finite daily hard cap');
  }
  const bucket: DayBucket = {
    ...before,
    tokens: before.tokens + charge.tokens,
    costUsd: before.costUsd + charge.costUsd,
    calls: before.calls + charge.calls,
  };
  if (!Number.isSafeInteger(bucket.tokens) || !Number.isSafeInteger(bucket.calls))
    throw new Error('Embed spend ledger counters overflowed');
  if (openClaw) {
    const limit = Number(process.env.OPENCLAW_MAX_EMBEDS_PER_DAY ?? MAX_EMBEDS_PER_TICK);
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error('OPENCLAW_MAX_EMBEDS_PER_DAY must be a positive integer');
    const count = Object.hasOwn(before, 'openClawHostedCalls') ? before.openClawHostedCalls! : 0;
    if (!Number.isSafeInteger(count) || count < 0 || count > before.calls)
      throw new Error('Embed spend ledger has an invalid OpenClaw daily counter');
    if (charge.calls > limit - count)
      throw new EmbedQuotaExceededError(`OpenClaw hosted embedding daily request limit reached (${limit})`);
    bucket.openClawHostedCalls = count + charge.calls;
  }

  if (bucket.costUsd >= EMBED_DAILY_HARD_CAP_USD) {
    throw new EmbedBudgetExceededError(
      `Daily embed hard cap exceeded: ${today} cumulative $${bucket.costUsd.toFixed(4)} >= $${EMBED_DAILY_HARD_CAP_USD} cap. ` +
        `Indexer halted to prevent cost regression. ` +
        `Investigate before resetting EMBED_DAILY_HARD_CAP_USD.`
    );
  }

  ledger[today] = bucket;
  return bucket;
}

const ledgerWait = new Int32Array(new SharedArrayBuffer(4));

function acquireLedgerLock(lock: string): void {
  // Legacy charge admission is synchronous. Give a sibling process time to
  // finish its short transaction; never override an existing claim.
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      Atomics.wait(ledgerWait, 0, 0, 20);
    }
  }
  throw new Error('Embed spend ledger is locked. Retry after the writer exits, or reconcile a stale lock.');
}

function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function persistCharge(path: string, charge: SpendCharge, openClaw: boolean): { today: string; bucket: DayBucket } {
  const lock = path + '.lock';
  const temporary = path + '.' + randomUUID() + '.tmp';
  mkdirSync(dirname(path), { recursive: true });
  acquireLedgerLock(lock);
  try {
    const ledger = readLedger(path);
    const now = new Date();
    const today = utcDay(now);
    const bucket = chargeDay(ledger, today, charge, openClaw);
    now.setUTCDate(now.getUTCDate() - 30);
    const cutoff = utcDay(now);
    const pruned = Object.fromEntries(Object.entries(ledger).filter(([day]) => day >= cutoff));
    writeFileSync(temporary, JSON.stringify(pruned, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
    const parent = openSync(dirname(path), 'r');
    try { fsyncSync(parent); }
    finally { closeSync(parent); }
    return { today, bucket };
  } finally {
    try { rmSync(temporary, { force: true }); }
    finally { rmdirSync(lock); }
  }
}

/** Admit a charge before handing work to the provider and return its UTC day. */
function chargeSpendLedger(charge: SpendCharge, openClaw = false): string {
  const path = process.env.EMBED_SPEND_LEDGER_PATH ?? DEFAULT_LEDGER_PATH;
  let today: string;
  let bucket: DayBucket;
  if (isDryRun()) {
    today = utcDay();
    bucket = chargeDay(simulatedLedger ??= readLedger(path), today, charge, false);
  } else {
    ({ today, bucket } = persistCharge(path, charge, openClaw));
  }

  // Soft threshold check — warn once per process per day.
  if (
    bucket.costUsd >= EMBED_DAILY_BUDGET_USD &&
    softBudgetWarnFiredForDay !== today
  ) {
    softBudgetWarnFiredForDay = today;
    log("warn", "embedder/gate", "daily-soft-budget-crossed", {
      data: {
        day: today,
        costUsd: bucket.costUsd,
        budgetUsd: EMBED_DAILY_BUDGET_USD,
      },
    });
  }
  return today;
}

/**
 * Reset in-memory simulation state and once-per-day warn flag for tests.
 */
export function resetSpendLedgerForTesting(): void {
  simulatedLedger = null;
  softBudgetWarnFiredForDay = null;
}
