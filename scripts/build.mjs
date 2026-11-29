#!/usr/bin/env node
// Build relocatable CLI, watcher and adapter packages from public inputs.
import { build } from "esbuild";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCores, CORE_CAP } from "./core-guard.mjs";
import { pinPackageImports } from "./package-imports.mjs";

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
    text = replaceSection(text, "function resolveToolsDir()", "function isDirectory(",
      `const packagedToolsDir = join(dirname(resolve(process.argv[1])), "memory-tools");
function resolveToolsDir() { return packagedToolsDir; }

`, path);
    text = edit(text, 'mkdirSync, statSync', 'mkdirSync, statSync, lstatSync, realpathSync', path);
    text = replaceSection(text, '  if (!existsSync(observeSh)) {', '  const traceId =', '', path);
    return edit(text, '    const child = spawn("bash", [observeSh], {', `    if (!lstatSync(observeSh).isFile() || realpathSync(observeSh) !== observeSh) {
      return { fired: false, reason: "unexpected package path " + observeSh };
    }
    const child = spawn("bash", [observeSh], {`, path);
  }
  if (path === `${OPENCLAW}/hooks/hooks/io-observer/handler.ts`) {
    text = edit(text, "  process.env.BRAIN_TOOLS_DIR ??\n", "", path);
    text = edit(text, '  const child = execFile("bash", [helper],', `  try {
    assertPackagePaths(fileURLToPath(new URL("../../", import.meta.url)), true);
    if (!lstatSync(helper).isFile() || realpathSync(helper) !== helper) {
      throw new Error("unexpected package path " + helper);
    }
  } catch (error) {
    callback(error as Error, "", "");
    return;
  }
  const child = execFile("bash", [helper],`, path);
    return edit(text, 'import { execFile, type ExecFileOptions } from "child_process";',
      `import { execFile, type ExecFileOptions } from "child_process";
import { lstatSync, realpathSync } from "node:fs";
declare function assertPackagePaths(root: string, revalidateRoot?: boolean): void;`, path);
  }
  if (path === `${OPENCLAW}/hooks/hooks/io-message-indexer/handler.ts`) {
    return edit(text, "async function getMessageStore() {", `import { fileURLToPath } from "node:url";

declare function assertPackagePaths(root: string, revalidateRoot?: boolean): void;
async function getMessageStore() {
  assertPackagePaths(fileURLToPath(new URL("../../", import.meta.url)), true);`, path);
  }
  if (path === `${CLAUDE}/src/on-pre-compact.ts`) {
    text = replaceSection(text, "/**\n * Locate a the-brain checkout", "async function readStdin()",
      `function resolveBrainRoot() {
  const root = dirname(fileURLToPath(import.meta.url));
  const cli = join(root, "cli", "index.js");
  try {
    return lstatSync(cli).isFile() && realpathSync(cli) === cli ? root : null;
  } catch {
    return null;
  }
}

`, path);
    text = edit(text, "  existsSync,", "  existsSync,\n  lstatSync,\n  realpathSync,", path);
    text = replaceSection(text, "  // Index the current agent", "  const agentName", "", path);
    text = edit(text, '        const child = spawn(', `        const packagedCli = join(brainRoot, "cli", "index.js");
        if (!lstatSync(packagedCli).isFile() || realpathSync(packagedCli) !== packagedCli) {
          throw new Error("unexpected package path " + packagedCli);
        }
        const child = spawn(`, path);
    return edit(text, '"node",\n          ["--import", "tsx/esm", "cli/index.ts", "index-messages", "--agent", agentName]',
      'process.execPath,\n          [packagedCli, "index-messages", "--agent", agentName]', path);
  }
  return text;
}

const packagedPaths = {
  name: "packaged-paths",
  setup(builder) {
    builder.onLoad({ filter: /\/(workspace-plan|observe-trigger|on-pre-compact|(?:io-observer|io-message-indexer)\/handler)\.ts$/ }, ({ path }) => {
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

// Validate the same build-owned paths at the shell and ESM boundaries. Check
// directories before their descendants so a linked directory is never walked.
function packagePaths(dir, excluded = [], prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (excluded.includes(entry.name)) return [];
    const path = prefix + entry.name;
    return entry.isDirectory()
      ? [path + "/", ...packagePaths(join(dir, entry.name), [], path + "/")]
      : [path];
  });
}

function packageEntries(pack, meta) {
  return Object.entries(meta.outputs)
    .filter(([, output]) => output.entryPoint)
    .map(([path, output]) => [relative(pack, join(ROOT, path)), output.exports]);
}

function guardedEntries(pack, meta) {
  const entries = packageEntries(pack, meta);
  for (const [path] of entries) {
    renameSync(join(pack, path), join(pack, path + ".bundle.js"));
  }
  return entries;
}

function guardPackage(pack, entries, { excluded = [], synchronous = false, forwardQuery = false } = {}) {
  const paths = [...new Set([...packagePaths(pack, excluded), ...entries.map(([path]) => path)])];
  const pathCheck = `import { lstatSync as packageLstat, realpathSync as packageRealpath } from "node:fs";
import { join as packageJoin, resolve as packageResolve } from "node:path";
function assertPackagePaths(root, revalidateRoot = false) {
  if (revalidateRoot && packageRealpath(root) !== packageResolve(root)) {
    throw new Error("the-brain: unexpected package root " + root);
  }
  for (const name of ${JSON.stringify(paths)}) {
    const directory = name.endsWith("/");
    const pathname = packageJoin(root, directory ? name.slice(0, -1) : name);
    const stat = packageLstat(pathname, { throwIfNoEntry: false });
    if (stat && !(directory ? stat.isDirectory() : stat.isFile())) {
      throw new Error("the-brain: unexpected package path " + pathname);
    }
  }
}
`;
  for (const [path, exports] of entries) {
    const up = "../".repeat(path.split("/").length - 1) || "./";
    const payload = "./" + basename(path) + ".bundle.js";
    const bindings = exports.map((name, index) => `const binding${index} = implementation[${JSON.stringify(name)}];`);
    const aliases = exports.map((name, index) => `binding${index} as ${name}`);
    const preflight = pathCheck + `import { fileURLToPath as packageFilePath } from "node:url";
import { dirname as packageDirname } from "node:path";
{
const entry = packageFilePath(import.meta.url);
const candidate = process.argv[1] && packageResolve(process.argv[1]);
const root = candidate?.endsWith("/" + ${JSON.stringify(path)}) && packageRealpath(candidate) === entry
  ? packageResolve(packageDirname(candidate), ${JSON.stringify(up)})
  : packageFilePath(new URL(${JSON.stringify(up)}, import.meta.url));
assertPackagePaths(root);
}
`;
    // OpenClaw's plugin loader uses synchronous jiti. The plugin is built as a
    // single bundle with no package-local static imports, so keep it synchronous.
    const queryMarker = forwardQuery ? "/* brain:forward-import-query */\n" : "";
    const implementation = synchronous ? readFileSync(join(pack, path), "utf8") :
      `${queryMarker}${exports.length ? "const implementation = " : ""}await import(${JSON.stringify(payload)});
${bindings.join("\n")}
${exports.length ? `export { ${aliases.join(", ")} };` : ""}
`;
    write(pack, path, preflight + implementation);
    if (forwardQuery && /^hooks\/io-(observer|message-indexer)\/handler\.js$/.test(path)) {
      // These hooks are long-lived. Their implementation rechecks the same
      // inventory immediately before a shell launch or the lazy store import.
      const bundle = path + ".bundle.js";
      write(pack, bundle, pathCheck + readFileSync(join(pack, bundle), "utf8"));
    }
  }

  // A sourced support file is checked at its caller. A tool entry computes its
  // root lexically before the physical chdir, so linked bin/scripts are visible.
  for (const path of paths) {
    const launcher = path === "bin/the-brain";
    if ((!path.endsWith(".sh") && !launcher) || path.startsWith("claude-code/") ||
        path.startsWith("scripts/lib/") || basename(path).startsWith("_")) continue;
    const absolute = join(pack, path);
    const text = readFileSync(absolute, "utf8");
    const expected = {
      "bin/the-brain": "built CLI missing or invalid",
      "scripts/install-watcher.sh": "built watcher missing or invalid",
      "hooks/workspace-paths.sh": "WORKSPACE_HELPER_MISSING",
      "memory-tools/workspace-render.sh": "WORKSPACE_HELPER_MISSING",
    }[path] ?? "package file invalid";
    const hookOutput = {
      "bin/user-prompt-submit.sh": '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":""}}',
      "bin/on-stop.sh": '{"suppressOutput":true}',
      "bin/on-pre-compact.sh": '{"suppressOutput":true}',
      "hooks/obs-inject.sh": '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":""}}',
    }[path];
    const shellPaths = paths.map((name) => `'${name}'`).join(" ");
    const preflight = `
# Generated package path check. Validate before reading or executing helpers.
brain_check_package() {
    local root="$1" member target
    if [ "\${2:-}" = recheck ] && [ "$(cd -P -- "$root" && pwd -P)" != "$root" ]; then
        printf '%s\n' "the-brain: ${expected}: unexpected package root $root" >&2
        return 2
    fi
    for member in ${shellPaths}; do
        target="$root/\${member%/}"
        if [ -L "$target" ] || { [ -e "$target" ] && {
            if [[ "$member" == */ ]]; then [ ! -d "$target" ]; else [ ! -f "$target" ]; fi
        }; }; then
            printf '%s\n' "the-brain: ${expected}: unexpected package path $target" >&2
            return 2
        fi
    done
}
brain_check_child() {
    local target="$1" parent="\${1%/*}"
    brain_check_package "$brain_package_root" recheck || return 2
    if [ ! -f "$target" ] || [ -L "$target" ] ||
        [ "$(cd -P -- "$parent" && pwd -P)" != "$parent" ]; then
        printf '%s\n' "the-brain: unexpected package path $target" >&2
        return 2
    fi
}
readonly -f brain_check_package brain_check_child
`;
    const refuse = hookOutput ? `{ printf '%s\n' '${hookOutput}'; exit 0; }` : "exit 2";
    // dirname is applied lexically before cd -P. Walking physical "bin/.." would
    // let a substituted bin directory choose its own package root.
    const ancestors = Array.from({ length: path.split("/").length })
      .reduce((value) => `$(dirname "${value}")`, '${BASH_SOURCE[0]}');
    const startup = launcher
      ? 'brain_check_package "$ROOT" || exit 2'
      : `brain_package_root="$(cd -P "${ancestors}" && pwd -P)" || exit 2
readonly brain_package_root
brain_check_package "$brain_package_root" || ${refuse}`;
    const deferWatcherCheck = path === "scripts/install-watcher.sh";
    let guarded = launcher
      ? edit(text, 'exec node "$ENTRY" "$@"', startup + '\nexec node "$ENTRY" "$@"', path)
      : deferWatcherCheck
        ? edit(text, "for helper in lib/render-unit.sh", startup + "\nfor helper in lib/render-unit.sh", path)
        : text;
    if (deferWatcherCheck) {
      guarded = edit(guarded, 'source "$SELF_DIR/lib/render-unit.sh"',
        'brain_check_child "$brain_package_root/scripts/lib/render-unit.sh" || exit 2\nsource "$brain_package_root/scripts/lib/render-unit.sh"', path);
      guarded = edit(guarded, 'NEW="$(render_unit "$SELF_DIR/the-brain-watcher.service"',
        'brain_check_child "$brain_package_root/scripts/the-brain-watcher.service" || exit 2\nNEW="$(render_unit "$brain_package_root/scripts/the-brain-watcher.service"', path);
    }
    if (path === "scripts/install.sh") {
      guarded = edit(guarded, 'node "$ROOT/scripts/install-hooks.mjs"',
        'brain_check_child "$brain_package_root/scripts/install-hooks.mjs" || exit 2\nnode "$brain_package_root/scripts/install-hooks.mjs"', path);
      guarded = edit(guarded, '    "$ROOT/bin/the-brain" "${INIT_ARGS[@]}"',
        '    brain_check_child "$brain_package_root/bin/the-brain" || exit 2\n    "$brain_package_root/bin/the-brain" "${INIT_ARGS[@]}"', path);
    }
    if (path === "scripts/index-all.sh" || path === "scripts/health-check.sh") {
      const packageEntry = path === "scripts/index-all.sh" ? '$ROOT/bin/the-brain' : '$BRAIN_ROOT/bin/the-brain';
      guarded = edit(guarded, `exec "${packageEntry}"`,
        'brain_check_child "$brain_package_root/bin/the-brain" || exit 2\n    exec "$brain_package_root/bin/the-brain"', path);
    }
    if (/^bin\/(user-prompt-submit|on-stop|on-pre-compact)\.sh$/.test(path)) {
      guarded = edit(guarded, '    exec node "$HANDLER"',
        `    brain_check_child "$HANDLER" && brain_check_child "$HANDLER.bundle.js" || ${refuse}\n    exec node "$HANDLER"`, path);
    }
    if (path === "hooks/workspace-paths.sh" || path === "memory-tools/workspace-render.sh") {
      guarded = edit(guarded, 'foundation_helper="$foundation_dir/../workspace-foundation.js"',
        'readonly foundation_helper="$brain_package_root/workspace-foundation.js"', path);
      guarded = edit(guarded, 'exec node "$foundation_helper"',
        'brain_check_child "$foundation_helper" || exit 2\nexec node "$foundation_helper"', path);
    }
    // Preserve the installers' leading comment blocks, which provide --help.
    const body = guarded.search(/^[^#\s]/m);
    write(pack, path, guarded.slice(0, body) + preflight +
      (launcher || deferWatcherCheck ? "" : startup + "\n") + guarded.slice(body), 0o755);
  }
}

function memoryTools(pack) {
  copy(pack, "core/dry-run.mjs", "memory-tools/dry-run.mjs");
  copy(pack, `${TOOLS}/_era-state.mjs`, "memory-tools/_era-state.mjs");
  copy(pack, `${TOOLS}/_observation-file.mjs`, "memory-tools/_observation-file.mjs");
  const eraHelper = `${TOOLS}/_era-state.sh`;
  let eraCode = edit(source(eraHelper).toString(), 'ERA_HELPER="$SCRIPT_DIR/_era-state.mjs"',
    'readonly ERA_HELPER="$brain_package_root/memory-tools/_era-state.mjs"', eraHelper);
  eraCode = edit(eraCode, 'ERA_DEFAULTS="$SCRIPT_DIR/../../../../templates/live-state.json"',
    'readonly ERA_DEFAULTS="$brain_package_root/templates/live-state.json"', eraHelper);
  eraCode = edit(eraCode, '    node "$ERA_HELPER"',
    '    brain_check_child "$ERA_HELPER" || return 2\n    node "$ERA_HELPER"', eraHelper);
  eraCode = edit(eraCode, '    cp "$ERA_DEFAULTS"',
    '    brain_check_child "$ERA_DEFAULTS" || return 2\n    cp "$ERA_DEFAULTS"', eraHelper);
  write(pack, "memory-tools/_era-state.sh", eraCode, 0o644);
  const helper = `${TOOLS}/_embed-env.sh`;
  let embedEnv = edit(source(helper).toString(), '$SCRIPT_DIR/../../../../core/dry-run.mjs',
    '$brain_package_root/memory-tools/dry-run.mjs', helper);
  embedEnv = edit(embedEnv, 'if [ -f "$embed_parser" ]',
    'if brain_check_child "$embed_parser" && [ -f "$embed_parser" ]', helper);
  write(pack, "memory-tools/_embed-env.sh", embedEnv, 0o644);
  for (const name of ["_log.sh", "_model.sh", "build-context.sh", "compress-era.sh", "observe.sh", "reflect.sh"]) {
    const path = `${TOOLS}/${name}`;
    let text = source(path).toString();
    for (const helper of ["_log.sh", "_model.sh", "_embed-env.sh", "_era-state.sh"]) {
      const load = `source "$SCRIPT_DIR/${helper}"`;
      if (text.includes(load)) {
        const target = `"$brain_package_root/memory-tools/${helper}"`;
        text = edit(text, load, `brain_check_child ${target} || exit 2\nsource ${target}`, path);
      }
    }
    if (name === "build-context.sh") {
      text = edit(text, 'COMPRESS_ERA="$SCRIPT_DIR/compress-era.sh"',
        'readonly COMPRESS_ERA="$brain_package_root/memory-tools/compress-era.sh"', path);
      text = edit(text, '    "$COMPRESS_ERA" "$@"',
        '    brain_check_child "$COMPRESS_ERA" || return 2\n    "$COMPRESS_ERA" "$@"', path);
    }
    if (name === "observe.sh" || name === "reflect.sh") {
      const children = `readonly brain_build_context="$brain_package_root/memory-tools/build-context.sh"
readonly brain_index_cli="$brain_package_root/cli/index.js"
readonly brain_reflect="$brain_package_root/memory-tools/reflect.sh"
`;
      text = edit(text, 'set -e\n', 'set -e\n' + children, path);
      text = replaceSection(text, "# Locate a the-brain checkout", "# Auto-index", '', path);
      text = edit(text, '[ -n "$BRAIN_CHECKOUT" ]', '[ -f "$brain_index_cli" ]', path);
      text = edit(text, 'cd "$BRAIN_CHECKOUT" && npx tsx cli/index.ts',
        'brain_check_child "$brain_index_cli" && node "$brain_index_cli"', path);
      text = edit(text, 'bash "$SCRIPT_DIR/build-context.sh"',
        'brain_check_child "$brain_build_context" || exit 2\nbash "$brain_build_context"', path);
      if (name === "observe.sh") {
        text = edit(text, 'OBSERVATION_HELPER="$SCRIPT_DIR/_observation-file.mjs"',
          'readonly OBSERVATION_HELPER="$brain_package_root/memory-tools/_observation-file.mjs"\nbrain_check_child "$OBSERVATION_HELPER" || exit 2', path);
        text = edit(text, 'OBS_CHARS="$(node', 'brain_check_child "$OBSERVATION_HELPER" || exit 2\nOBS_CHARS="$(node', path);
        text = edit(text, 'exec bash "$SCRIPT_DIR/reflect.sh"',
          'brain_check_child "$brain_reflect" || exit 2\n        exec bash "$brain_reflect"', path);
      }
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
if [ -f "$HANDLER" ] && [ ! -L "$HANDLER" ] &&
    [ -f "$HANDLER.bundle.js" ] && [ ! -L "$HANDLER.bundle.js" ]; then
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
await bundle(DIST, { "scripts/watcher-env": "scripts/watcher-env.ts" });
templates(DIST);
for (const path of ["bin/the-brain", "scripts/install.sh", "scripts/install-global.sh", "scripts/install-watcher.sh"]) {
  write(DIST, path, edit(source(path).toString(), 'APP_ROOT="$ROOT/dist"', 'APP_ROOT="$ROOT"', path), 0o755);
}
copy(DIST, "scripts/index-all.sh", "scripts/index-all.sh", 0o755);
const hooksInstaller = "scripts/install-hooks.mjs";
let hooksInstallerCode = source(hooksInstaller).toString();
hooksInstallerCode = edit(hooksInstallerCode, "const allowExternalDist = true;", "const allowExternalDist = false;", hooksInstaller);
hooksInstallerCode = edit(hooksInstallerCode, 'join(root, "dist", "claude-code")', 'join(root, "claude-code")', hooksInstaller);
hooksInstallerCode = edit(hooksInstallerCode, "<checkout>/dist/claude-code", "<package>/claude-code", hooksInstaller);
hooksInstallerCode = edit(hooksInstallerCode, 'const mergeHelper = requireLocalFile(join(root, "scripts/lib/merge-hooks.mjs"));',
  'requireLocalFile(join(root, "scripts/lib/merge-hooks.mjs"));', hooksInstaller);
hooksInstallerCode = edit(hooksInstallerCode, 'import(pathToFileURL(mergeHelper))',
  'import("./lib/merge-hooks.mjs")', hooksInstaller);
hooksInstallerCode = edit(hooksInstallerCode, 'fileURLToPath, pathToFileURL', 'fileURLToPath', hooksInstaller);
write(DIST, hooksInstaller, hooksInstallerCode, 0o755);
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
  main: "src/index.js", engines: { ...pkg.engines, node: ">=22.19.0" }, openclaw: { extensions: ["./src/index.js"] },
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
const claudeManifest = ".claude-plugin/plugin.json";
const claudeMetadata = JSON.parse(source(`${CLAUDE}/${claudeManifest}`));
write(claude, claudeManifest, JSON.stringify({ ...claudeMetadata, version: pkg.version }, null, 2) + "\n");
copy(claude, `${CLAUDE}/hooks/hooks.json`, "hooks/hooks.json");
for (const path of ["hooks/persona-inject.sh", "hooks/workspace-paths.sh", "hooks/context-statusline.cjs"])
  copy(claude, `${CLAUDE}/${path}`, path, 0o755);
const obsInject = `${CLAUDE}/hooks/obs-inject.sh`;
let installedObsInject = replaceSection(source(obsInject).toString(),
  "# Locate build-context.sh", "set +a", `readonly BUILD_CONTEXT="$brain_package_root/memory-tools/build-context.sh"

`, obsInject);
installedObsInject = edit(installedObsInject, 'OBS="$(MEMORY_DIR=', 'brain_check_child "$BUILD_CONTEXT" || emit_empty\nOBS="$(MEMORY_DIR=', obsInject);
write(claude, "hooks/obs-inject.sh", installedObsInject, 0o755);
manifest(claude, "the-brain-claude-code", claudeMeta);

for (const pack of [plugin, hooks, claude]) {
  copy(pack, "LICENSE");
  templates(pack);
  copy(pack, `${TOOLS}/workspace-render.sh`, "memory-tools/workspace-render.sh", 0o755);
  await bundle(pack, { "workspace-foundation": "cli/workspace-foundation.ts" });
}

guardPackage(claude, guardedEntries(claude, claudeMeta));
guardPackage(hooks, guardedEntries(hooks, hookMeta), { forwardQuery: true });
guardPackage(plugin, packageEntries(plugin, pluginMeta), { synchronous: true });
guardPackage(DIST, guardedEntries(DIST, app), { excluded: ["plugin", "hooks"] });

const imports = pinPackageImports(DIST, external);
console.log(`[build] Pinned ${imports.pinned} package-relative dynamic imports and checked ${imports.external} external literals.`);
console.log("[build] CLI, watcher, OpenClaw and Claude Code packages built in dist/");
