#!/usr/bin/env node
/**
 * leak-gate: denylist scan for internal material that must never appear in
 * this repository.
 *
 * This gate checks for generic leak indicators such as private addresses,
 * user home paths, misplaced persona files and private key blocks.
 * Keep deployment-specific patterns in the private release pipeline.
 * Run --self-test to verify each rule and its documented exceptions.
 *
 * EXEMPTIONS.
 *
 * A small number of (file, rule) pairs are exempt, listed in EXEMPTIONS
 * below with a reason each. An exemption is deliberately narrow: it names one
 * exact repo-relative path and one exact rule label, so it cannot silently
 * widen the way a loosened regex can. Every run prints how many are active,
 * and the self-test fails if an exemption has gone stale, so a carve-out that
 * has outlived its reason cannot sit here unnoticed.
 *
 * USAGE
 *   node scripts/leak-gate.mjs                  scan every file in the working
 *                                               tree that is not gitignored
 *   node scripts/leak-gate.mjs <file>...        scan the given files only
 *   node scripts/leak-gate.mjs --self-test      prove every rule catches its
 *                                               own sample, and every
 *                                               carve-out holds, using temp
 *                                               files outside the repository
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * @param {{
 *   label: string,
 *   why: string,
 *   pattern: string[],
 *   flags?: string,
 *   sample: string[],
 *   where?: "both" | "filename",
 *   mustNotMatch?: string[],
 * }} spec
 */
function rule({ label, why, pattern, flags = "i", sample, where = "both", mustNotMatch = [] }) {
  return {
    label,
    why,
    re: new RegExp(pattern.join(""), flags),
    sample: sample.join(""),
    where,
    mustNotMatch,
  };
}

const RULES = [
  // -- Never-ship file classes ----------------------------------------------
  // These match the PATH ONLY. Their strings appear legitimately in prose
  // here (this project documents an agent harness that uses several of these
  // filenames), so a content rule would fire on every honest mention. What
  // must never ship is a FILE of that class, and the path is where that is
  // visible.
  rule({
    label: "agent-persona-file",
    why: "Filename class of the private agent-home material: persona and identity files, session handover notes, and the private working-notes directory. These are one agent's private character, memory and in-flight work; none of it is part of the product. Path-scoped only, because the product documentation legitimately discusses several of these filenames by name.",
    pattern: [
      "(?:^|/)(?:CLA", "UDE|IDEN", "TITY|SO", "UL|TO", "OLS|US", "ER|CO",
      "RE|GEM", "INI)\\.md$|(?:^|/)HAND", "OVER[-.]|(?:^|/)\\.no", "tes/",
    ],
    flags: "",
    where: "filename",
    sample: ["CLA", "UDE.md"],
    mustNotMatch: [
      "adapters/claude-code/README.md",
      "docs/ARCHITECTURE.md",
      "core/config.ts",
      "templates/skills/the-brain-setup.md",
    ],
  }),
  // -- Network --------------------------------------------------------------
  rule({
    label: "cgnat-ipv4-address",
    why: "A concrete CGNAT-range address (the 100.64/10 block, the range Tailscale assigns) is private network topology exactly like an RFC 1918 address, but the private-ipv4-address rule below cannot see it because CGNAT is not RFC 1918.",
    pattern: [
      "\\b100\\.(?:6[4-9]|",
      "[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}\\b",
    ],
    flags: "",
    sample: ["100.64", ".0.1"],
  }),
  rule({
    label: "private-ipv4-address",
    why: "A concrete RFC 1918 address is private network topology. Docs that need an address use 203.0.113.x (TEST-NET-3) or a hostname placeholder.",
    pattern: [
      "\\b(?:192\\.168|10\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01]))",
      "\\.\\d{1,3}\\.\\d{1,3}\\b",
    ],
    flags: "",
    sample: ["192.168", ".0.1"],
  }),

  // -- Filesystem -----------------------------------------------------------
  rule({
    label: "absolute-home-path",
    why: "An absolute path under a real home directory ties content to a real machine and usually embeds a real username. Docs use ~, an angle-bracket placeholder, or one of the placeholder users you/user/example/test/test-user.",
    // Two changes from the gate this was ported from, both deliberate.
    //
    // The placeholder list gained test and test-user. Those are the names this
    // project's existing suite already uses for synthetic home directories in
    // assertions about path parsing. They embed no real username and tie to no
    // real machine, so the reason the rule exists does not reach them; the only
    // thing excluding them would have bought is a rewrite of two dozen fixture
    // paths in tests that are otherwise copied verbatim from the private side,
    // which is exactly the kind of churn that makes a copy diverge silently.
    //
    // The username segment no longer has to be followed by a slash. Requiring
    // one meant a path ending at the home directory itself did not fire, which
    // is the shape a real one takes in prose ("hardcoded /home/<name>") rather
    // than in code. The one live instance in this repository happened to be
    // caught by a name rule instead, so the hole was invisible; it would not
    // have been for any other username. The segment now just has to END, which
    // the placeholder lookahead matches on too, so test and /home/test-user/
    // are both still exempt.
    pattern: [
      "/(?:home|Users)/",
      "(?!(?:you|user|example|test|test-user)(?![A-Za-z0-9_.-]))",
      "[A-Za-z][A-Za-z0-9_.-]*",
    ],
    flags: "",
    sample: ["/home/", "leaked", "user/x"],
    mustNotMatch: [
      "/home/you/brain",
      "/Users/example/brain",
      "/home/test-user/.the-brain/agents",
      'parseConfig(undefined, "/home/test")',
      "cwd is /home/<user>/<your-project>",
      "~/.the-brain/agents",
    ],
  }),

  // -- Credentials (backstop; a dedicated secret scanner is the primary) ----
  rule({
    label: "private-key-block",
    why: "A pasted private key is a leak whatever else it is. A dedicated secret scanner covers this properly; this entry keeps the local gate able to catch it too.",
    pattern: ["-----BEGIN [A-Z ]*", "PRIVATE KEY-----"],
    flags: "",
    sample: ["-----BEGIN ", "PRIVATE KEY-----"],
  }),
];

// Keep exemptions specific to a single path and rule.
const EXEMPTIONS = [
  {
    file: "CLAUDE.md",
    label: "agent-persona-file",
    why: "A root-level CLAUDE.md is the standard Claude Code project-instructions file, auto-loaded for anyone working in this repository, not a private agent's persona file. The rule stays path-scoped and un-widened deliberately: a nested one (e.g. agents/<name>/CLAUDE.md) is still exactly the leak this rule exists to catch. This exemption covers the repo-root file only, by exact path.",
  },
];

/** @param {string} relativePath @param {string} label */
function isExempt(relativePath, label) {
  return EXEMPTIONS.some((e) => e.file === relativePath && e.label === label);
}

/**
 * How far into a file a NUL byte still means "this file is binary".
 *
 * Git's own buffer_is_binary sniffs a LEADING WINDOW rather than the whole
 * file, and the reason it does is exactly the case this gate met. A whole-file
 * `buffer.includes(0)` exempted any file holding a NUL anywhere from all
 * rules, and the file that tripped it was a test whose hostile-input fixture
 * carries one deliberate literal NUL 20KB in. That single byte took the one
 * uncleaned file in an extraction - real names, paths and ticket ids intact -
 * out of scope, and the gate printed "clean" over it in the same words it uses
 * when it means it.
 *
 * A leading window separates the two real populations correctly: this
 * repository's genuine binaries all carry their first NUL within the first ten
 * bytes, and text that merely CONTAINS a NUL is scanned like the text it is.
 */
const BINARY_SNIFF_BYTES = 8000;

/** @param {string} filePath @returns {{ file: string, line: number, label: string, why: string }[]} */
function scanFile(filePath, repoRoot = REPO_ROOT) {
  const buffer = fs.readFileSync(filePath);
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return []; // binary file (NUL in the first 8000 bytes, matching git's own heuristic)
  }
  const relative = path.relative(repoRoot, filePath);
  const findings = [];
  const lines = buffer.toString("utf8").split("\n");
  for (const [index, lineText] of lines.entries()) {
    for (const { label, why, re, where } of RULES) {
      if (where === "filename") continue;
      if (isExempt(relative, label)) continue;
      if (re.test(lineText)) {
        findings.push({ file: filePath, line: index + 1, label, why });
      }
    }
  }
  return findings;
}

/**
 * Denied material can live in a file's NAME with no trace in its content:
 * the observed case was a private ticket id fused into a test filename,
 * where every in-content reference had been cleaned and the path itself was
 * the only remaining copy. Content scanning cannot see that, so the
 * repo-relative path is run through the same rule set. Findings are
 * reported as line 0 to distinguish them from content findings.
 *
 * @param {string} filePath @returns {{ file: string, line: number, label: string, why: string }[]}
 */
function scanFileName(filePath) {
  const relative = path.relative(REPO_ROOT, filePath);
  const findings = [];
  for (const { label, why, re } of RULES) {
    if (isExempt(relative, label)) continue;
    if (re.test(relative)) {
      findings.push({ file: filePath, line: 0, label: `${label} (in filename)`, why });
    }
  }
  return findings;
}

/**
 * Every file in the working tree that git would consider part of the
 * repository: tracked, plus untracked-and-not-ignored.
 *
 * The `--others --exclude-standard` half is load-bearing rather than
 * defensive. Material arrives here by being copied in from the private
 * side, and it is untracked for as long as it takes to clean it, which is
 * exactly the window in which the gate is the only thing standing between
 * that material and a commit. Enumerating tracked files alone made the
 * sibling gate report "clean (39 files scanned)" over a working tree holding
 * 291 uncleaned files and 2,763 findings: a pass that meant nothing, printed
 * in the same words as a pass that means everything.
 */
function repositoryFiles() {
  const output = execFileSync(
    "git",
    ["-C", REPO_ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" },
  );
  return output
    .split("\0")
    .filter(Boolean)
    .map((relative) => path.join(REPO_ROOT, relative))
    .filter((absolute) => fs.existsSync(absolute) && fs.statSync(absolute).isFile());
}

/** @param {string} message */
function fail(message) {
  console.error(`leak-gate self-test: ${message}`);
  process.exit(1);
}

/**
 * Prove every rule can fire, and that every deliberate carve-out holds,
 * without a single denied string ever existing inside the repository. Each
 * rule's sample is assembled at runtime and written to a temp file under the
 * OS temp dir; the gate is then pointed at that file and must report the rule.
 * A rule whose pattern rots (or whose sample drifts from it) fails the
 * self-test, so a silently dead denylist entry cannot pass CI.
 *
 * The negative half matters as much as the positive half. Several rules here
 * exist ONLY because of a carve-out (an owner slug that must keep working, a
 * hook-directory prefix that ships, a doubled consonant that separates a
 * person from a product). A rule can rot in that direction too, by starting
 * to fire on the thing it was written to permit, and the failure mode is a
 * maintainer widening the pattern to make the noise stop.
 */
function selfTest() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "leak-gate-self-test-"));
  const file = path.join(dir, "sample.txt");
  try {
    const contentRules = RULES.filter((r) => r.where !== "filename");
    const filenameRules = RULES.filter((r) => r.where === "filename");

    // --- positive: content rules ---
    fs.writeFileSync(file, contentRules.map((r) => r.sample).join("\n") + "\n", "utf8");
    const findings = scanFile(file);
    const missed = contentRules.filter((r) => !findings.some((f) => f.label === r.label));
    if (missed.length > 0) {
      for (const r of missed) {
        console.error(`leak-gate self-test: rule ${r.label} failed to catch its own sample`);
      }
      process.exit(1);
    }

    // --- positive: filename rules ---
    // These are skipped by content scanning by design, so they are proved on
    // the path they actually run on: a real file whose NAME is the sample.
    for (const r of filenameRules) {
      const named = path.join(dir, r.sample);
      fs.mkdirSync(path.dirname(named), { recursive: true });
      fs.writeFileSync(named, "clean content\n", "utf8");
      if (!scanFileName(named).some((f) => f.label.startsWith(r.label))) {
        fail(`filename rule ${r.label} failed to catch its own sample name`);
      }
      if (scanFile(named).some((f) => f.label === r.label)) {
        fail(`filename-only rule ${r.label} fired during a CONTENT scan; it will produce false positives on honest prose`);
      }
    }

    // --- negative: every declared carve-out must hold ---
    for (const r of RULES) {
      for (const allowed of r.mustNotMatch) {
        if (r.re.test(allowed)) {
          fail(
            `rule ${r.label} fires on ${JSON.stringify(allowed)}, which it is written to permit. Fix the pattern; do NOT delete the carve-out to make this pass.`,
          );
        }
      }
    }

    // --- the FILENAME scanning path is alive at all ---
    // A check that only exercised content would pass while a denied string
    // hid in a file's name. One representative content rule proves the path.
    const pathSample = RULES.find((r) => r.label === "private-ipv4-address");
    if (!pathSample) fail("private-ipv4-address rule missing");
    const namedFile = path.join(dir, `${pathSample.sample}.txt`);
    fs.writeFileSync(namedFile, "clean content\n", "utf8");
    if (scanFileName(namedFile).length === 0) {
      fail("filename scanning failed to catch a denied string in a file name");
    }

    // --- the BINARY SNIFF is a leading window, not a whole-file check ---
    // This is the regression pin for an observed miss, not a hypothetical: one
    // real test file carried a deliberate literal NUL 20KB into a hostile-input
    // fixture, and under a whole-file check that byte exempted the entire file
    // from all rules while the gate reported clean over it. Two files here,
    // because the fix has two halves and either can rot alone: a NUL PAST the
    // window must not stop the scan, and a NUL INSIDE the window must still
    // skip the file (or the gate starts reading binaries and reporting noise).
    const pinned = RULES.find((r) => r.label === "private-key-block");
    if (!pinned) fail("private-key-block rule missing");
    const lateNulFile = path.join(dir, "late-nul.txt");
    fs.writeFileSync(
      lateNulFile,
      `${pinned.sample}\n${"filler line\n".repeat(1000)}\0 trailing binary-ish fixture\n`,
      "utf8",
    );
    if (fs.readFileSync(lateNulFile).indexOf(0) <= BINARY_SNIFF_BYTES) {
      fail("fixture is wrong, its NUL is inside the sniff window");
    }
    if (!scanFile(lateNulFile).some((f) => f.label === pinned.label)) {
      fail("a text file with a NUL past the sniff window was skipped, so any file holding one anywhere is unscanned");
    }
    const earlyNulFile = path.join(dir, "early-nul.bin");
    fs.writeFileSync(earlyNulFile, Buffer.concat([Buffer.from("\0PNG-ish\n"), Buffer.from(pinned.sample)]));
    if (scanFile(earlyNulFile).length > 0) {
      fail("a real binary was scanned as text; the sniff window is not being honoured");
    }

    // --- no exemption may outlive its reason ---
    // An exemption suppresses a real finding. If the finding is gone, the
    // exemption is dead weight that will silently cover the NEXT one to
    // appear in that file. Proving it is still load-bearing costs one scan.
    for (const { file: relative, label, why } of EXEMPTIONS) {
      const absolute = path.join(REPO_ROOT, relative);
      if (!fs.existsSync(absolute)) {
        fail(`exemption for ${relative} [${label}] names a file that does not exist`);
      }
      const r = RULES.find((x) => x.label === label);
      if (!r) fail(`exemption for ${relative} names rule ${label}, which does not exist`);
      const text = fs.readFileSync(absolute, "utf8");
      const stillFires = text.split("\n").some((line) => r.re.test(line)) || r.re.test(relative);
      if (!stillFires) {
        fail(
          `exemption for ${relative} [${label}] is stale: nothing in that file trips the rule any more. Delete the exemption (reason on record: ${why}).`,
        );
      }
    }

    console.log(
      `leak-gate self-test: all ${RULES.length} rules fire correctly and every carve-out holds ` +
        `(content, filename, negative, binary-sniff and exemption-freshness paths; ${EXEMPTIONS.length} exemptions, all still load-bearing)`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--self-test") {
    selfTest();
    return;
  }
  const files = args.length > 0 ? args : repositoryFiles();
  const findings = files.flatMap((file) => [...scanFileName(file), ...scanFile(file)]);
  const exemptionNote =
    EXEMPTIONS.length > 0 ? `, ${EXEMPTIONS.length} exemption(s) active (see EXEMPTIONS in scripts/leak-gate.mjs)` : "";
  if (findings.length > 0) {
    for (const { file, line, label, why } of findings) {
      console.error(`${path.relative(REPO_ROOT, file)}:${line}: [${label}] ${why}`);
    }
    console.error(
      `\nleak-gate: ${findings.length} finding(s)${exemptionNote}. This material must not enter the repository; see the rule comments in scripts/leak-gate.mjs.`,
    );
    process.exit(1);
  }
  console.log(`leak-gate: clean (${files.length} files scanned, ${RULES.length} rules${exemptionNote})`);
}

main();
