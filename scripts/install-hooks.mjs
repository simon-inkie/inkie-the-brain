#!/usr/bin/env node
/**
 * install-hooks: merge the-brain's four Claude Code hook entries into a
 * settings.json, idempotently, without clobbering anything else.
 *
 *   node scripts/install-hooks.mjs [--settings FILE] [--dist DIR] [--dry-run]
 *
 *   --settings FILE  target (default ~/.claude/settings.json); created if absent
 *   --dist DIR       built adapter (default <checkout>/dist/claude-code)
 *   --dry-run        report what would change, write nothing
 *
 * Exit codes: 0 ok (changed or already current), 1 bad arguments,
 *             2 the build output is missing, 3 settings.json is not usable
 *             (invalid JSON or an unexpected shape). Nothing is written on 3.
 *
 * The first time an existing file is changed, the original is kept beside it
 * as <file>.the-brain.bak. An existing backup is never overwritten.
 */
import {
  existsSync, mkdirSync, readFileSync, renameSync, copyFileSync,
  realpathSync, statSync, lstatSync, openSync, fchmodSync, writeFileSync, closeSync, unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const entry = resolve(process.argv[1] ?? fileURLToPath(import.meta.url));
const root = realpathSync(resolve(dirname(entry), ".."));
const allowExternalDist = true;

function fail(code, msg) {
  console.error(`install-hooks: ${msg}`);
  process.exit(code);
}

const argv = process.argv.slice(2);
let settingsPath = join(homedir(), ".claude", "settings.json");
let dist = join(root, "dist", "claude-code");
let dryRun = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--settings" || a === "--dist") {
    if (!argv[i + 1]) fail(1, `${a} needs a value`);
    if (a === "--settings") settingsPath = resolve(argv[++i]);
    else dist = resolve(argv[++i]);
  } else if (a === "--dry-run") dryRun = true;
  else fail(1, `unknown argument ${a}`);
}

// Write through a symlink (dotfile managers) instead of replacing it.
if (existsSync(settingsPath)) settingsPath = realpathSync(settingsPath);

const distPath = relative(root, dist);
if (isAbsolute(distPath) || distPath === ".." || distPath.startsWith(`..${sep}`)) {
  if (!allowExternalDist) fail(2, `adapter must be inside the package: ${dist}`);
  // A source checkout may explicitly select another installation. Resolve the
  // chosen parent once, including system aliases such as /var on macOS.
  try {
    dist = join(realpathSync(dirname(dist)), basename(dist));
  } catch {
    fail(2, `adapter directory missing or invalid: ${dist}`);
  }
}

function requireLocalFile(path) {
  try {
    if (lstatSync(path).isFile() && realpathSync(path) === path) return path;
  } catch {
    // Missing and unreadable files use the same prerequisite diagnostic.
  }
  fail(2, `${path} not found or invalid; run pnpm build or reinstall the package`);
}

requireLocalFile(join(root, "scripts/install-hooks.mjs"));
const mergeHelper = requireLocalFile(join(root, "scripts/lib/merge-hooks.mjs"));
const { mergeHooks, HOOK_SPECS, SettingsShapeError } = await import(pathToFileURL(mergeHelper));
const binDir = join(dist, "bin");
for (const spec of HOOK_SPECS) requireLocalFile(join(binDir, spec.script));

let settings = {};
let existed = false;
let original = "";
if (existsSync(settingsPath)) {
  existed = true;
  original = readFileSync(settingsPath, "utf8");
  if (original.trim() !== "") {
    try {
      settings = JSON.parse(original);
    } catch (e) {
      fail(3, `${settingsPath} is not valid JSON (${e.message}); left untouched`);
    }
  }
}

let results;
try {
  results = mergeHooks(settings, binDir);
} catch (e) {
  if (e instanceof SettingsShapeError) fail(3, `${settingsPath}: ${e.message}; left untouched`);
  throw e;
}

for (const r of results) {
  console.log(`  ${r.event}${r.matcher ? ` (${r.matcher})` : ""}: ${r.status}`);
}

const changed = results.some((r) => r.status !== "unchanged");
if (!changed) {
  console.log(`install-hooks: ${settingsPath} already current`);
} else if (dryRun) {
  console.log(`install-hooks: dry run, ${settingsPath} not written`);
} else {
  mkdirSync(dirname(settingsPath), { recursive: true });
  const backup = `${settingsPath}.the-brain.bak`;
  if (existed && original.trim() !== "" && !existsSync(backup)) copyFileSync(settingsPath, backup);
  const tmp = `${settingsPath}.the-brain.tmp`;
  // Create the temp file exclusively with mode 0600 BEFORE any content is
  // written, so the contents are never readable by other users (a 600 settings
  // file must not pass through 644 under umask 022). The final permissions are
  // applied after the write, still before the rename. A temp file left by a
  // crashed run is removed first; "wx" refuses to reuse or follow anything
  // that appears at that path in the meantime.
  const finalMode = existed
    ? statSync(settingsPath).mode & 0o777
    : 0o666 & ~process.umask();
  try {
    unlinkSync(tmp);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(settings, null, 2) + "\n"); // loops on short writes
    fchmodSync(fd, finalMode);
  } catch (e) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, settingsPath);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
  console.log(`install-hooks: wrote ${settingsPath}`);
}
