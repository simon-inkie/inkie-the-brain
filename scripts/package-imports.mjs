// Bind bundled lazy imports after esbuild has chosen the final chunk names.
import { isBuiltin } from "node:module";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

function dynamicImports(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error(`Cannot parse packaged JavaScript: ${file}`);
  const imports = [];
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      imports.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return imports;
}

function modules(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = join(root, entry.name);
    if (entry.isDirectory()) return modules(file);
    return entry.isFile() && /\.(?:[cm]?js)$/.test(file) ? [file] : [];
  });
}

function externalSpecifier(specifier, dependencies) {
  if (isBuiltin(specifier)) return true;
  const parts = specifier.split("/");
  return dependencies.includes(parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/"));
}

const runtime = `
import { lstatSync as brainLazyStat, realpathSync as brainLazyRealpath } from "node:fs";
import { fileURLToPath as brainLazyPath, pathToFileURL as brainLazyURL } from "node:url";
function brainPinImport(specifier) {
  const target = brainLazyPath(new URL(specifier, import.meta.url));
  brainCheckImport(target);
  return target;
}
function brainCheckImport(target) {
  if (!brainLazyStat(target).isFile() || brainLazyRealpath(target) !== target) {
    throw new Error("the-brain: unexpected package path " + target);
  }
}
function brainPackageImport(target, query = "") {
  brainCheckImport(target);
  const url = brainLazyURL(target);
  url.search = query;
  return url.href;
}
`;

export function pinPackageImports(root, dependencies) {
  let pinned = 0;
  let external = 0;
  for (const file of modules(root)) {
    const source = readFileSync(file, "utf8");
    const bindings = new Map();
    const edits = [];
    for (const call of dynamicImports(file, source)) {
      const [arg] = call.arguments;
      if (call.arguments.length !== 1 || !ts.isStringLiteral(arg))
        throw new Error(`Unbound dynamic import in ${file}`);
      const specifier = arg.text;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        if (!externalSpecifier(specifier, dependencies)) throw new Error(`Unknown external import ${specifier} in ${file}`);
        external++;
        continue;
      }
      const target = resolve(dirname(file), specifier);
      if (relative(root, target).startsWith(".." + sep) || !lstatSync(target).isFile() || realpathSync(target) !== target)
        throw new Error(`Unconfined package import ${specifier} in ${file}`);
      if (!bindings.has(specifier)) bindings.set(specifier, `brainLazyTarget${bindings.size}`);
      const forwardQuery = source.includes("/* brain:forward-import-query */") ? ", new URL(import.meta.url).search" : "";
      const replacement = `brainPackageImport(${bindings.get(specifier)}${forwardQuery})`;
      edits.push([arg.getStart(), arg.end, replacement]);
      pinned++;
    }
    if (!edits.length) continue;
    let rewritten = source;
    for (const [start, end, replacement] of edits.reverse()) {
      rewritten = rewritten.slice(0, start) + replacement + rewritten.slice(end);
    }
    const declarations = [...bindings].map(([specifier, name]) =>
      `const ${name} = brainPinImport(${JSON.stringify(specifier)});\n`).join("");
    // If a bundled file has a hashbang, keep it as the first line.
    const offset = rewritten.startsWith("#!") ? rewritten.indexOf("\n") + 1 : 0;
    rewritten = rewritten.slice(0, offset) + runtime + declarations + rewritten.slice(offset);
    for (const call of dynamicImports(file, rewritten)) {
      const [arg] = call.arguments;
      if (ts.isStringLiteral(arg) && externalSpecifier(arg.text, dependencies)) continue;
      if (!ts.isCallExpression(arg) || arg.expression.getText() !== "brainPackageImport" ||
          ![...bindings.values()].includes(arg.arguments[0]?.getText())) {
        throw new Error(`Unpinned packaged dynamic import in ${file}`);
      }
    }
    writeFileSync(file, rewritten);
  }
  return { pinned, external };
}
