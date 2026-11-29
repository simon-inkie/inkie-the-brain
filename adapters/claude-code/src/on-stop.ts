/**
 * the-brain — Claude Code Stop hook handler.
 *
 * Session-end-flush strategy: fires AT MOST ONCE per session.
 *
 * On each Stop call, we check whether this session has ever been observed.
 * If not, and there is unobserved content, we fire a single force observation
 * (label: "session-flush"). On all subsequent Stop calls for the same session,
 * we no-op — the flush condition is already satisfied.
 *
 * This eliminates the per-turn Haiku burst that occurred on agent restart when
 * many Stop calls fired back-to-back for accumulated turns. Compact + mid-session
 * observation is handled entirely by on-pre-compact.ts (force=true, always).
 *
 * Fail-open: any error → no observation + exit 0. Never blocks the agent.
 */

import { lstatSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { stripDryRunComment } from "../../../core/dry-run.mjs";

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
  if (process.env.WORKSPACE_ROOT?.trim()) break;
  if (!envPath) continue;
  try {
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const match = line.match(/^([^#]\w*)=(.+)$/);
      if (match && match[1] !== "WORKSPACE_ROOT" && !process.env[match[1]]) {
        process.env[match[1]] = match[1] === "EMBED_DRY_RUN"
          ? stripDryRunComment(match[2]).trim()
          : match[2].trim();
      }
    }
  } catch {
    /* .env not found */
  }
}

import {
  runObservation,
  sessionKeyFor,
  type HookInput,
  type TriggerResult,
} from "./observe-trigger.js";
import {
  loadPointer,
  pointerPath,
  readTranscriptFromOffset,
} from "../../../core/observer/index.js";
import { resolveMemoryDir } from "./memory-root.js";

// Re-exports for tests + back-compat.
export { sessionKeyFor };
export type StopResult = TriggerResult;

export async function run(rawInput: string): Promise<TriggerResult> {
  if (process.env.BRAIN_ONE_SHOT_SESSION === "1") {
    return { fired: false, reason: "Brain model session" };
  }
  let input: HookInput;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return { fired: false, reason: "malformed stdin" };
  }

  // Resolve pointer for this session to check whether we've already observed.
  const projectDir = input.cwd ?? process.cwd();
  const memoryDir = resolveMemoryDir(projectDir);
  const pointersDir = join(memoryDir, "observer-pointers");

  // Guard: need session_id + transcript_path to do anything useful.
  if (!input.session_id) {
    return { fired: false, reason: "no session_id in hook payload" };
  }
  if (!input.transcript_path) {
    return { fired: false, reason: "no transcript_path in hook payload" };
  }

  const sessionKey = sessionKeyFor(projectDir, input.session_id);
  const pointer = loadPointer(pointersDir, sessionKey);

  // A fresh session starts at byte zero. A present but unreadable pointer
  // cannot establish that the transcript has never been observed.
  if (!pointer) {
    try {
      if (lstatSync(pointerPath(pointersDir, sessionKey), { throwIfNoEntry: false })) {
        return { fired: false, reason: "unreadable session pointer" };
      }
    } catch {
      return { fired: false, reason: "unreadable session pointer" };
    }
  }

  // Already observed this session → no-op. PreCompact handles mid-session.
  if (pointer && pointer.lastObservedTimestamp !== null) {
    return { fired: false, reason: "already observed this session" };
  }

  // Check whether there is any unobserved content.
  const { messages } = readTranscriptFromOffset(
    input.transcript_path,
    pointer ? pointer.lastObservedOffset : 0,
  );

  if (messages.length === 0) {
    return { fired: false, reason: "no unobserved content" };
  }

  // Flush condition met: first observation for this session, content exists.
  return runObservation(input, { force: true, label: "session-flush" });
}

interface StopHookOutput {
  suppressOutput: true;
}

function emit(): never {
  const output: StopHookOutput = { suppressOutput: true };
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

async function main(): Promise<void> {
  if (process.env.BRAIN_ONE_SHOT_SESSION === "1") emit();
  let raw: string;
  try {
    raw = await readStdin();
  } catch {
    emit();
  }
  try {
    const result = await run(raw);
    if (process.env.BRAIN_DEBUG === "1") {
      console.error(
        `[the-brain/on-stop] fired=${result.fired} reason=${result.reason}`,
      );
    }
  } catch (err) {
    if (process.env.BRAIN_DEBUG === "1") {
      console.error(`[the-brain/on-stop] error: ${(err as Error).message}`);
    }
  }
  emit();
}

const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("on-stop.js") ||
  process.argv[1]?.endsWith("on-stop.ts");

if (isMain) {
  void main();
}
