import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, closeSync, existsSync, lstatSync, openSync, realpathSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("systemd unit installers", () => {
  let dir: string;
  let units: string;
  let fakeBin: string;
  let builtRoot: string;
  let home: string;

  beforeEach(() => {
    dir = join(tmpdir(), `tb-units-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    units = join(dir, "units");
    fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    home = join(dir, "home");
    mkdirSync(home);
    builtRoot = join(dir, "built checkout");
    mkdirSync(join(builtRoot, "dist/daemon"), { recursive: true });
    writeFileSync(join(builtRoot, "dist/daemon/watcher.js"), "");
    writeFileSync(join(fakeBin, "systemctl"), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$HOME/systemctl.log"\n');
    chmodSync(join(fakeBin, "systemctl"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string, ...args: string[]) => {
    const stdout = join(dir, "stdout");
    const stderr = join(dir, "stderr");
    const fds = [openSync(stdout, "w"), openSync(stderr, "w")];
    try {
      const result = spawnSync("bash", [script, ...args], {
        stdio: ["ignore", ...fds],
        env: { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}` },
      });
      return { ...result, stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") };
    } finally {
      fds.forEach(closeSync);
    }
  };
  const sh = (script: string, ...args: string[]) => run(join(repoRoot, "scripts", script), ...args);

  it("watcher unit carries the built checkout path given, and no extras by default", () => {
    const r = sh("install-watcher.sh", "--root", builtRoot, "--unit-dir", units, "--no-enable");
    expect(r.status).toBe(0);
    const unit = readFileSync(join(units, "the-brain-watcher.service"), "utf-8");
    expect(unit).toContain(`WorkingDirectory=${realpathSync(builtRoot)}`);
    expect(unit).toMatch(/^ExecStart=:\/bin\/bash -c /m);
    expect(unit).toContain(` watcher "${process.execPath}" "${join(realpathSync(builtRoot), "dist/daemon/watcher.js")}"`);
    expect(existsSync(join(home, "systemctl.log"))).toBe(false);
    expect(unit).toContain("Environment=BRAIN_WATCH_EXTRAS_DEFAULT=\n");
    expect(unit).not.toMatch(/@\w+@/);
    expect(unit).not.toContain("%h/the-brain");
  });

  it("--extras opts a watcher in, and a rerun reports the unit as current", () => {
    const args = ["--root", builtRoot, "--unit-dir", units, "--no-enable", "--extras", "poke-agy"];
    expect(sh("install-watcher.sh", ...args).status).toBe(0);
    expect(readFileSync(join(units, "the-brain-watcher.service"), "utf-8")).toContain(
      "BRAIN_WATCH_EXTRAS_DEFAULT=poke-agy",
    );
    expect(sh("install-watcher.sh", ...args).stdout).toMatch(/already current/);
  });

  it("retains enable, idempotent start and uninstall with the systemd user unit", () => {
    const args = ["--root", builtRoot, "--unit-dir", units];
    expect(sh("install-watcher.sh", ...args).status).toBe(0);
    expect(sh("install-watcher.sh", ...args).status).toBe(0);
    expect(sh("install-watcher.sh", ...args, "--uninstall").status).toBe(0);
    const unit = "the-brain-watcher.service";
    expect(existsSync(join(units, unit))).toBe(false);
    expect(readFileSync(join(home, "systemctl.log"), "utf8").trim().split("\n")).toEqual([
      "--user daemon-reload", `--user enable ${unit}`, `--user restart ${unit}`,
      "--user daemon-reload", `--user enable ${unit}`, `--user start ${unit}`,
      `--user disable --now ${unit}`, "--user daemon-reload",
    ]);
  });

  it("rejects an unknown extra and a non-checkout root", () => {
    expect(sh("install-watcher.sh", "--root", builtRoot, "--extras", "nope", "--unit-dir", units, "--no-enable").status).toBe(1);
    expect(sh("install-watcher.sh", "--root", dir, "--unit-dir", units, "--no-enable").status).toBe(2);
  });

  it("timer installer renders real files (not symlinks) with the path filled in", () => {
    const r = sh("install-timer.sh", "--root", repoRoot, "--unit-dir", units, "--no-enable");
    expect(r.status).toBe(0);
    const svc = join(units, "snapshot-qdrant.service");
    expect(lstatSync(svc).isSymbolicLink()).toBe(false);
    expect(readFileSync(svc, "utf-8")).toContain(`ExecStart="${repoRoot}/scripts/snapshot-qdrant.sh"`);
    expect(readFileSync(join(units, "snapshot-qdrant.timer"), "utf-8")).not.toMatch(/@\w+@/);
  });

  it("quotes and encodes a checkout path containing a space", () => {
    const spaced = join(dir, "my brain");
    mkdirSync(join(spaced, "scripts"), { recursive: true });
    mkdirSync(join(spaced, "dist/daemon"), { recursive: true });
    writeFileSync(join(spaced, "scripts", "snapshot-qdrant.sh"), "#!/bin/bash\n");
    writeFileSync(join(spaced, "dist/daemon/watcher.js"), "");
    for (const f of ["snapshot-qdrant.service", "snapshot-qdrant.timer", "the-brain-watcher.service"]) {
      writeFileSync(join(spaced, "scripts", f), readFileSync(join(repoRoot, "scripts", f)));
    }
    mkdirSync(join(spaced, "scripts", "lib"), { recursive: true });
    writeFileSync(join(spaced, "scripts", "lib", "render-unit.sh"), readFileSync(join(repoRoot, "scripts", "lib", "render-unit.sh")));
    for (const f of ["install-timer.sh", "install-watcher.sh"]) {
      writeFileSync(join(spaced, "scripts", f), readFileSync(join(repoRoot, "scripts", f)));
    }
    const timer = run(join(spaced, "scripts", "install-timer.sh"), "--unit-dir", units, "--no-enable");
    expect(timer.status).toBe(0);
    const svc = readFileSync(join(units, "snapshot-qdrant.service"), "utf-8");
    // The installer resolves symlinks (macOS tmpdir /var is /private/var).
    const resolved = realpathSync(spaced);
    expect(svc).toContain(`ExecStart="${resolved}/scripts/snapshot-qdrant.sh"`);
    expect(svc).toContain(`Documentation=file://${resolved.replace(/ /g, "%%20")}/README.md`);
    const watcher = run(join(spaced, "scripts", "install-watcher.sh"), "--unit-dir", units, "--no-enable");
    expect(watcher.status).toBe(0);
    expect(readFileSync(join(units, "the-brain-watcher.service"), "utf-8")).toContain(`WorkingDirectory=${resolved}`);
  });

  it("refuses a path with a double quote", () => {
    const bad = join(dir, 'a"b');
    mkdirSync(join(bad, "scripts"), { recursive: true });
    mkdirSync(join(bad, "dist/daemon"), { recursive: true });
    writeFileSync(join(bad, "dist/daemon/watcher.js"), "");
    const r = sh("install-watcher.sh", "--root", bad, "--unit-dir", units, "--no-enable");
    expect(r.status).toBe(1);
  });
});
