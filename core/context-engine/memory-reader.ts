/**
 * Memory block reader for The Brain context engine.
 *
 * Three modes controlled by `memoryBlockSource`:
 * - "memory-core": reads Brain's generated block while OpenClaw handles MEMORY.md.
 * - "file": reads the generated block, with a legacy MEMORY.md fallback.
 * - "none": returns "" — no memory injection at all (debug mode).
 */

import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TheBrainConfig } from "./types.js";

const ANCHOR_START = "<!-- IO_LIVE_START -->";
const ANCHOR_END = "<!-- IO_LIVE_END -->";

/**
 * Extract the text between IO_LIVE_START and IO_LIVE_END anchors.
 * Returns the inner text (excluding the anchor lines themselves).
 * If anchors are missing, the caller chooses its fallback.
 */
function extractLiveBlock(content: string): string | undefined {
  const startIdx = content.indexOf(ANCHOR_START);
  const endIdx = content.indexOf(ANCHOR_END);

  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return undefined;
  }

  // Skip past the anchor-start line (find the next newline after it)
  const blockStart = content.indexOf("\n", startIdx);
  if (blockStart === -1) return "";

  return content.slice(blockStart + 1, endIdx).trim();
}

async function readGeneratedBlock(path: string): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
  if (!file) return undefined;

  try {
    if (!(await file.stat()).isFile()) return "";
    return extractAnchoredBlock(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

function extractAnchoredBlock(content: string): string {
  const markers = [...content.matchAll(/^<!-- IO_LIVE_(START|END) -->(?=\r?$)/gm)];
  if (markers.length !== 2 || markers[0][1] !== "START" || markers[1][1] !== "END") {
    return "";
  }
  return content.slice(markers[0].index + markers[0][0].length, markers[1].index).trim();
}

/** Format a bounded read of the silo's generated context for a workspace hook. */
export function workspaceInjectionBlock(content: string, maxChars: number): string {
  const block = extractAnchoredBlock(content);
  if (block.length <= maxChars) return block;
  const marker = "[...truncated from top]\n";
  if (maxChars <= marker.length) return block.slice(-maxChars);
  return marker + block.slice(-(maxChars - marker.length));
}

/**
 * Truncate from the TOP of the block, keeping the newest content.
 * Prepends a marker showing how much was cut.
 */
function truncateFromTop(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.length - maxChars;
  const kept = text.slice(cut);
  return `[...truncated ${cut} chars from top]\n${kept}`;
}

/**
 * Read the injected memory block based on the configured source mode.
 * Never throws — I/O errors become empty string + optional console warning.
 */
export async function readInjectedMemoryBlock(
  cfg: Pick<TheBrainConfig, "memoryBlockSource" | "memoryFile" | "maxInjectedChars" | "debug"> &
    Partial<Pick<TheBrainConfig, "memoryRoot">>,
  { legacyAnchorsOnly = false } = {},
): Promise<string> {
  if (cfg.memoryBlockSource === "none") return "";

  let path = cfg.memoryFile;
  try {
    if (cfg.memoryRoot) {
      path = join(cfg.memoryRoot, ".brain-live.md");
      const block = await readGeneratedBlock(path);
      if (block !== undefined) return truncateFromTop(block, cfg.maxInjectedChars);
    }
    if (cfg.memoryBlockSource === "memory-core") return "";

    path = cfg.memoryFile;
    const raw = await readFile(cfg.memoryFile, "utf8");
    const block = legacyAnchorsOnly ? extractAnchoredBlock(raw) : extractLiveBlock(raw) ?? raw;
    return truncateFromTop(block, cfg.maxInjectedChars);
  } catch (err) {
    if (cfg.debug) {
      console.warn(
        `[the-brain] memory-reader: failed to read ${path}: ${err instanceof Error ? err.message : err}`,
      );
    }
    return "";
  }
}
