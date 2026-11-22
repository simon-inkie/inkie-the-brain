#!/usr/bin/env node
// Build relocatable CLI, watcher and adapter packages from public inputs.
import { build } from "esbuild";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCores, CORE_CAP } from "./core-guard.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "dist");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const external = Object.keys(pkg.dependencies);
const OPENCLAW = "adapters/openclaw";
const CLAUDE = "adapters/claude-code";
const TOOLS = `${OPENCLAW}/hooks/memory-tools`;
const TEMPLATES = [
  "MEMORY.md", "OBSERVATION-PROMPT.md", "RECALL-INSTRUCTIONS.md", "live-state.json",
  "prompts/compress-era-cap.md", "prompts/compress-era-level-0.md", "prompts/compress-era-level-1.md",
  "prompts/compress-era-level-2.md", "prompts/compress-era-level-3.md", "skills/the-brain-setup.md",
];

function source(path) {
  const absolute = join(ROOT, path);
  if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile())
    throw new Error(`Expected a public regular file: ${path}`);
  return readFileSync(absolute);
}

function write(pack, path, contents, mode = 0o644) {
  const dest = join(pack, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, contents, { mode });
  chmodSync(dest, mode);
}

function copy(pack, path, dest = path, mode) {
  write(pack, dest, source(path), mode);
}

function edit(text, before, after, path) {
  if (!text.includes(before)) throw new Error(`Packaging input changed: ${path}`);
  return text.replaceAll(before, after);
}

function replaceSection(text, start, end, replacement, path) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  if (from === -1 || to === -1) throw new Error(`Packaging input changed: ${path}`);
  return text.slice(0, from) + replacement + text.slice(to);
}

function templates(pack) {
  for (const name of TEMPLATES) copy(pack, `templates/${name}`);
}

function manifest(pack, name, meta, extra = {}) {
  const used = new Set();
  for (const output of Object.values(meta.outputs)) {
    for (const entry of output.imports) {
      if (!entry.external || entry.path.startsWith("node:")) continue;
      const parts = entry.path.split("/");
      const dependency = parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
      if (Object.hasOwn(pkg.dependencies, dependency)) used.add(dependency);
    }
  }
  const dependencies = Object.fromEntries([...used].sort().map((name) => [name, pkg.dependencies[name]]));
  write(pack, "package.json", JSON.stringify({
    name, version: pkg.version, type: "module", engines: pkg.engines, license: pkg.license,
    ...extra, dependencies,
  }, null, 2) + "\n");
}

// Adapt only package resolution. The source dispatcher intentionally uses a
// nonliteral import for the adapter typecheck. Resolving it during bundling
// keeps the operator module lazy and removes any path back to the checkout.
function packageInput(path, text) {
  if (path === "core/indexer/workspace-plan.ts") {
    text = edit(text, "import(operatorModule)", "import('../../cli/workspace-index.js')", path);
    return text.replaceAll("    const operatorModule = '../../cli/workspace-index.js';\n", "");
  }
  if (path === `${CLAUDE}/src/observe-trigger.ts`) {
    return replaceSection(text, "function resolveToolsDir()", "function isDirectory(",
      'function resolveToolsDir() { return join(dirname(process.argv[1]), "memory-tools"); }\n\n', path);
  }
  if (path === `${OPENCLAW}/hooks/hooks/io-observer/handler.ts`) {
    return edit(text, "  process.env.BRAIN_TOOLS_DIR ??\n", "", path);
  }
  if (path === `${CLAUDE}/src/on-pre-compact.ts`) {
    text = replaceSection(text, "/**\n * Locate a the-brain checkout", "async function readStdin()",
      `function resolveBrainRoot() {
  const root = dirname(fileURLToPath(import.meta.url));
  return existsSync(join(root, "cli", "index.js")) ? root : null;
}

`, path);
    text = replaceSection(text, "  // Index the current agent", "  const agentName", "", path);
    return edit(text, '"node",\n          ["--import", "tsx/esm", "cli/index.ts", "index-messages", "--agent", agentName]',
      'process.execPath,\n          [join(brainRoot, "cli", "index.js"), "index-messages", "--agent", agentName]', path);
  }
  return text;
}

const packagedPaths = {
  name: "packaged-paths",
  setup(builder) {
    builder.onLoad({ filter: /\/(workspace-plan|observe-trigger|on-pre-compact|io-observer\/handler)\.ts$/ }, ({ path }) => {
      const input = relative(ROOT, path);
      return { contents: packageInput(input, source(input).toString()), loader: "ts", resolveDir: dirname(path) };
    });
  },
};

async function bundle(pack, entries, split = false) {
  const result = await build({
    absWorkingDir: ROOT, entryPoints: entries, outdir: pack, chunkNames: "chunks/[name]-[hash]",
    bundle: true, splitting: split, platform: "node", format: "esm", target: "node22",
    external, metafile: true, plugins: [packagedPaths], logLevel: "warning",
  });
  for (const path of Object.keys(result.metafile.outputs)) chmodSync(join(ROOT, path), 0o644);
  return result.metafile;
}

function memoryTools(pack) {
  for (const name of ["_log.sh", "_model.sh", "build-context.sh", "compress-era.sh", "observe.sh", "reflect.sh"]) {
    const path = `${TOOLS}/${name}`;
    let text = source(path).toString();
    if (name === "observe.sh" || name === "reflect.sh") {
      text = replaceSection(text, "# Locate a the-brain checkout", "# Auto-index",
        'BRAIN_CLI="$SCRIPT_DIR/../cli/index.js"\n\n', path);
      text = edit(text, '[ -n "$BRAIN_CHECKOUT" ]', '[ -f "$BRAIN_CLI" ] && [ ! -L "$BRAIN_CLI" ]', path);
      text = edit(text, 'cd "$BRAIN_CHECKOUT" && npx tsx cli/index.ts', 'node "$BRAIN_CLI"', path);
    }
    write(pack, `memory-tools/${name}`, text, name === "_log.sh" ? 0o644 : 0o755);
  }
}

// Keep the legacy fail-open hook output if a required local handler is absent.
function claudeWrapper(pack, name) {
  const output = name === "user-prompt-submit"
    ? '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":""}}'
    : '{"suppressOutput":true}';
  write(pack, `bin/${name}.sh`, `#!/usr/bin/env bash
set -u
CLAUDE_PLUGIN_ROOT="$(cd -P "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)" || exit 2
export CLAUDE_PLUGIN_ROOT
HANDLER="$CLAUDE_PLUGIN_ROOT/${name}.js"
if [ -f "$HANDLER" ] && [ ! -L "$HANDLER" ]; then
    exec node "$HANDLER"
fi
printf '%s\\n' "the-brain: missing or invalid $HANDLER. Reinstall the Claude package." >&2
printf '%s\\n' '${output}'
`, 0o755);
}

const coreViolations = checkCores();
if (coreViolations.length) {
  for (const { agent, bytes } of coreViolations)
    console.error(`[build] CORE GUARD FAIL: ~/agents/${agent}/CORE.md assembled ${bytes} bytes > ${CORE_CAP} byte cap`);
  process.exit(1);
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST);

const cli = { "cli/index": "cli/index.ts" };
const app = await bundle(DIST, { ...cli, "daemon/watcher": "daemon/watcher.ts" }, true);
templates(DIST);
for (const path of ["bin/the-brain", "scripts/install.sh", "scripts/install-global.sh", "scripts/install-watcher.sh"]) {
  write(DIST, path, edit(source(path).toString(), 'APP_ROOT="$ROOT/dist"', 'APP_ROOT="$ROOT"', path), 0o755);
}
for (const path of ["scripts/index-all.sh", "scripts/install-hooks.mjs"])
  copy(DIST, path, path, 0o755);
for (const path of ["scripts/lib/merge-hooks.mjs", "scripts/lib/render-unit.sh", "scripts/the-brain-watcher.service", "LICENSE", "README.md"])
  copy(DIST, path);
const health = "scripts/health-check.sh";
write(DIST, health, edit(source(health).toString(),
  '  cd "$BRAIN_ROOT" || exit 1\n  TSX_DISABLE_CACHE=1 exec node --import tsx cli/index.ts health "$@"',
  '  exec "$BRAIN_ROOT/bin/the-brain" health "$@"', health), 0o755);
manifest(DIST, pkg.name, app, {
  description: pkg.description, repository: pkg.repository, homepage: pkg.homepage, bugs: pkg.bugs,
  bin: { "the-brain": "./bin/the-brain" },
  files: ["bin", "cli", "daemon", "chunks", "templates", "scripts", "claude-code"],
});

const plugin = join(DIST, "plugin");
const pluginMeta = await bundle(plugin, { "src/index": `${OPENCLAW}/plugin/src/index.ts` });
copy(plugin, `${OPENCLAW}/plugin/openclaw.plugin.json`, "openclaw.plugin.json");
manifest(plugin, "the-brain-openclaw-plugin", pluginMeta, {
  main: "src/index.js", openclaw: { extensions: ["./src/index.js"] },
});

const hooks = join(DIST, "hooks");
const hookNames = ["io-observer", "io-message-indexer", "io-media-filer"];
const hookMeta = await bundle(hooks, {
  ...cli,
  ...Object.fromEntries(hookNames.map((name) => [`hooks/${name}/handler`, `${OPENCLAW}/hooks/hooks/${name}/handler.ts`])),
}, true);
for (const name of hookNames) copy(hooks, `${OPENCLAW}/hooks/hooks/${name}/HOOK.md`, `hooks/${name}/HOOK.md`);
copy(hooks, `${OPENCLAW}/hooks/hooks/io-observer/SPEC.md`, "hooks/io-observer/SPEC.md");
memoryTools(hooks);
manifest(hooks, "the-brain-openclaw-hooks", hookMeta, { openclaw: { hooks: hookNames.map((name) => `./hooks/${name}`) } });

const claude = join(DIST, "claude-code");
const handlers = ["user-prompt-submit", "on-stop", "on-pre-compact"];
const claudeMeta = await bundle(claude, {
  ...cli,
  ...Object.fromEntries(handlers.map((name) => [name, `${CLAUDE}/src/${name}.ts`])),
}, true);
for (const name of handlers) claudeWrapper(claude, name);
memoryTools(claude);
for (const path of [".claude-plugin/plugin.json", "hooks/hooks.json"])
  copy(claude, `${CLAUDE}/${path}`, path);
for (const path of ["hooks/persona-inject.sh", "hooks/workspace-paths.sh", "hooks/context-statusline.cjs"])
  copy(claude, `${CLAUDE}/${path}`, path, 0o755);
const obsInject = `${CLAUDE}/hooks/obs-inject.sh`;
write(claude, "hooks/obs-inject.sh", replaceSection(source(obsInject).toString(),
  "# Locate build-context.sh", "# --cached", `HOOK_DIR="$(cd -P "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
BUILD_CONTEXT="$HOOK_DIR/../memory-tools/build-context.sh"
if [ ! -x "$BUILD_CONTEXT" ] || [ -L "$BUILD_CONTEXT" ]; then
  echo "the-brain: missing or invalid $BUILD_CONTEXT. Reinstall the Claude package." >&2
  emit_empty
fi

`, obsInject), 0o755);
manifest(claude, "the-brain-claude-code", claudeMeta);

for (const pack of [plugin, hooks, claude]) {
  templates(pack);
  copy(pack, `${TOOLS}/workspace-render.sh`, "memory-tools/workspace-render.sh", 0o755);
  await bundle(pack, { "workspace-foundation": "cli/workspace-foundation.ts" });
}

console.log("[build] CLI, watcher, OpenClaw and Claude Code packages built in dist/");
