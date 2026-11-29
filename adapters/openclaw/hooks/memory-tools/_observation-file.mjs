import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function entry(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function checkDirectory(path, info) {
  const named = lstatSync(path);
  const held = lstatSync(".");
  if (!named.isDirectory() || named.dev !== info.dev || named.ino !== info.ino ||
      held.dev !== info.dev || held.ino !== info.ino || process.cwd() !== path) {
    throw new Error("observation directory changed or is an alias");
  }
}

function enterObservations(memory, create) {
  process.chdir(memory);
  if (process.cwd() !== memory) throw new Error("observation memory root changed");
  if (create && !entry("observations")) {
    try { mkdirSync("observations", { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }

  const path = join(memory, "observations");
  const info = lstatSync("observations");
  if (!info.isDirectory()) throw new Error("observations must be a real directory");
  process.chdir("observations");
  checkDirectory(path, info);
  return { path, info };
}

function publish(path, info, name) {
  if (!/^\d{4}(?:-\d{2}){5}\.md$/.test(name ?? "")) throw new Error("invalid observation filename");
  if (entry(name)?.isFile() === false) throw new Error("observation destination must be a regular file");

  const data = readFileSync(0);
  const stage = ".observation-" + randomUUID() + ".tmp";
  const fd = openSync(stage, "wx", 0o600);
  const owned = fstatSync(fd);
  try {
    writeFileSync(fd, data);
    checkDirectory(path, info);
    if (entry(name)?.isFile() === false) throw new Error("observation destination must be a regular file");
    const staged = lstatSync(stage);
    if (staged.dev !== owned.dev || staged.ino !== owned.ino) throw new Error("observation staging file changed");
    // Relative rename stays anchored to the process's held working directory.
    // It replaces a directory entry without following it.
    renameSync(stage, name);
  } finally {
    closeSync(fd);
    const staged = entry(stage);
    if (staged?.dev === owned.dev && staged.ino === owned.ino) unlinkSync(stage);
  }
  process.stdout.write(String(data.length));
}

try {
  const [command, memory, name] = process.argv.slice(2);
  if (command === "prepare") {
    const workspace = Boolean(process.env.WORKSPACE_ROOT?.trim());
    if (!workspace) mkdirSync(memory, { recursive: true, mode: 0o700 });
    const root = realpathSync.native(memory);
    if (workspace && root !== resolve(memory)) throw new Error("observation memory root is an alias");
    enterObservations(root, true);
    process.stdout.write(root);
  } else if (command === "write") {
    const { path, info } = enterObservations(memory, false);
    publish(path, info, name);
  } else {
    throw new Error("unknown observation file command");
  }
} catch (error) {
  console.error("[observe.sh] observation path refused: " + error.message);
  process.exitCode = 1;
}
