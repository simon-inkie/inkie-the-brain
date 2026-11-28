import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, readFile, rm, chmod, access, symlink, utimes, copyFile, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Integration tests for build-context.sh (Phase 1a).
 *
 * Sets up a temp directory mimicking the workspace/memory layout,
 * stubs out compress-era.sh (since it calls Claude CLI), and runs
 * build-context.sh against the temp layout to verify three-zone
 * assembly and generated live-block publication.
 */

import { fileURLToPath } from "node:url";

const BUILD_CONTEXT_SH = fileURLToPath(
  new URL(
    "../../adapters/openclaw/hooks/memory-tools/build-context.sh",
    import.meta.url,
  ),
);

const LOG_SH = fileURLToPath(
  new URL(
    "../../adapters/openclaw/hooks/memory-tools/_log.sh",
    import.meta.url,
  ),
);

let testDir: string;
let workspaceDir: string;
let memoryDir: string;
let toolsDir: string;
let obsDir: string;
let refDir: string;
let promptsDir: string;

beforeEach(async () => {
  testDir = join(await realpath(tmpdir()), `the-brain-build-ctx-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  workspaceDir = testDir;
  memoryDir = join(testDir, "memory");
  toolsDir = join(memoryDir, "tools");
  obsDir = join(memoryDir, "observations");
  refDir = join(memoryDir, "reflections");
  promptsDir = join(memoryDir, "prompts");

  await mkdir(toolsDir, { recursive: true });
  await mkdir(obsDir, { recursive: true });
  await mkdir(refDir, { recursive: true });
  await mkdir(promptsDir, { recursive: true });

  // The stub writes only to the generation provided by build-context.sh.
  const stubCompressEra = `#!/bin/bash
set -euo pipefail
[ "$3" = --stage-output ]
ERA_FILE="$4/era-summary.md"
INPUT="$2"
LATEST=""
echo "Compressed era summary stub" > "$ERA_FILE"
while IFS= read -r file; do
  name="$(basename "$file" .md)"
  LATEST="\${name:0:10}"
  echo "- $name" >> "$ERA_FILE"
done < <(find -L "$INPUT" -maxdepth 1 -name '*.md' -type f | sort)
printf '{"level":%s,"coverageLatestReflectionDate":"%s"}\\n' "$1" "$LATEST" > "$4/era-summary.meta.json"
`;
  await writeFile(join(toolsDir, "compress-era.sh"), stubCompressEra);
  await chmod(join(toolsDir, "compress-era.sh"), 0o755);
  await copyFile(BUILD_CONTEXT_SH, join(toolsDir, "build-context.sh"));
  await copyFile(LOG_SH, join(toolsDir, "_log.sh"));
  for (const helper of ["_era-state.sh", "_era-state.mjs"]) {
    await copyFile(join(dirname(BUILD_CONTEXT_SH), helper), join(toolsDir, helper));
  }

  // Default live-state.json
  await writeFile(
    join(memoryDir, "live-state.json"),
    JSON.stringify({
      hotReflectionCount: 3,
      eraCompressionLevel: 0,
      softBudgetChars: 50000,
      hardBudgetChars: 80000,
      minHotReflectionCount: 1,
      maxEraCompressionLevel: 3,
      eraCoverageThroughReflectionDate: null,
      lastBlockCharCount: 0,
      lastRebuildAt: null,
    }),
  );

  // Default era-summary.md (empty)
  await writeFile(join(memoryDir, "era-summary.md"), "");
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

async function writeMemoryMd(content: string): Promise<void> {
  await writeFile(join(workspaceDir, "MEMORY.md"), content);
}

async function readMemoryMd(): Promise<string> {
  return readFile(join(workspaceDir, "MEMORY.md"), "utf8");
}

async function readLiveBlock(): Promise<string> {
  return readFile(join(memoryDir, ".brain-live.md"), "utf8");
}

async function addReflection(name: string, content: string): Promise<void> {
  await writeFile(join(refDir, `${name}.md`), content);
}

async function addObservation(name: string, content: string): Promise<void> {
  await writeFile(join(obsDir, `${name}.md`), content);
  // Set mtime to future to ensure it's "newer" than reflections
  const futureTime = new Date(Date.now() + 60000);
  const { utimes } = await import("node:fs/promises");
  await utimes(join(obsDir, `${name}.md`), futureTime, futureTime);
}

async function publishedEraDirectory(): Promise<string> {
  const pointer = await readFile(join(memoryDir, ".era-current"), "utf8");
  expect(pointer).toMatch(/^\.era-gen\.[A-Za-z0-9_-]+\n$/);
  return join(memoryDir, pointer.trim());
}

function fixtureEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, HOME: testDir, MEMORY_DIR: memoryDir, WORKSPACE_DIR: workspaceDir, ...overrides };
}

async function runBuildContext(...args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("bash", [join(toolsDir, "build-context.sh"), ...args], {
    env: fixtureEnv(),
    timeout: 10000,
  });
}

describe("build-context.sh", () => {
  it("publishes the generated context without an authored MEMORY.md", async () => {
    await runBuildContext();
    await expect(readMemoryMd()).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readLiveBlock()).toContain("Live Observation Context");
  });

  it("leaves authored MEMORY.md with no markers intact", async () => {
    const authored = "# Memory\nNo anchors here.";
    await writeMemoryMd(authored);
    await runBuildContext();
    expect(await readMemoryMd()).toBe(authored);
    expect(await readLiveBlock()).toContain("Live Observation Context");
  });

  it("builds a standalone anchored block with no reflections or observations", async () => {
    const authored = [
      "# My Memory",
      "",
      "Some content above.",
      "",
      "<!-- IO_LIVE_START -->",
      "old content here",
      "<!-- IO_LIVE_END -->",
      "",
      "Some content below.",
    ].join("\n");
    await writeMemoryMd(authored);

    await runBuildContext();
    const result = await readLiveBlock();
    expect(await readMemoryMd()).toBe(authored);
    expect(result).not.toContain("Some content above.");
    expect(result).not.toContain("Some content below.");

    // Live block was replaced
    expect(result).not.toContain("old content here");
    expect(result).toContain("IO_LIVE_START");
    expect(result).toContain("IO_LIVE_END");
    expect(result).toContain("Live Observation Context");

    // Zone placeholders
    expect(result).toContain("Era Summary");
    expect(result).toContain("No elder reflections yet");
    expect(result).toContain("No reflections yet");
    expect(result).toContain("No new observations");
  });

  it("includes recent reflections in the hot zone", async () => {
    await writeMemoryMd([
      "<!-- IO_LIVE_START -->",
      "old",
      "<!-- IO_LIVE_END -->",
    ].join("\n"));

    await addReflection("2026-04-01", "First reflection content");
    await addReflection("2026-04-02", "Second reflection content");

    await runBuildContext();
    const result = await readLiveBlock();

    expect(result).toContain("First reflection content");
    expect(result).toContain("Second reflection content");
    expect(result).toContain("Reflection (2026-04-01)");
    expect(result).toContain("Reflection (2026-04-02)");
  });

  it("splits reflections into elder and hot zones when count exceeds hotReflectionCount", async () => {
    await writeMemoryMd([
      "<!-- IO_LIVE_START -->",
      "old",
      "<!-- IO_LIVE_END -->",
    ].join("\n"));

    // hotReflectionCount defaults to 3, so with 5 reflections:
    // 2 go to elder (era summary), 3 stay in hot
    await addReflection("2026-03-01", "Elder one");
    await addReflection("2026-03-15", "Elder two");
    await addReflection("2026-04-01", "Hot one");
    await addReflection("2026-04-05", "Hot two");
    await addReflection("2026-04-10", "Hot three");

    await runBuildContext();
    const result = await readLiveBlock();

    // Hot zone should have the last 3
    expect(result).toContain("Hot one");
    expect(result).toContain("Hot two");
    expect(result).toContain("Hot three");

    // Era summary should have been rebuilt (compress-era stub was called)
    expect(result).toContain("Era Summary");
    expect(result).toContain("Compressed era summary stub");

    const generation = await publishedEraDirectory();
    const metadata = JSON.parse(await readFile(join(generation, "era-summary.meta.json"), "utf8"));
    const state = JSON.parse(await readFile(join(generation, "live-state.json"), "utf8"));
    expect(metadata.coverageLatestReflectionDate).toBe("2026-03-15");
    expect(state.eraCoverageThroughReflectionDate).toBe("2026-03-15");
    expect(state.eraCoveredReflections).toEqual(["2026-03-01.md", "2026-03-15.md"]);
    expect(await readFile(join(memoryDir, "era-summary.md"), "utf8")).toBe("");
    const { stdout } = await runBuildContext("--emit");
    expect(stdout).toContain("Compressed era summary stub");
    expect(await publishedEraDirectory()).toBe(generation);
  });

  it("includes unprocessed observations newer than the latest reflection", async () => {
    await writeMemoryMd([
      "<!-- IO_LIVE_START -->",
      "old",
      "<!-- IO_LIVE_END -->",
    ].join("\n"));

    await addReflection("2026-04-01", "A reflection");
    await addObservation("2026-04-02-14-30", "New observation after reflection");

    await runBuildContext();
    const result = await readLiveBlock();

    expect(result).toContain("New observation after reflection");
    expect(result).toContain("Unprocessed Observations");
  });

  it("never rewrites a legacy authored file containing a historical live block", async () => {
    const headerContent = "# alice's Memory\n\nThis is important non-live content.\n\n## Projects\n- Widgets\n- The Brain\n";
    const footerContent = "\n## Notes\nSome trailing notes.\n";
    const authored = `${headerContent}<!-- IO_LIVE_START -->\nold live block\n<!-- IO_LIVE_END -->${footerContent}`;
    await writeMemoryMd(authored);

    await runBuildContext();
    expect(await readMemoryMd()).toBe(authored);
    expect(await readLiveBlock()).not.toContain("old live block");
  });

  it("updates live-state.json with block metrics after rebuild", async () => {
    await writeMemoryMd([
      "<!-- IO_LIVE_START -->",
      "old",
      "<!-- IO_LIVE_END -->",
    ].join("\n"));

    await runBuildContext();

    const state = JSON.parse(
      await readFile(join(await publishedEraDirectory(), "live-state.json"), "utf8"),
    );
    expect(state.lastBlockCharCount).toBeGreaterThan(0);
    expect(state.lastRebuildAt).toBeTruthy();
  });
});

describe("--emit mode (agy adapter)", () => {
  // --emit renders the three-zone block to stdout and exits: no generated
  // block, era rebuild or live-state writes. PreInvocation fires per
  // model call, so the flag must be a pure read.
  const AGENT = "tagent";

  beforeEach(async () => {
    await writeMemoryMd([
      "# Header content",
      "<!-- IO_LIVE_START -->",
      "stale spliced content",
      "<!-- IO_LIVE_END -->",
      "trailing content",
    ].join("\n"));
    await addReflection("2026-06-10", "A hot reflection for emit");
    await addObservation("2026-06-11-10-00", "An unprocessed observation for emit");
  });

  async function runEmit(): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync("bash", [join(toolsDir, "build-context.sh"), "--emit"], {
      env: fixtureEnv({ AGENT_NAME: AGENT }),
      timeout: 10000,
    });
  }

  it("prints the three-zone block to stdout", async () => {
    const { stdout } = await runEmit();
    expect(stdout).toContain("Live Observation Context");
    expect(stdout).toContain("A hot reflection for emit");
    expect(stdout).toContain("An unprocessed observation for emit");
  });

  it("does not export selected era text to jq when ERA_SNAPSHOT was inherited", async () => {
    const secret = "Synthetic era canary visible only in the returned live block";
    await writeFile(join(memoryDir, "era-summary.md"), secret + "\n");
    const tools = join(testDir, "checked-path");
    const journal = join(testDir, "snapshot-check");
    await mkdir(tools);
    const jq = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
    await writeFile(join(tools, "jq"), `#!/bin/bash
if [[ "${"$"}{ERA_SNAPSHOT-}" == *${JSON.stringify(secret)}* ]]; then
    echo "leaked" >> "${"$"}SNAPSHOT_JOURNAL"
else
    echo "checked" >> "${"$"}SNAPSHOT_JOURNAL"
fi
exec ${JSON.stringify(jq)} "${"$"}@"
`, { mode: 0o755 });
    const { stdout } = await execFileAsync("bash", [join(toolsDir, "build-context.sh"), "--emit"], {
      env: fixtureEnv({
        ERA_SNAPSHOT: "inherited value",
        SNAPSHOT_JOURNAL: journal,
        PATH: `${tools}:${process.env.PATH}`,
      }),
      timeout: 10000,
    });
    expect(stdout).toContain(secret);
    const checks = (await readFile(journal, "utf8")).trim().split("\n");
    expect(checks.length).toBeGreaterThan(0);
    expect(new Set(checks)).toEqual(new Set(["checked"]));
  });

  it("leaves MEMORY.md byte-for-byte unchanged", async () => {
    const before = await readMemoryMd();
    await runEmit();
    const after = await readMemoryMd();
    expect(after).toBe(before);
    expect(after).toContain("stale spliced content");
    await expect(readLiveBlock()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves live-state.json unchanged (no metrics write)", async () => {
    const before = await readFile(join(memoryDir, "live-state.json"), "utf8");
    await runEmit();
    const after = await readFile(join(memoryDir, "live-state.json"), "utf8");
    expect(after).toBe(before);
  });

  it("refuses a missing selected generation without loading the flat era", async () => {
    await writeFile(join(memoryDir, "era-summary.md"), "flat era fixture");
    await writeFile(join(memoryDir, ".era-current"), ".era-gen.missing1\n");

    await expect(runEmit()).rejects.toMatchObject({ stdout: "" });
    expect(await readFile(join(memoryDir, ".era-current"), "utf8")).toBe(".era-gen.missing1\n");
    expect(await readFile(join(memoryDir, "era-summary.md"), "utf8")).toBe("flat era fixture");
  });

  it("retries the whole reader snapshot when a selected generation is pruned", async () => {
    const old = join(memoryDir, ".era-gen.old00001");
    const next = join(memoryDir, ".era-gen.new00002");
    const selector = join(memoryDir, ".era-current");
    const flat = JSON.parse(await readFile(join(memoryDir, "live-state.json"), "utf8"));
    for (const [dir, level, summary] of [[old, 0, "old summary"], [next, 3, "new summary"]] as const) {
      await mkdir(dir);
      await writeFile(join(dir, "live-state.json"), JSON.stringify({ ...flat, eraCompressionLevel: level }));
      await writeFile(join(dir, "era-summary.meta.json"), "{}");
      await writeFile(join(dir, "era-summary.md"), summary);
    }
    await writeFile(selector, ".era-gen.old00001\n");
    const fault = join(testDir, "prune-during-read.mjs");
    await writeFile(fault, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  const value = read(path, ...args);
  if (path === ${JSON.stringify(join(old, "live-state.json"))}) {
    const selector = ${JSON.stringify(selector)};
    fs.writeFileSync(selector + '.pending', '.era-gen.new00002\\n');
    fs.renameSync(selector + '.pending', selector);
    fs.rmSync(${JSON.stringify(old)}, { recursive: true });
  }
  return value;
};
syncBuiltinESMExports();
`);
    const { stdout } = await execFileAsync("bash", [join(toolsDir, "build-context.sh"), "--emit"], {
      env: fixtureEnv({ NODE_OPTIONS: `--import=${fault}` }),
      timeout: 10000,
    });
    expect(stdout).toContain("era level=3");
    expect(stdout).toContain("new summary");
    expect(stdout).not.toContain("old summary");
  });

  it("keeps four generations and sweeps only old abandoned era scratch", async () => {
    const oldStage = join(memoryDir, ".era-stage.old00001");
    const youngStage = join(memoryDir, ".era-stage.new00002");
    const unrelated = join(memoryDir, ".era-stage.other");
    const oldBlock = join(memoryDir, ".era-block.old00001");
    const futureOrphan = join(memoryDir, ".era-gen.orphan01");
    await Promise.all([oldStage, youngStage, unrelated, futureOrphan].map(dir => mkdir(dir)));
    await writeFile(oldBlock, "old staged block");
    const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await Promise.all([oldStage, oldBlock, unrelated].map(path => utimes(path, stale, stale)));
    const future = new Date(Date.now() + 48 * 60 * 60 * 1000);
    await utimes(futureOrphan, future, future);
    const published: string[] = [];
    for (let run = 0; run < 6; run++) {
      await execFileAsync("bash", [join(toolsDir, "build-context.sh")], {
        env: fixtureEnv({ AGENT_NAME: AGENT }),
        timeout: 10000,
      });
      published.push(await readFile(join(memoryDir, ".era-current"), "utf8").then(s => s.trim()));
    }
    const entries = await readdir(memoryDir);
    expect(entries.filter(entry => entry.startsWith(".era-gen.")).sort()).toEqual(
      [...published.slice(-4), ".era-gen.orphan01"].sort(),
    );
    const history = await readFile(join(memoryDir, published.at(-1)!, ".era-history"), "utf8");
    expect(history.trim().split("\n")).toEqual(published.slice(-4, -1).reverse());
    expect(entries).toContain(".era-stage.new00002");
    expect(entries).toContain(".era-stage.other");
    expect(entries).not.toContain(".era-stage.old00001");
    expect(entries).not.toContain(".era-block.old00001");
    expect((await runEmit()).stdout).toContain("Live Observation Context");
  });

  it("works without MEMORY.md present (agy degraded workspaces)", async () => {
    await rm(join(workspaceDir, "MEMORY.md"));
    const { stdout } = await runEmit();
    expect(stdout).toContain("Live Observation Context");
  });

  it("default path publishes the live block when the flag is absent (control)", async () => {
    await execFileAsync("bash", [join(toolsDir, "build-context.sh")], {
      env: fixtureEnv({ AGENT_NAME: AGENT }),
      timeout: 10000,
    });
    expect(await readMemoryMd()).toContain("stale spliced content");
    expect(await readLiveBlock()).toContain("A hot reflection for emit");
  });
});

// ---------------------------------------------------------------------------
// --cached mode: budget-capped gist assembly
// ---------------------------------------------------------------------------

describe("--cached mode", () => {
  // --cached = --emit PLUS no timestamp, AND reflection gists
  // instead of verbatim bodies. Total output must be < 9,500 chars.

  const FAT_REFLECTION = "x".repeat(8700);  // ~8.7K per reflection (the real-world bloat)

  async function runCached(
    envOverrides: Record<string, string> = {},
  ): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync("bash", [join(toolsDir, "build-context.sh"), "--cached"], {
      env: fixtureEnv(envOverrides),
      timeout: 10000,
    });
  }

  it("output is < 9,500 chars even with fat reflections (regression guard)", async () => {
    // 3 fat reflections of 8.7K each would be ~26K verbatim — the live bug.
    await addReflection("2026-06-01", FAT_REFLECTION);
    await addReflection("2026-06-15", FAT_REFLECTION);
    await addReflection("2026-06-29", FAT_REFLECTION);

    // Write a fat era-summary too
    await writeFile(join(memoryDir, "era-summary.md"), "e".repeat(6500));

    const { stdout } = await runCached();
    expect(stdout.length).toBeLessThan(9500);
  });

  it("era-summary is present in full in --cached output", async () => {
    const ERA_MARKER = "ERA_SUMMARY_UNIQUE_CONTENT_MARKER_12345";
    await writeFile(join(memoryDir, "era-summary.md"), `# Era\n\n${ERA_MARKER}\n`);
    await addReflection("2026-06-29", FAT_REFLECTION);

    const { stdout } = await runCached();
    expect(stdout).toContain(ERA_MARKER);
    // Full content — not just the marker but confirm it's not truncated
    expect(stdout).toContain("# Era");
  });

  it("unprocessed observations are present in --cached output", async () => {
    await addReflection("2026-06-28", "Old reflection");
    await addObservation("2026-06-29-10-00", "OBS_UNIQUE_CONTENT_12345");

    const { stdout } = await runCached();
    expect(stdout).toContain("OBS_UNIQUE_CONTENT_12345");
    expect(stdout).toContain("Unprocessed Observations");
  });

  it("most-recent reflection gist is present (first chars), full body is absent", async () => {
    const GIST_INTRO = "GIST_START_UNIQUE_CONTENT_99999";
    const DEEP_BODY = "DEEP_BODY_NOT_IN_CACHED_OUTPUT";
    // Reflection: GIST_INTRO at the start, DEEP_BODY buried after 1000 chars
    const refl = `${GIST_INTRO} ${"x".repeat(600)} ${DEEP_BODY}`;
    await addReflection("2026-06-29", refl);

    const { stdout } = await runCached();
    expect(stdout).toContain(GIST_INTRO);
    // Deep body is past the 500-char gist cap — should NOT appear
    expect(stdout).not.toContain(DEEP_BODY);
    // Recall pointer must be present
    expect(stdout).toContain("recall");
  });

  it("deep reflection body content (past gist cap) is absent (recall-fallback)", async () => {
    // Place unique markers AFTER the 500-char gist cap so they are never in the gist.
    const PAD = "x".repeat(520);  // more than CACHED_GIST_MAX=500
    const DEEP_OLD = "DEEP_OLD_BODY_UNIQUE_99988_PAST_CAP";
    const DEEP_NEW = "DEEP_NEW_BODY_UNIQUE_99977_PAST_CAP";
    // Two reflections: deep content is past the gist cut point
    await addReflection("2026-06-10", `${PAD} ${DEEP_OLD}`);
    await addReflection("2026-06-29", `${PAD} ${DEEP_NEW}`);

    // Make era fat so budget is tight
    await writeFile(join(memoryDir, "era-summary.md"), "e".repeat(6500));

    const { stdout } = await runCached();
    // Neither deep body should appear — they are past the gist cap
    expect(stdout).not.toContain(DEEP_NEW);
    expect(stdout).not.toContain(DEEP_OLD);
    // Recall pointer must be present
    expect(stdout).toContain("recall");
    // Output must still be within budget
    expect(stdout.length).toBeLessThan(9500);
  });


  it("does not include Current time wall-clock stamp", async () => {
    const { stdout } = await runCached();
    expect(stdout).not.toContain("Current time:");
    expect(stdout).not.toContain("UTC");
  });

  it("leaves MEMORY.md unchanged (pure read, no splice)", async () => {
    await writeMemoryMd([
      "# Header",
      "<!-- IO_LIVE_START -->",
      "stale content",
      "<!-- IO_LIVE_END -->",
    ].join("\n"));

    await runCached();
    const result = await readMemoryMd();
    expect(result).toContain("stale content");
  });

  it("leaves live-state.json unchanged (no metrics write)", async () => {
    const before = await readFile(join(memoryDir, "live-state.json"), "utf8");
    await runCached();
    const after = await readFile(join(memoryDir, "live-state.json"), "utf8");
    expect(after).toBe(before);
  });

  it("tracked source carries --cached arg dispatch (drift-prevention guard)", async () => {
    const src = await readFile(BUILD_CONTEXT_SH, "utf8");
    expect(src).toContain("--cached");
    expect(src).toContain("CACHED_MODE=true");
    expect(src).toContain("CACHED_BUDGET");
    expect(src).toContain("reflection_gist");
  });
});

// ---------------------------------------------------------------------------
// --cached mode: hard total-cap + unprocessed-zone bound
// ---------------------------------------------------------------------------

describe("--cached hard total-cap + unprocessed bound", () => {
  // The original gist scheme only capped the REFLECTION zone. On busy days
  // Era (full) + Unprocessed (full) alone breached the 9,500 budget for half
  // the agents measured. This suite pins the two-layer fix: per-zone bound
  // (Layer 1) and the post-assembly HARD total-cap (Layer 2).

  async function runCached(
    envOverrides: Record<string, string> = {},
  ): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync("bash", [join(toolsDir, "build-context.sh"), "--cached"], {
      env: fixtureEnv(envOverrides),
      timeout: 10000,
    });
  }

  it("output < 10,000 on a fat-unprocessed fixture (~10K of obs) - the regression", async () => {
    await addReflection("2026-06-20", "A small reflection");
    // Five fat observation files newer than the reflection (~2K each = ~10K)
    for (let i = 0; i < 5; i++) {
      await addObservation(
        `2026-06-2${i}-12-00`,
        `OBS_BLOCK_${i} ${"o".repeat(2000)}`,
      );
    }

    const { stdout } = await runCached();
    expect(stdout.length).toBeLessThan(10000);
    expect(stdout.length).toBeLessThan(9500);
  });

  it("output < 10,000 on a fat-era fixture (era alone over budget) - proves the hard total-cap", async () => {
    // Era alone is ~12K, larger than the whole budget. Only the Layer-2 hard
    // cap (not any per-zone cap) can bound this; era keeps the highest priority
    // and is truncated last, but the TOTAL must still come out under budget.
    await writeFile(join(memoryDir, "era-summary.md"), "E".repeat(12000));
    await addReflection("2026-06-20", "x".repeat(3000));
    await addObservation("2026-06-21-12-00", "y".repeat(3000));

    const { stdout } = await runCached();
    expect(stdout.length).toBeLessThan(10000);
    expect(stdout.length).toBeLessThan(9500);
    // The hard-cap recall pointer must be present
    expect(stdout).toContain("truncated to budget");
    expect(stdout).toContain("recall");
  });

  it("retains most-recent unprocessed, drops oldest, adds recall pointer", async () => {
    await addReflection("2026-06-20", "A reflection");
    // Three obs; each ~1.2K so the 2,000-char unprocessed sub-budget keeps the
    // newest, drops the older two. Distinct markers per file. addObservation
    // sets all mtimes ~now+60s, so the filename sort decides recency.
    await addObservation("2026-06-21-09-00", `OLDEST_OBS_MARKER ${"a".repeat(1200)}`);
    await addObservation("2026-06-22-09-00", `MIDDLE_OBS_MARKER ${"b".repeat(1200)}`);
    await addObservation("2026-06-23-09-00", `NEWEST_OBS_MARKER ${"c".repeat(1200)}`);

    const { stdout } = await runCached();
    // Newest retained
    expect(stdout).toContain("NEWEST_OBS_MARKER");
    // Oldest dropped (past the 2,000-char sub-budget)
    expect(stdout).not.toContain("OLDEST_OBS_MARKER");
    // Drop pointer present
    expect(stdout).toContain("older unprocessed observations available via recall");
    expect(stdout.length).toBeLessThan(9500);
  });

  it("normal case: era + unprocessed + reflection gist all present (no regression)", async () => {
    const ERA_MARKER = "NORMAL_ERA_MARKER_111";
    const OBS_MARKER = "NORMAL_OBS_MARKER_222";
    const REFL_MARKER = "NORMAL_REFL_MARKER_333";
    await writeFile(join(memoryDir, "era-summary.md"), `# Era\n\n${ERA_MARKER}\n`);
    await addReflection("2026-06-20", `${REFL_MARKER} a recent reflection body`);
    await addObservation("2026-06-21-09-00", `${OBS_MARKER} a fresh observation`);

    const { stdout } = await runCached();
    expect(stdout).toContain(ERA_MARKER);
    expect(stdout).toContain(OBS_MARKER);
    expect(stdout).toContain(REFL_MARKER);
    expect(stdout).toContain("Era Summary");
    expect(stdout).toContain("Unprocessed Observations");
    expect(stdout).toContain("Recent Reflections");
    expect(stdout.length).toBeLessThan(9500);
  });

  it("a single fat observation file is bounded by Layer 1 (not left to Layer 2)", async () => {
    // One ~6K observation file: Layer 1 must truncate WITHIN it to the
    // unprocessed sub-budget, so the per-entry truncation marker appears and
    // the era (highest priority) is never touched by the Layer-2 backstop.
    const ERA_MARKER = "ERA_STAYS_WHOLE_MARKER_444";
    await writeFile(join(memoryDir, "era-summary.md"), `# Era\n\n${ERA_MARKER}\n`);
    await addReflection("2026-06-20", "A reflection");
    await addObservation("2026-06-21-09-00", `FAT_OBS_HEAD ${"z".repeat(6000)}`);

    const { stdout } = await runCached();
    // Era untouched (Layer 2 never fired on it)
    expect(stdout).toContain(ERA_MARKER);
    // Per-entry truncation marker present
    expect(stdout).toContain("observation truncated");
    expect(stdout.length).toBeLessThan(9500);
  });
});

/**
 * macOS portability (#16). Stock macOS has no `flock`, its `stat` is BSD
 * (no `-c`), and /bin/bash is 3.2. The first of those made the script treat
 * "flock: command not found" as "another instance is running" and exit 0
 * without touching MEMORY.md, which is why most of this suite failed on the
 * macOS runner. These tests run the script with a PATH that lacks `flock` and
 * has a BSD-style `stat`, so the regression shows on Linux too.
 */
describe("build-context.sh without flock and with BSD stat (macOS)", () => {
  const NEEDED_TOOLS = [
    "bash", "jq", "find", "sort", "grep", "awk", "mktemp", "mv", "rm", "cat",
    "dirname", "basename", "ln", "date", "mkdir", "kill", "head", "tail", "sed",
    "tr", "wc", "cut", "env", "touch", "chmod", "sleep", "node", "cp", "rmdir",
  ];

  let macBin: string;

  // The mixed-tool cases need a real flock(1) on the host (stock macOS has
  // none). They are skipped there, with a stated reason, instead of quietly
  // degrading to perl-against-perl. They run only on hosts that have flock
  // (a Linux machine running vitest); the current CI does not run them: the
  // macOS job skips them and the Docker job does not run vitest.
  let hostFlock = false;
  try {
    execFileSync("sh", ["-c", "command -v flock"], { stdio: "ignore" });
    hostFlock = true;
  } catch {
    hostFlock = false;
  }
  const itFlock = it.skipIf(!hostFlock);

  async function which(tool: string): Promise<string | undefined> {
    for (const dir of (process.env.PATH ?? "").split(":")) {
      const candidate = join(dir, tool);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
    return undefined;
  }

  /** A PATH directory of symlinks to the real tools, plus the BSD-style stat shim. */
  async function makeBin(
    name: string,
    opts: { flock: boolean; perl: boolean },
  ): Promise<string> {
    const dir = join(testDir, name);
    await mkdir(dir, { recursive: true });
    const tools = [...NEEDED_TOOLS];
    if (opts.flock) tools.push("flock");
    if (opts.perl) tools.push("perl");
    for (const tool of tools) {
      const real = await which(tool);
      if (real) await symlink(real, join(dir, tool));
      else if (tool === "flock" || tool === "perl") {
        // Never let a bin quietly lose the tool a test is about.
        throw new Error(`${tool} requested for ${name} but not found on the host`);
      }
    }
    // BSD stat: `-c` is an illegal option, `-f %m` prints the mtime. The real
    // stat is GNU on Linux (-c %Y) and BSD on macOS (-f %m); probe it once here
    // and bake the working form into the shim, so the shim never falls back
    // per call.
    const realStat = (await which("stat"))!;
    let realMtime: string;
    try {
      execFileSync(realStat, ["-c", "%Y", "."], { stdio: "ignore" });
      realMtime = `-c %Y`;
    } catch {
      realMtime = `-f %m`;
    }
    await writeFile(
      join(dir, "stat"),
      `#!/bin/sh
if [ "$1" = "-f" ] && [ "$2" = "%m" ]; then
  exec "${realStat}" ${realMtime} "$3"
fi
echo "stat: illegal option -- c" >&2
exit 1
`,
    );
    await chmod(join(dir, "stat"), 0o755);
    return dir;
  }

  beforeEach(async () => {
    // Stock macOS: perl, no flock.
    macBin = await makeBin("macbin", { flock: false, perl: true });
  });

  async function runMac(overrides: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string }> {
    // /bin/bash, like the older tests' intent: bash 3.2 on the macOS runner.
    return execFileAsync("/bin/bash", [join(toolsDir, "build-context.sh")], {
      env: fixtureEnv({ PATH: macBin, ...overrides }),
      timeout: 10000,
    });
  }

  const ANCHORED = [
    "# Mem",
    "<!-- IO_LIVE_START -->",
    "stale live block",
    "<!-- IO_LIVE_END -->",
    "tail",
    "",
  ].join("\n");

  it("the PATH really has no flock (guards the harness itself)", async () => {
    await expect(
      execFileAsync(join(macBin, "bash"), ["-c", "command -v flock"], {
        env: fixtureEnv({ PATH: macBin }),
      }),
    ).rejects.toThrow();
  });

  it("rebuilds the live block instead of skipping as 'another instance'", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    await addReflection("2026-06-20", "A reflection about macOS");
    await addObservation("2026-06-21-09-00", "A fresh observation about macOS");

    const { stderr } = await runMac();
    expect(stderr).not.toContain("another instance is running");

    const result = await readLiveBlock();
    expect(result).not.toContain("stale live block");
    expect(result).toContain("A reflection about macOS");
    // Needs the BSD-compatible mtime path to classify the observation.
    expect(result).toContain("A fresh observation about macOS");
  });

  it("releases its lock when it finishes, so back-to-back runs both work", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    await runMac();
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const { stderr } = await runMac();
    expect(stderr).not.toContain("another instance is running");
    expect(await readLiveBlock()).not.toContain("stale live block");
  });

  /**
   * Locking. The lock is an flock(2) lock on fd 9, taken with flock(1) when
   * the PATH has it and with perl otherwise, so there is no pid file, no stale
   * lock to reclaim and nothing a live owner can lose. The tests below pause a
   * run at a controlled point while it holds the lock (the first jq call is
   * gated on a file) and check what other runs do meanwhile.
   */
  interface Holder {
    done: Promise<number | null>;
    pid: number;
  }

  async function waitForFile(path: string, ms = 10000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        await access(path);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    throw new Error(`timed out waiting for ${path}`);
  }

  /** Shell text that pauses once, until gate/release exists (400 x 50ms max). */
  function pauseOnce(gate: string, label: string): string {
    return `if [ ! -e "${gate}/started" ]; then
  echo "${label}" > "${gate}/started"
  i=0
  while [ ! -e "${gate}/release" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done
fi`;
  }

  /**
   * A bin dir like macBin whose lock step pauses once, in the run that WON the
   * lock, immediately after the lock exists and before any other work: the
   * interval in which a lock that is not yet fully published (a directory
   * created but its owner id not yet written) can be judged stale. It does
   * this by wrapping whatever the script uses to take the lock: flock or perl
   * for the kernel lock, mkdir for a directory lock. Only a successful call
   * (exit 0) pauses, so runs that lose the lock never do.
   */
  async function gatedBin(name: string, withFlock: boolean): Promise<string> {
    const dir = await makeBin(name, { flock: withFlock, perl: true });
    const gate = join(testDir, "gate");
    await mkdir(gate, { recursive: true });
    for (const tool of ["flock", "perl", "mkdir"]) {
      const real = await which(tool);
      if (!real || !(tool === "mkdir" || tool === "perl" || withFlock)) continue;
      await rm(join(dir, tool), { force: true });
      await writeFile(
        join(dir, tool),
        `#!/bin/sh
"${real}" "$@"
rc=$?
${tool === "mkdir" ? 'case "$*" in *live-block.lock.d*) ;; *) exit $rc ;; esac' : ""}
if [ $rc -eq 0 ]; then
${pauseOnce(gate, tool)}
fi
exit $rc
`,
      );
      await chmod(join(dir, tool), 0o755);
    }
    return dir;
  }

  /**
   * A bin dir whose perl pauses BEFORE taking the lock: the lock file is open
   * on fd 9 but not yet locked.
   */
  async function preLockBin(name: string): Promise<string> {
    const dir = await makeBin(name, { flock: false, perl: true });
    const gate = join(testDir, "gate");
    await mkdir(gate, { recursive: true });
    const real = (await which("perl"))!;
    await rm(join(dir, "perl"));
    await writeFile(
      join(dir, "perl"),
      `#!/bin/sh
${pauseOnce(gate, "before-lock")}
exec "${real}" "$@"
`,
    );
    await chmod(join(dir, "perl"), 0o755);
    return dir;
  }

  function startHolder(binDir: string): Holder {
    const child = spawn("/bin/bash", [join(toolsDir, "build-context.sh")], {
      env: fixtureEnv({ PATH: binDir }),
      detached: true, // own process group, so the whole run can be killed
      stdio: "ignore",
    });
    const done = new Promise<number | null>((resolve) => child.on("exit", resolve));
    return { done, pid: child.pid! };
  }

  async function release(): Promise<void> {
    await writeFile(join(testDir, "gate", "release"), "");
  }

  async function runIn(binDir: string): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync("/bin/bash", [join(toolsDir, "build-context.sh")], {
      env: fixtureEnv({ PATH: binDir }),
      timeout: 10000,
    });
  }

  it("a run paused right after the lock is created keeps it (even past the old 5s staleness limit)", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const holderBin = await gatedBin("holder-bin", false);
    const holder = startHolder(holderBin);
    await waitForFile(join(testDir, "gate", "started"));

    // Long enough that a lock judged by age or by a missing owner id (the
    // previous directory-lock design) would be considered abandoned.
    await new Promise((r) => setTimeout(r, 5500));
    for (let i = 0; i < 3; i++) {
      const { stderr } = await runMac();
      expect(stderr).toContain("another instance is running");
      expect(await readLiveBlock()).toBe(ANCHORED);
    }

    await release();
    expect(await holder.done).toBe(0);
    expect(await readLiveBlock()).not.toContain("stale live block");

    // Lock released on exit: the next run is a normal run.
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const next = await runMac();
    expect(next.stderr).not.toContain("another instance is running");
    expect(await readLiveBlock()).not.toContain("stale live block");
  }, 30000);

  it("a run paused after opening the lock file but before locking neither blocks nor corrupts", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const holder = startHolder(await preLockBin("pre-lock"));
    await waitForFile(join(testDir, "gate", "started"));

    // It holds nothing yet, so another run proceeds normally.
    const { stderr } = await runMac();
    expect(stderr).not.toContain("another instance is running");
    expect(await readLiveBlock()).not.toContain("stale live block");

    // Resumed, it takes the (now free) lock and finishes cleanly.
    await release();
    expect(await holder.done).toBe(0);
    expect(await readLiveBlock()).not.toContain("stale live block");
  });

  it("a holder killed at the pause point frees the lock with no reclaim step", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const holderBin = await gatedBin("holder-bin", false);
    const holder = startHolder(holderBin);
    await waitForFile(join(testDir, "gate", "started"));

    process.kill(-holder.pid, "SIGKILL");
    await holder.done;

    const { stderr } = await runMac();
    expect(stderr).not.toContain("another instance is running");
    expect(await readLiveBlock()).not.toContain("stale live block");
  });

  itFlock("mixed PATH: a flock(1) holder excludes a perl-only run", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const holder = startHolder(await gatedBin("with-flock", true));
    await waitForFile(join(testDir, "gate", "started"));

    const { stderr } = await runMac(); // macBin has perl but no flock
    expect(stderr).toContain("another instance is running");
    expect(await readLiveBlock()).toBe(ANCHORED);

    await release();
    expect(await holder.done).toBe(0);
  });

  itFlock("mixed PATH: a perl-only holder excludes a flock(1) run", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const holder = startHolder(await gatedBin("perl-only", false));
    await waitForFile(join(testDir, "gate", "started"));

    const flockBin = await makeBin("flock-bin", { flock: true, perl: false });
    const { stderr } = await runIn(flockBin);
    expect(stderr).toContain("another instance is running");
    expect(await readLiveBlock()).toBe(ANCHORED);

    await release();
    expect(await holder.done).toBe(0);
  });

  it("a lock error other than contention refuses publication", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const failBin = await makeBin("perl-fails", { flock: false, perl: false });
    // perl stand-in: exit 3, what the lock snippet returns for an flock error
    // other than "would block" (for example ENOLCK).
    await writeFile(join(failBin, "perl"), "#!/bin/sh\nexit 3\n");
    await chmod(join(failBin, "perl"), 0o755);

    await expect(runIn(failBin)).rejects.toMatchObject({
      stderr: expect.stringContaining("no usable era writer lock"),
    });
    expect(await readLiveBlock()).toBe(ANCHORED);
    expect(await readdir(memoryDir)).not.toContain(".era-current");
  });

  it("leaves no staged block or live-state file after publication", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    await runMac();
    expect((await readdir(memoryDir)).filter((f) => f.startsWith(".era-block."))).toEqual([]);
    expect((await readdir(memoryDir)).filter((f) => f.startsWith("live-state.json."))).toEqual([]);
  });

  it("cleans up its staged block when the generated file rename fails", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const fault = join(testDir, "render-rename-fault.mjs");
    await writeFile(fault, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = function(from, to) {
  if (to === ${JSON.stringify(join(memoryDir, ".brain-live.md"))}) throw new Error('render rename fault');
  return rename(from, to);
};
syncBuiltinESMExports();
`);
    await expect(runMac({ NODE_OPTIONS: `--import=${fault}` })).rejects.toMatchObject({
      stderr: expect.stringContaining("render rename fault"),
    });
    expect((await readdir(memoryDir)).filter(f => f.startsWith(".era-block."))).toEqual([]);
    expect(await readLiveBlock()).toBe(ANCHORED);
  });

  it("cleans up its temp file when a live-state.json write fails", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    // Reads (jq -r) work; the --arg/--argjson writes fail.
    const realJq = await which("jq");
    await rm(join(macBin, "jq"));
    await writeFile(
      join(macBin, "jq"),
      `#!/bin/sh\ncase "$1" in -r) exec "${realJq}" "$@" ;; *) exit 1 ;; esac\n`,
    );
    await chmod(join(macBin, "jq"), 0o755);

    await expect(runMac()).rejects.toThrow();
    expect((await readdir(memoryDir)).filter((f) => f.startsWith(".era-"))).toEqual([]);
    expect(await readLiveBlock()).toBe(ANCHORED);
  });

  it("with neither flock nor perl it refuses publication", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const bareBin = await makeBin("bare-bin", { flock: false, perl: false });
    await expect(runIn(bareBin)).rejects.toMatchObject({
      stderr: expect.stringContaining("no usable era writer lock"),
    });
    expect(await readLiveBlock()).toBe(ANCHORED);
    expect(await readdir(memoryDir)).not.toContain(".era-current");
  });

  itFlock("concurrent runs over mixed PATHs yield exactly one holder", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    const flockBin = await gatedBin("g-flock", true);
    const perlBin = await gatedBin("g-perl", false);

    // Every run uses a bin whose first jq call is gated; only the winner gets
    // that far. Start six runs, alternating the two lock tools.
    const errs: string[][] = [];
    const children = Array.from({ length: 6 }, (_, i) => {
      const out: string[] = [];
      errs.push(out);
      const child = spawn("/bin/bash", [join(toolsDir, "build-context.sh")], {
        env: fixtureEnv({ PATH: i % 2 ? flockBin : perlBin }),
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr!.on("data", (d) => out.push(String(d)));
      const done = new Promise<{ code: number | null; err: string }>((resolve) =>
        child.on("exit", (code) => resolve({ code, err: out.join("") })),
      );
      return done;
    });

    await waitForFile(join(testDir, "gate", "started"));
    // Release only once all five losers have reported, so none can start late
    // and legitimately take the lock after the winner finishes.
    const end = Date.now() + 15000;
    const skips = () =>
      errs.filter((o) => o.join("").includes("another instance is running")).length;
    while (skips() < 5 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    await release();
    const results = await Promise.all(children);

    expect(results.every((r) => r.code === 0)).toBe(true);
    const skipped = results.filter((r) => r.err.includes("another instance is running"));
    expect(skipped).toHaveLength(5);
    expect(await readLiveBlock()).not.toContain("stale live block");
  });

  it("an unreadable mtime defaults to 0 instead of aborting the rebuild", async () => {
    await writeFile(join(memoryDir, ".brain-live.md"), ANCHORED);
    await addReflection("2026-06-20", "A reflection about macOS");
    await addObservation("2026-06-21-09-00", "A fresh observation about macOS");
    // A stat that supports neither flavour: file_mtime fails with no output.
    await writeFile(join(macBin, "stat"), "#!/bin/sh\nexit 1\n");

    const { stderr } = await runMac();
    expect(stderr).not.toContain("integer expression expected");
    expect(stderr).not.toContain("unbound variable");
    const result = await readLiveBlock();
    expect(result).not.toContain("stale live block");
    expect(result).toContain("A reflection about macOS");
  });

  it("uses no negative array subscripts (bash 3.2 rejects ${arr[-1]})", async () => {
    const src = await readFile(BUILD_CONTEXT_SH, "utf8");
    expect(src).not.toMatch(/\[-\d+\]/);
  });
});
