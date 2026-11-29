import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { run, sessionKeyFor } from "../../adapters/claude-code/src/on-stop.js";
import { run as runPromptSubmit } from "../../adapters/claude-code/src/user-prompt-submit.js";
import {
  loadPointer,
  pointerPath,
  savePointer,
} from "../../core/observer/index.js";

/**
 * Build a Claude Code-style transcript JSONL with N user+assistant pairs.
 */
function buildTranscript(turns: number, contentLen = 40): string {
  const lines: string[] = [];
  // Use a recent base — old hardcoded date would trigger the age-threshold
  // (oldest unobserved message age >= maxAgeMs) on tests that expect "below
  // thresholds". Keep timestamps within the same minute as 'now'.
  const base = Date.now() - turns * 60_000;
  for (let i = 0; i < turns; i++) {
    lines.push(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "u".repeat(contentLen) + ` ${i}` },
        timestamp: new Date(base + i * 60_000).toISOString(),
      }),
    );
    lines.push(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "a".repeat(contentLen) + ` ${i}` }],
        },
        timestamp: new Date(base + i * 60_000 + 1000).toISOString(),
      }),
    );
  }
  return lines.join("\n") + "\n";
}

describe("on-stop — run() (compact-only observation / session-flush)", () => {
  let testDir: string;
  let memoryDir: string;
  let pointersDir: string;
  let transcriptPath: string;
  let toolsDir: string;
  let observeLog: string;
  const prevEnv = { ...process.env };

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `tb-on-stop-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    memoryDir = join(testDir, "memory");
    pointersDir = join(memoryDir, "observer-pointers");
    mkdirSync(memoryDir, { recursive: true });
    transcriptPath = join(testDir, "transcript.jsonl");

    // Drain the hook input before recording the detached invocation.
    toolsDir = join(testDir, "tools");
    mkdirSync(toolsDir, { recursive: true });
    // OUTSIDE testDir on purpose: observe.sh is spawned detached and may write
    // after afterEach has started deleting testDir (ENOTEMPTY race).
    observeLog = `${testDir}-observe.log`;
    writeFileSync(
      join(toolsDir, "observe.sh"),
      `#!/bin/bash\ncat >/dev/null\necho "fired MEMORY_DIR=$MEMORY_DIR file=$2" >> "${observeLog}"\n`,
    );
    // Must be executable for spawn
    require("fs").chmodSync(join(toolsDir, "observe.sh"), 0o755);

    process.env.BRAIN_TOOLS_DIR = toolsDir;
    // Prevent resolver from finding a real ~/.the-brain/memory.
    // Clear AGENT_NAME so tier-0 persona override doesn't route to the live silo.
    process.env.BRAIN_MEMORY_DIR = memoryDir;
    delete process.env.BRAIN_DEBUG;
    delete process.env.AGENT_NAME;
    delete process.env.USER_NAME;
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(observeLog, { force: true });
    process.env = { ...prevEnv };
  });

  function makeInput(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      session_id: "test-session",
      transcript_path: transcriptPath,
      cwd: testDir,
      hook_event_name: "Stop",
      ...overrides,
    });
  }

  async function waitForObserveLog(timeoutMs = 2000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(observeLog)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  // ── Basic guard cases ────────────────────────────────────────────────────

  it("returns reason when transcript_path missing", async () => {
    const result = await run(
      JSON.stringify({ session_id: "s", cwd: testDir }),
    );
    expect(result.fired).toBe(false);
    expect(result.reason).toMatch(/transcript_path/);
  });

  it("returns reason when session_id missing", async () => {
    const result = await run(
      JSON.stringify({ transcript_path: transcriptPath, cwd: testDir }),
    );
    expect(result.fired).toBe(false);
    expect(result.reason).toMatch(/session_id/);
  });

  it("returns malformed when stdin is not JSON", async () => {
    const result = await run("not json{{{}");
    expect(result.fired).toBe(false);
    expect(result.reason).toMatch(/malformed/);
  });

  // ── Flush conditions ─────────────────────────────────────────────────────

  it("does not create a pointer for a fresh session without substantive content", async () => {
    writeFileSync(transcriptPath, `${JSON.stringify({ type: "tool_use" })}\n`);
    const result = await run(makeInput());
    expect(result.fired).toBe(false);
    expect(result.reason).toMatch(/no unobserved content/);
    expect(existsSync(pointersDir)).toBe(false);
  });

  it("does not replay a session with a present but unreadable pointer", async () => {
    writeFileSync(transcriptPath, buildTranscript(1));
    mkdirSync(pointersDir);
    const pointer = pointerPath(pointersDir, sessionKeyFor(testDir, "test-session"));
    writeFileSync(pointer, "invalid JSON");

    expect(await run(makeInput())).toEqual({ fired: false, reason: "unreadable session pointer" });
    expect(readFileSync(pointer, "utf-8")).toBe("invalid JSON");
  });

  it("observes the first completed turn with no seeded pointer and does not replay it", async () => {
    const stagedSource = join(testDir, "isolated-source");
    const actualTools = join(stagedSource, "adapters", "openclaw", "hooks", "memory-tools");
    cpSync(new URL("../../adapters/openclaw/hooks/memory-tools/", import.meta.url), actualTools, { recursive: true });
    mkdirSync(join(stagedSource, "core"));
    copyFileSync(new URL("../../core/dry-run.mjs", import.meta.url), join(stagedSource, "core", "dry-run.mjs"));
    copyFileSync(new URL("../../templates/OBSERVATION-PROMPT.md", import.meta.url), join(memoryDir, "OBSERVATION-PROMPT.md"));
    copyFileSync(new URL("../../templates/live-state.json", import.meta.url), join(memoryDir, "live-state.json"));
    // The child runs detached. Its completion receipt lets teardown wait for
    // the real script's final writes, even after the projection appears.
    copyFileSync(join(actualTools, "observe.sh"), join(actualTools, "observe-real.sh"));
    writeFileSync(join(actualTools, "observe.sh"), [
      "#!/bin/bash",
      "status=0",
      'bash "${0%/*}/observe-real.sh" "$@" || status=$?',
      'printf "%s\\n" "$status" > "$FIXTURE_OBSERVER_COMPLETE"',
      'exit "$status"',
    ].join("\n"));
    const model = join(testDir, "fixture-model");
    writeFileSync(model, [
      "#!/bin/bash",
      'cat >> "$FIXTURE_MODEL_TRANSCRIPT"',
      "printf '<observations>first-turn fixture observation</observations>\\n'",
    ].join("\n"), { mode: 0o700 });
    process.env.BRAIN_TOOLS_DIR = actualTools;
    process.env.BRAIN_MODEL_CLI = model;
    process.env.FIXTURE_MODEL_TRANSCRIPT = join(testDir, "model-transcript");
    const observerComplete = join(testDir, "observer-complete");
    process.env.FIXTURE_OBSERVER_COMPLETE = observerComplete;
    process.env.BRAIN_ROOT = stagedSource; // No CLI in this fixture, so indexing cannot run.
    process.env.BRAIN_ENV_FILE = join(testDir, "no-env");
    process.env.EMBED_DRY_RUN = "false";
    process.env.HOME = testDir;

    await runPromptSubmit(makeInput({ hook_event_name: "UserPromptSubmit" }));
    expect(existsSync(pointersDir)).toBe(false);
    const firstTurn = buildTranscript(1);
    writeFileSync(transcriptPath, firstTurn);
    expect(await run(makeInput())).toEqual({ fired: true, reason: "force-fire: 2 msgs, 2 observed" });
    await vi.waitFor(() => expect(readFileSync(observerComplete, "utf-8")).toBe("0\n"), { timeout: 4000 });
    expect(existsSync(join(memoryDir, ".brain-live.md"))).toBe(true);

    const observations = join(memoryDir, "observations");
    const [observation] = readdirSync(observations);
    expect(readFileSync(join(observations, observation), "utf-8")).toContain("first-turn fixture observation");
    const modelInput = readFileSync(process.env.FIXTURE_MODEL_TRANSCRIPT, "utf-8");
    expect(modelInput).toContain(`User: ${"u".repeat(40)} 0`);
    expect(modelInput).toContain(`Assistant: ${"a".repeat(40)} 0`);
    const pointer = loadPointer(pointersDir, sessionKeyFor(testDir, "test-session"));
    expect(pointer?.lastObservedTimestamp).toEqual(expect.any(String));
    expect(pointer?.lastObservedOffset).toBe(Buffer.byteLength(firstTurn));
    expect(await run(makeInput())).toEqual({ fired: false, reason: "already observed this session" });
    expect(readdirSync(observations)).toHaveLength(1);
  });

  it("no-op when pointer has already been observed (lastObservedTimestamp set)", async () => {
    // Session already has a prior observation — subsequent Stops should no-op.
    writeFileSync(transcriptPath, buildTranscript(4, 40));
    const key = sessionKeyFor(testDir, "test-session");
    const transcriptSize = require("fs").statSync(transcriptPath).size;
    savePointer(pointersDir, {
      sessionKey: key,
      sessionId: "test-session",
      transcriptPath,
      lastObservedOffset: transcriptSize,
      lastObservedTimestamp: new Date().toISOString(), // already observed
      messagesSinceLastObservation: 0,
      charsSinceLastObservation: 0,
    });

    const result = await run(makeInput());
    expect(result.fired).toBe(false);
    expect(result.reason).toMatch(/already observed/);
  });

  it("no-op when pointer exists but no unobserved content (offset at EOF)", async () => {
    // Pointer exists with null lastObservedTimestamp but offset is at EOF — nothing to flush.
    writeFileSync(transcriptPath, buildTranscript(2, 40));
    const key = sessionKeyFor(testDir, "test-session");
    const transcriptSize = require("fs").statSync(transcriptPath).size;
    savePointer(pointersDir, {
      sessionKey: key,
      sessionId: "test-session",
      transcriptPath,
      lastObservedOffset: transcriptSize, // already at EOF
      lastObservedTimestamp: null,         // never formally observed
      messagesSinceLastObservation: 0,
      charsSinceLastObservation: 0,
    });

    const result = await run(makeInput());
    expect(result.fired).toBe(false);
    expect(result.reason).toMatch(/no unobserved content/);
  });

  it("fires once (force=true, session-flush) when pointer exists, null timestamp, unobserved content", async () => {
    // The flush condition: pointer exists (session ran), never observed, content waiting.
    writeFileSync(transcriptPath, buildTranscript(3, 40));
    const key = sessionKeyFor(testDir, "test-session");
    savePointer(pointersDir, {
      sessionKey: key,
      sessionId: "test-session",
      transcriptPath,
      lastObservedOffset: 0,    // content starts from beginning
      lastObservedTimestamp: null, // never observed
      messagesSinceLastObservation: 0,
      charsSinceLastObservation: 0,
    });

    const result = await run(makeInput());
    expect(result.fired).toBe(true);
    expect(result.reason).toMatch(/force-fire/);
    expect(result.reason).toMatch(/session-flush|6 msgs/);

    // Detached spawn → wait for observe.sh log
    const fired = await waitForObserveLog();
    expect(fired).toBe(true);
  });

  it("after flush, pointer lastObservedTimestamp is set — subsequent Stop no-ops", async () => {
    // After the flush fires, the pointer is updated with a timestamp.
    // A second Stop call should no-op.
    writeFileSync(transcriptPath, buildTranscript(3, 40));
    const key = sessionKeyFor(testDir, "test-session");
    savePointer(pointersDir, {
      sessionKey: key,
      sessionId: "test-session",
      transcriptPath,
      lastObservedOffset: 0,
      lastObservedTimestamp: null,
      messagesSinceLastObservation: 0,
      charsSinceLastObservation: 0,
    });

    const first = await run(makeInput());
    expect(first.fired).toBe(true);
    await waitForObserveLog();

    // Pointer should now have a timestamp set — second call should no-op.
    const pointer = loadPointer(pointersDir, key);
    expect(pointer?.lastObservedTimestamp).not.toBeNull();

    const second = await run(makeInput());
    expect(second.fired).toBe(false);
    expect(second.reason).toMatch(/already observed/);
  });
});

describe("sessionKeyFor", () => {
  // The implementation deliberately ignores projectDir (kept in the signature
  // for back-compat) — including it caused pointer fragmentation when an
  // agent cd'd between worktrees mid-session. See observe-trigger.ts.
  it("returns cc:<sessionId>, ignoring projectDir", () => {
    expect(sessionKeyFor("/home/test-user/projects/the-brain", "abc123")).toBe(
      "cc:abc123",
    );
  });

  it("returns the same key regardless of projectDir", () => {
    expect(sessionKeyFor("/tmp/proj", "s1")).toBe("cc:s1");
    expect(sessionKeyFor("/totally/different", "s1")).toBe("cc:s1");
  });
});
