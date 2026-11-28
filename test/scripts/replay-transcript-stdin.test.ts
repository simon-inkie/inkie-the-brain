import { spawnSync } from "child_process";
import { writeFileSync } from "fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("child_process", () => ({ spawnSync: vi.fn(() => ({ status: 0 })) }));
vi.mock("fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("fs")>(),
  writeFileSync: vi.fn(),
}));

it("streams each replay chunk to the observer without writing a transcript file", async () => {
  const temp = await mkdtemp(join(tmpdir(), "brain-replay-stdin-"));
  const originalArgv = process.argv;
  const transcript = join(temp, "transcript.jsonl");
  const memory = join(temp, "memory");
  try {
    const lines = [
      { role: "user", content: "Synthetic replay request.", timestamp: "2026-01-01T12:00:00Z" },
      { role: "assistant", content: "Synthetic replay reply.", timestamp: "2026-01-01T12:01:00Z" },
    ].map(({ role, content, timestamp }) => JSON.stringify({
      type: role, timestamp, message: { role, content },
    }));
    await writeFile(transcript, lines.join("\n") + "\n");
    process.argv = [process.execPath, "replay-transcript.ts", "--transcript", transcript,
      "--memory", memory, "--chunk-messages", "1"];
    vi.stubEnv("WORKSPACE_ROOT", undefined);

    await import("../../scripts/replay-transcript.js");

    expect(writeFileSync).not.toHaveBeenCalled();
    expect(spawnSync).toHaveBeenCalledTimes(2);
    for (const [index, input] of [
      "[12:00] User: Synthetic replay request.",
      "[12:01] Assistant: Synthetic replay reply.",
    ].entries()) {
      expect(spawnSync).toHaveBeenNthCalledWith(index + 1, "bash",
        [expect.stringMatching(/memory-tools[\\/]observe\.sh$/)],
        expect.objectContaining({
          input,
          env: expect.objectContaining({ MEMORY_DIR: memory }),
          stdio: ["pipe", "inherit", "inherit"],
        }));
    }
  } finally {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});
