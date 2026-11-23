import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Only an unambiguous false value permits embedding or store mutations.
export function isEmbedDryRun(value) {
  if (value === undefined || value === "") return false;

  const trimmed = value.trim();
  const quote = trimmed[0];
  const token = (quote === '"' || quote === "'") && trimmed.endsWith(quote)
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  return !/^(?:false|no|off|0)$/i.test(token);
}

// An inline comment starts after a complete value and separating whitespace.
export function stripDryRunComment(value) {
  const match = value.trimStart().match(/^("[^"\\]*"|'[^']*'|[^	 "'#\\]+)[	 ]+#/);
  return match ? match[1] : value;
}

// A hook must decide before it advances a cursor or dispatches a model.
// Read the configuration as data. A later false cannot cancel a dry-run.
export function observationDryRun(env = process.env) {
  if (isEmbedDryRun(env.EMBED_DRY_RUN)) return true;
  const home = env.HOME || homedir();
  for (const file of [env.BRAIN_ENV_FILE, join(home, ".the-brain", ".env"), join(home, "io-data", ".env")]) {
    if (!file) continue;
    try {
      const text = readFileSync(file, "utf8");
      const values = text.matchAll(/^[\t \uFEFF]*(?:export[\t ]+)?EMBED_DRY_RUN[\t ]*=([^\r\n]*)/gm);
      for (const [, value] of values) {
        if (isEmbedDryRun(stripDryRunComment(value).trim())) return true;
      }
    } catch (error) {
      if (error.code !== "ENOENT") return true;
    }
  }
  return false;
}
