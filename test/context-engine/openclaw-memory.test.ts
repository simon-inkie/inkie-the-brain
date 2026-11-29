import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TheBrainEngine } from "../../core/context-engine/engine.js";

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn(() => ({ stdin: undefined })) }));
vi.mock("child_process", () => ({ execFile }));

let home: string;
let workspace: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "brain-openclaw-context-"));
  workspace = join(home, "openclaw-workspace");
  vi.stubEnv("HOME", home);
  vi.stubEnv("WORKSPACE_DIR", workspace);
  vi.stubEnv("WORKSPACE_ROOT", undefined);
  vi.stubEnv("MEMORY_DIR", undefined);
  execFile.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await rm(home, { recursive: true, force: true });
});

async function writeGenerated(memoryDir: string): Promise<void> {
  await mkdir(memoryDir, { recursive: true });
  await writeFile(join(memoryDir, ".brain-live.md"),
    "<!-- IO_LIVE_START -->\nGenerated OpenClaw context\n<!-- IO_LIVE_END -->\n");
}

async function registeredEngine(pluginConfig?: Record<string, unknown>): Promise<TheBrainEngine> {
  const { default: plugin } = await import("../../adapters/openclaw/plugin/src/index.js");
  const registerContextEngine = vi.fn<(name: string, make: () => TheBrainEngine) => void>();
  plugin.register({ pluginConfig, registerContextEngine } as unknown as Parameters<typeof plugin.register>[0]);
  expect(registerContextEngine).toHaveBeenCalledOnce();
  const [name, make] = registerContextEngine.mock.calls[0];
  expect(name).toBe("the-brain");
  return make();
}

describe("OpenClaw memory wiring", () => {
  it.each([undefined, "custom-memory"])("shares the legacy generated path with io-observer (%s)", async (memoryOverride) => {
    vi.stubEnv("MEMORY_DIR", memoryOverride);
    const memoryDir = join(workspace, memoryOverride ?? "memory");
    await writeGenerated(memoryDir);
    await writeFile(join(workspace, "MEMORY.md"), "Authored native memory\n");
    await mkdir(join(workspace, "memory"), { recursive: true });
    await writeFile(join(workspace, "memory", "observer-buffer.json"), JSON.stringify([
      { role: "user", content: "Synthetic migration message", timestamp: 0 },
    ]));

    await import("../../adapters/openclaw/hooks/hooks/io-observer/handler.js");
    expect(execFile).toHaveBeenCalledOnce();
    expect(execFile).toHaveBeenCalledWith("bash", expect.arrayContaining([expect.stringMatching(/observe\.sh$/)]),
      expect.objectContaining({ cwd: workspace, env: expect.objectContaining({ MEMORY_DIR: memoryDir }) }), expect.any(Function));

    const engine = await registeredEngine();
    const result = await engine.assemble({ sessionId: "synthetic", messages: [] });
    expect(result.systemPromptAddition).toBe("Generated OpenClaw context");
  });

  it("retains the configured legacy fallback in file mode", async () => {
    const memoryFile = join(home, "custom.md");
    await writeFile(memoryFile, "Configured fallback\n");
    const engine = await registeredEngine({ memoryBlockSource: "file", memoryFile });
    const result = await engine.assemble({ sessionId: "synthetic", messages: [] });
    expect(result.systemPromptAddition).toBe("Configured fallback\n");
  });

  it("does not add a legacy generated read to workspace mode", async () => {
    vi.stubEnv("WORKSPACE_ROOT", join(home, "foundation-workspace"));
    const memoryRoot = join(workspace, "memory");
    await writeGenerated(memoryRoot);
    const engine = await registeredEngine({ memoryRoot });
    const result = await engine.assemble({ sessionId: "synthetic", messages: [] });
    expect(result.systemPromptAddition).toBeUndefined();
  });
});
