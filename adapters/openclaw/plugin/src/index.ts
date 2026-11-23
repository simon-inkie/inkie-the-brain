/**
 * the-brain — OpenClaw context engine plugin adapter.
 *
 * Thin wrapper over core/context-engine. Registers a ContextEngine that bounds
 * per-turn message history via intelligent slicing.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TheBrainEngine, parseConfig } from "../../../../core/context-engine/index.js";

export { TheBrainEngine, sliceRecent, approxChars, readInjectedMemoryBlock, parseConfig, DEFAULT_CONFIG } from "../../../../core/context-engine/index.js";
export type { TheBrainConfig } from "../../../../core/context-engine/index.js";

export default definePluginEntry({
  id: "the-brain",
  name: "The Brain",
  description: "Context engine — bounds per-turn message history via intelligent slicing.",

  register(api) {
    const pluginConfig = api.pluginConfig as Record<string, unknown> | undefined;

    // Cast to satisfy SDK's ContextEngine type — our local Message types are
    // structurally compatible at runtime but TypeScript can't prove it across
    // the package boundary (SDK uses @mariozechner/pi-ai types which aren't
    // in the exports map). Duck typing handles this at runtime.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api.registerContextEngine("the-brain", (() => {
      const home = homedir();
      const workspaceSelected = Boolean(process.env.WORKSPACE_ROOT?.trim());
      const cfg = workspaceSelected
        ? parseConfig(pluginConfig, home)
        : parseConfig(pluginConfig, home, openClawLegacyMemoryPaths(home));
      if (workspaceSelected) cfg.memoryRoot = "";
      return new TheBrainEngine(cfg);
    }) as any);
  },
});

function openClawLegacyMemoryPaths(home: string) {
  const workspaceDir = resolve(process.env.WORKSPACE_DIR ?? join(home, ".openclaw", "workspace"));
  const memoryRoot = resolve(workspaceDir, process.env.MEMORY_DIR || "memory");
  return { workspaceDir, memoryRoot };
}
