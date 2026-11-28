import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  setupAgyWorkspace,
  teardownAgyWorkspace,
  eventFromFixture,
  runHook,
  waitFor,
  type AgyTestEnv,
} from "./helpers.js";

/**
 * Regression harness — Stop hook observe, driven through bin/on-stop.sh with
 * recorded agy event fixtures. The observe pipeline and the turn-end
 * build-context refresh are detached spawns, so the side-effect assertions
 * poll.
 */

let env: AgyTestEnv;

beforeEach(async () => {
  env = await setupAgyWorkspace();
});

afterEach(async () => {
  await teardownAgyWorkspace(env);
});

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

describe("agy Stop hook", () => {
  it("observes the transcript delta: user + assistant only, noise and malformed lines skipped", async () => {
    const event = await eventFromFixture("stop-event.json", env);
    const out = runHook("on-stop.sh", event, env);
    expect(JSON.parse(out)).toEqual({});

    // observe.sh stub is spawned detached — poll for the recorded call
    expect(
      await waitFor(async () => (await readOrNull(env.observeCallsLog)) !== null),
    ).toBe(true);
    const calls = (await readFile(env.observeCallsLog, "utf-8")).trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls).toEqual(["called 0"]);

    const observed = await readFile(env.observeInputLog, "utf-8");
    // User request extracted from the <USER_REQUEST> wrapper
    expect(observed).toContain("the-brain-watcher unit keeps restarting");
    expect(observed).toContain("User:");
    // Assistant planner response captured
    expect(observed).toContain("exit code 203");
    expect(observed).toContain("Assistant:");
    // Tool steps + agy prompt scaffolding excluded
    expect(observed).not.toContain("TOOL-NOISE-MARKER");
    expect(observed).not.toContain("ADDITIONAL_METADATA");
    expect(observed).not.toContain("USER_SETTINGS_CHANGE");
  });

  it("honours a commented false in the hook env file and an inherited true", async () => {
    const envFile = join(env.testDir, "hook.env");
    await writeFile(envFile, "EMBED_DRY_RUN=false # normal operation\n");
    const event = await eventFromFixture("stop-event.json", env);
    runHook("on-stop.sh", event, env, { BRAIN_ENV_FILE: envFile, EMBED_DRY_RUN: "true" });
    expect(await readOrNull(join(env.memoryDir, "observer-pointers", "agy-fixture-conv-1.json"))).toBeNull();
    runHook("on-stop.sh", event, env, { BRAIN_ENV_FILE: envFile });
    expect(await waitFor(async () => (await readOrNull(env.observeCallsLog)) !== null)).toBe(true);
    expect(await readFile(env.observeCallsLog, "utf8")).toBe("called 0\n");
  });

  it("persists a per-conversation cursor and does not re-observe on the next stop", async () => {
    const event = await eventFromFixture("stop-event.json", env);
    runHook("on-stop.sh", event, env);
    await waitFor(async () => (await readOrNull(env.observeCallsLog)) !== null);

    const pointerPath = join(
      env.memoryDir,
      "observer-pointers",
      "agy-fixture-conv-1.json",
    );
    const pointer = JSON.parse(await readFile(pointerPath, "utf-8"));
    expect(pointer.sessionKey).toBe("agy:fixture-conv-1");
    expect(pointer.lastObservedOffset).toBeGreaterThan(0);

    // Second stop with no new transcript content: cursor is at EOF, no fire
    runHook("on-stop.sh", event, env);
    await new Promise((r) => setTimeout(r, 1000));
    const calls = (await readFile(env.observeCallsLog, "utf-8")).trim().split("\n");
    expect(calls).toHaveLength(1);
  });

  it("preserves the cursor on a linked observations directory and captures after repair", async () => {
    const event = await eventFromFixture("stop-event.json", env);
    const pointerDir = join(env.memoryDir, "observer-pointers");
    const pointerPath = join(pointerDir, "agy-fixture-conv-1.json");
    const cursor = Buffer.from(JSON.stringify({
      sessionKey: "agy:fixture-conv-1",
      sessionId: "fixture-conv-1",
      transcriptPath: env.transcriptPath,
      lastObservedOffset: 0,
      lastObservedTimestamp: null,
      messagesSinceLastObservation: 0,
      charsSinceLastObservation: 0,
    }, null, 2) + "\n");
    await mkdir(pointerDir);
    await writeFile(pointerPath, cursor);

    const observations = join(env.memoryDir, "observations");
    const realObservations = join(env.testDir, "observations");
    await rename(observations, realObservations);
    await symlink(realObservations, observations, "dir");
    const observer = join(env.toolsDir, "observe.sh");
    const observerStub = await readFile(observer, "utf-8");
    // The observer refuses the link without reading stdin. The parent can
    // finish writing to the pipe before the child reports the refusal.
    await writeFile(observer, observerStub.replace("#!/bin/bash\n",
      '#!/bin/bash\nif [ -L "$MEMORY_DIR/observations" ]; then sleep 0.1; exit 1; fi\n'));

    runHook("on-stop.sh", event, env);
    expect(await readFile(pointerPath)).toEqual(cursor);
    expect(await readOrNull(env.observeCallsLog)).toBeNull();

    await unlink(observations);
    await rename(realObservations, observations);
    runHook("on-stop.sh", event, env);
    expect(await waitFor(async () => (await readOrNull(env.observeCallsLog)) !== null)).toBe(true);
    expect(await readFile(env.observeCallsLog, "utf-8")).toBe("called 0\n");
    expect(await readFile(env.observeInputLog, "utf-8")).toContain("the-brain-watcher unit keeps restarting");
    const updated = JSON.parse(await readFile(pointerPath, "utf-8"));
    expect(updated.lastObservedOffset).toBe((await readFile(env.transcriptPath)).length);
  });

  it("refreshes generated silo context at turn end and preserves authored memory", async () => {
    const memoryMd = join(env.siloDir, "MEMORY.md");
    const authoredBefore = await readFile(memoryMd);
    expect(authoredBefore.toString("utf-8")).toContain("stale spliced content");
    const generated = join(env.memoryDir, ".brain-live.md");
    expect(await readOrNull(generated)).toBeNull();

    const event = await eventFromFixture("stop-event.json", env);
    runHook("on-stop.sh", event, env);

    // build-context.sh is spawned detached. Poll for the published file.
    expect(
      await waitFor(async () =>
        ((await readOrNull(generated)) ?? "").includes("Live Observation Context"),
      ),
    ).toBe(true);
    expect(await readFile(generated, "utf-8")).not.toContain("stale spliced content");
    expect(await readFile(memoryMd)).toEqual(authoredBefore);
  });

  it("fails open on malformed stdin", async () => {
    const out = runHook("on-stop.sh", "not json at all", env);
    expect(JSON.parse(out)).toEqual({});
  });

  it("fails open when the transcript path does not exist", async () => {
    const event = (await eventFromFixture("stop-event.json", env)).replace(
      env.transcriptPath,
      join(env.testDir, "gone.jsonl"),
    );
    const out = runHook("on-stop.sh", event, env);
    expect(JSON.parse(out)).toEqual({});
  });
});
