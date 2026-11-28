/**
 * the-brain — Claude Code UserPromptSubmit hook handler.
 *
 * Injects the generated Brain live block as `additionalContext` on every prompt
 * so the model sees curated long-term memory, even right after a /compact.
 *
 * Fail-open: any error → emit empty additionalContext + exit 0. We never
 * block the user's prompt over a memory-read failure.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";

const workspaceSelected = Boolean(process.env.WORKSPACE_ROOT?.trim());

// Best-effort env load. Claude Code hooks run in a sandboxed env that doesn't
// inherit the user's shell vars.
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
  if (process.env.BRAIN_ONE_SHOT_SESSION === "1") break;
  if (workspaceSelected) break;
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

import { readInjectedMemoryBlock, workspaceInjectionBlock } from "../../../core/context-engine/memory-reader.js";
import { resolveMemoryDir, memoryFilePath } from "./memory-root.js";
import { loadWorkspace } from "../../../core/workspace.js";
import { readWorkspaceMemoryBytes } from "../../../core/workspace-read.js";
import { missing } from "../../../core/workspace-fs.js";
import { log, makeTraceId } from "../../../core/log.js";

interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
}

interface HookOutput {
  hookSpecificOutput: {
    hookEventName: "UserPromptSubmit";
    additionalContext: string;
  };
}

const MAX_INJECTED_CHARS_DEFAULT = 40000;

function emit(additionalContext: string): never {
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext,
    },
  };
  process.stdout.write(JSON.stringify(output) + "\n");
  process.exit(0);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function run(rawInput: string): Promise<string> {
  if (process.env.BRAIN_ONE_SHOT_SESSION === "1") return "";
  let input: HookInput;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return "";
  }

  // When obs-inject.sh delivers the observation block via the cached
  // SessionStart prefix, the per-turn hook emits ONLY the NOW timestamp
  // (no memory block). The flag governs both sides so the obs is never
  // doubled (cached + per-turn).
  if (process.env.BRAIN_OBS_VIA_SESSIONSTART === "1") {
    return `<the-brain>\n${nowLine()}\n</the-brain>`;
  }

  const projectDir = input.cwd ?? process.cwd();
  const memoryDir = resolveMemoryDir(projectDir);
  const memFile = memoryFilePath(memoryDir);

  const maxChars =
    parseMaxChars(process.env.BRAIN_MAX_INJECTED_CHARS) ??
    MAX_INJECTED_CHARS_DEFAULT;

  const traceId = makeTraceId(input.session_id);

  const workspace = loadWorkspace();
  let block: string;
  if (workspace) {
    const maxInputBytes = 2 * 1024 * 1024;
    try {
      const generated = readWorkspaceMemoryBytes(workspace, memoryDir, ".brain-live.md", maxInputBytes);
      block = workspaceInjectionBlock(generated.toString("utf8"), maxChars);
    } catch (error) {
      if (!missing(error)) throw error;
      try {
        const authored = readWorkspaceMemoryBytes(workspace, dirname(memoryDir), "MEMORY.md", maxInputBytes);
        block = workspaceInjectionBlock(authored.toString("utf8"), maxChars);
      } catch (fallbackError) {
        if (!missing(fallbackError)) throw fallbackError;
        block = "";
      }
    }
  } else {
    block = await readInjectedMemoryBlock({
      memoryBlockSource: "file",
      memoryRoot: memoryDir,
      memoryFile: memFile,
      maxInjectedChars: maxChars,
      debug: process.env.BRAIN_DEBUG === "1",
    }, { legacyAnchorsOnly: true });
  }

  if (!block.trim()) {
    log("warn", "user-prompt-submit", "empty-block", {
      cwd: projectDir,
      sessionId: input.session_id,
      memoryDir,
      data: { memFile },
    }, traceId);
    return "";
  }

  log("info", "user-prompt-submit", "hook-fired", {
    cwd: projectDir,
    sessionId: input.session_id,
    memoryDir,
    data: { blockChars: block.length, maxChars },
  }, traceId);

  return wrapForInjection(block);
}

function parseMaxChars(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function wrapForInjection(block: string): string {
  return `<the-brain>\n${nowLine()}\n${block}\n</the-brain>`;
}

export function nowLine(now: Date = new Date()): string {
  // Local time with day name + UTC, refreshed every prompt. Authoritative for
  // "now" — overrides any stale "Current time" line baked into MEMORY.md
  // by the previous Stop hook.
  const local = now.toLocaleString("en-GB", {
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const utc = now
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  return `> **NOW: ${local} (UTC ${utc})** — this is the current moment. Treat all timestamps below as historical unless they carry this same date.`;
}

async function main(): Promise<void> {
  if (process.env.BRAIN_ONE_SHOT_SESSION === "1") emit("");
  let raw: string;
  try {
    raw = await readStdin();
  } catch {
    emit("");
  }

  try {
    const ctx = await run(raw);
    emit(ctx);
  } catch {
    emit("");
  }
}

// Only run when invoked as a script (not when imported by tests).
// import.meta.url check works under both tsx and bundled Node execution.
const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("user-prompt-submit.js") ||
  process.argv[1]?.endsWith("user-prompt-submit.ts");

if (isMain) {
  void main();
}
