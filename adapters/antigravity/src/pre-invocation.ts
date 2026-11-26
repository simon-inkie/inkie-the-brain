/**
 * the-brain — agy (Antigravity CLI) PreInvocation hook handler.
 *
 * Renders the live three-zone memory block via `build-context.sh --emit`
 * (pure read, no MEMORY.md splice, no live-state writes) and injects it as a
 * transient `ephemeralMessage` for the upcoming model call. This is the
 * agy equivalent of the Claude Code UserPromptSubmit hook; the NOW line
 * and <the-brain> wrapper are REUSED from the CC handler so the two
 * injection envelopes cannot drift apart.
 *
 * PreInvocation fires per MODEL CALL (many times a turn in tool loops),
 * and build-context is a heavy render, so results are cached per turn:
 * key = conversationId + count of USER_INPUT steps in the transcript.
 * Same turn, same render; new user request, fresh render.
 *
 * Fail-open: any error emits {"injectSteps":[]} and exits 0. We never
 * block the agent's model call over a memory-read failure.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";

// Best-effort env load. Hook subprocesses don't inherit the user's full
// shell env; mirrors the CC adapter preamble.
//
// Candidates in precedence order: BRAIN_ENV_FILE, then ~/.the-brain/.env (the
// documented location), then ~/io-data/.env (legacy, kept so an install that
// predates the ~/.the-brain/ layout keeps working). Mirrors core/env.ts,
// inlined here because it has to run before the imports below.
for (const envPath of [
  process.env.BRAIN_ENV_FILE,
  resolve(homedir(), ".the-brain", ".env"),
  resolve(homedir(), "io-data", ".env"),
]) {
  if (process.env.WORKSPACE_ROOT?.trim()) break;
  if (!envPath) continue;
  try {
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const match = line.match(/^([^#]\w*)=(.+)$/);
      if (match && match[1] !== "WORKSPACE_ROOT" && !process.env[match[1]]) {
        process.env[match[1]] = match[2].trim();
      }
    }
  } catch {
    /* .env not found — env vars must already be set */
  }
}

import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, mkdirSync,
  mkdtempSync, openSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveMemoryDir } from "../../claude-code/src/memory-root.js";
import { wrapForInjection } from "../../claude-code/src/user-prompt-submit.js";
import { sanitiseSessionKey } from "../../../core/observer/transcript.js";
import { log, makeTraceId } from "../../../core/log.js";
import { countUserTurns } from "./agy-transcript.js";
import type { AgyHookInput, AgyInjectEnvelope } from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_INJECTED_CHARS_DEFAULT = 40000;
const ANCHOR_START = "<!-- IO_LIVE_START -->";
const ANCHOR_END = "<!-- IO_LIVE_END -->";

const EMPTY_ENVELOPE: AgyInjectEnvelope = { injectSteps: [] };

interface CacheEntry {
  turnKey: number;
  envelope: AgyInjectEnvelope;
}

function emit(envelope: AgyInjectEnvelope): never {
  process.stdout.write(JSON.stringify(envelope) + "\n");
  process.exit(0);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function run(rawInput: string): Promise<AgyInjectEnvelope> {
  let input: AgyHookInput;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return EMPTY_ENVELOPE;
  }

  const workspaceDir = input.workspacePaths?.[0] ?? process.cwd();
  const memoryDir = resolveMemoryDir(workspaceDir);
  const traceId = makeTraceId(input.conversationId);

  // --- Per-turn cache (sharpening 2: build-context is heavy) ---
  const turnKey = input.transcriptPath
    ? countUserTurns(input.transcriptPath)
    : null;
  let cacheFile: string | null = null;
  if (input.conversationId && turnKey !== null) {
    cacheFile = join(
      memoryDir,
      "inject-cache",
      `${sanitiseSessionKey(input.conversationId)}.json`,
    );
    const cached = readCache(cacheFile);
    if (cached && cached.turnKey === turnKey) {
      log(
        "info",
        "agy-pre-invocation",
        "cache-hit",
        {
          memoryDir,
          sessionId: input.conversationId,
          data: { turnKey },
        },
        traceId,
      );
      return cached.envelope;
    }
  }

  const block = await renderLiveBlock(memoryDir);
  if (!block.trim()) {
    log(
      "warn",
      "agy-pre-invocation",
      "empty-block",
      { memoryDir, sessionId: input.conversationId },
      traceId,
    );
    return EMPTY_ENVELOPE;
  }

  const maxChars =
    parseMaxChars(process.env.BRAIN_MAX_INJECTED_CHARS) ??
    MAX_INJECTED_CHARS_DEFAULT;
  const bounded = truncateFromTop(stripAnchors(block), maxChars);

  const envelope: AgyInjectEnvelope = {
    injectSteps: [{ ephemeralMessage: wrapForInjection(bounded) }],
  };

  if (cacheFile && turnKey !== null) {
    writeCache(cacheFile, { turnKey, envelope });
  }

  log(
    "info",
    "agy-pre-invocation",
    "hook-fired",
    {
      memoryDir,
      sessionId: input.conversationId,
      data: { blockChars: bounded.length, maxChars, turnKey },
    },
    traceId,
  );

  return envelope;
}

async function renderLiveBlock(memoryDir: string): Promise<string> {
  const buildContext = join(resolveToolsDir(), "build-context.sh");
  if (!existsSync(buildContext)) {
    throw new Error(`build-context.sh not found at ${buildContext}`);
  }
  const { stdout } = await execFileAsync("bash", [buildContext, "--emit"], {
    env: {
      ...process.env,
      MEMORY_DIR: memoryDir,
      WORKSPACE_DIR: dirname(memoryDir),
    },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 20000,
  });
  return stdout;
}

function readCache(cacheFile: string): CacheEntry | null {
  try {
    if (!privateCacheDir(dirname(cacheFile))) return null;
    const fd = openSync(cacheFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
        return null;
      const parsed = JSON.parse(readFileSync(fd, "utf-8"));
      if (typeof parsed?.turnKey === "number" && Array.isArray(parsed?.envelope?.injectSteps))
        return parsed as CacheEntry;
    } finally { closeSync(fd); }
  } catch {
    /* missing or corrupt cache — render fresh */
  }
  return null;
}

function privateCacheDir(dir: string): boolean {
  const user = process.getuid?.();
  if (user === undefined) return false;
  const parent = statSync(dirname(dir));
  if (!parent.isDirectory() || parent.uid !== user || (parent.mode & 0o022) !== 0)
    return false;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (info.uid !== user || (info.mode & 0o022) !== 0) return false;
    // Tighten an existing cache created by the older, public-mode writer.
    if ((info.mode & 0o077) !== 0) fchmodSync(fd, 0o700);
    return true;
  } finally { closeSync(fd); }
}

function writeCache(cacheFile: string, entry: CacheEntry): void {
  try {
    const dir = dirname(cacheFile);
    if (!existsSync(dir)) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (!privateCacheDir(dir)) return;
    const staging = mkdtempSync(join(dir, ".publish-"));
    try {
      const tmp = join(staging, "entry");
      writeFileSync(tmp, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
      renameSync(tmp, cacheFile);
    } finally { rmSync(staging, { force: true, recursive: true }); }
  } catch {
    /* cache write failure is non-fatal — next call re-renders */
  }
}

function stripAnchors(block: string): string {
  return block
    .split("\n")
    .filter(
      (line) =>
        line.trim() !== ANCHOR_START && line.trim() !== ANCHOR_END,
    )
    .join("\n")
    .trim();
}

/** Mirrors core/context-engine/memory-reader.ts truncateFromTop (not exported there). */
function truncateFromTop(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.length - maxChars;
  const kept = text.slice(cut);
  return `[...truncated ${cut} chars from top]\n${kept}`;
}

function parseMaxChars(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function resolveToolsDir(): string {
  if (process.env.BRAIN_TOOLS_DIR) {
    return process.env.BRAIN_TOOLS_DIR;
  }
  if (process.env.AGY_PLUGIN_ROOT) {
    const candidate = join(process.env.AGY_PLUGIN_ROOT, "memory-tools");
    if (isDirectory(candidate)) return candidate;
  }
  // Dev fallback — adapters/antigravity/src/ -> ../../openclaw/hooks/memory-tools
  const here = fileURLToPath(import.meta.url);
  return join(dirname(here), "..", "..", "openclaw", "hooks", "memory-tools");
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  let raw: string;
  try {
    raw = await readStdin();
  } catch {
    emit(EMPTY_ENVELOPE);
  }
  try {
    emit(await run(raw));
  } catch {
    emit(EMPTY_ENVELOPE);
  }
}

// Only run when invoked as a script (not when imported by tests).
const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("pre-invocation.js") ||
  process.argv[1]?.endsWith("pre-invocation.ts");

if (isMain) {
  void main();
}
