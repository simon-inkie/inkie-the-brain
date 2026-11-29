import { resolve, join, dirname } from "path";
import { isQdrantDryRun } from "../core/qdrant/write-gate.js";
import { homedir } from "os";
import { constants, existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import { config } from "../core/config.js";
import { indexAll, indexFile } from "../core/indexer/files.js";
import { embedText } from "../core/embedder/text.js";
import { search, ensureCollections, client } from "../core/qdrant/client.js";
import { crossLinkFile, crossLinkAll } from "../core/cross-linker/index.js";
import { indexAllMessages, getMessageContext } from "../core/indexer/messages.js";
import { indexAllAssets, indexAssetFile, listAssets } from "../core/indexer/assets.js";

const args = process.argv.slice(2);
const command = args[0];

async function runIndex() {
  const fileFlag = args.indexOf("--file");
  if (fileFlag !== -1 && args[fileFlag + 1]) {
    const filePath = resolve(args[fileFlag + 1]);
    await indexFile(filePath);
  } else {
    await indexAll();
  }
}

async function runSearch() {
  const tokens = args.slice(1);
  const consumed = new Set<number>();
  function flagValue(name: string): string | undefined {
    const i = tokens.indexOf(name);
    if (i === -1) return undefined;
    consumed.add(i);
    consumed.add(i + 1);
    return tokens[i + 1];
  }
  const collectionFlag = flagValue("--collection");
  const agentsFlag = flagValue("--agents");
  const fromFlag = flagValue("--from");
  const toFlag = flagValue("--to");
  const query = tokens
    .filter((_, i) => !consumed.has(i) && !tokens[i].startsWith("--"))
    .join(" ");
  if (!query) {
    console.error(
      'Usage: tsx cli/index.ts search "your query" [--collection name] [--agents name1,name2,__own__] [--from YYYY-MM-DD] [--to YYYY-MM-DD]',
    );
    process.exit(1);
  }

  const allCollections = Object.values(config.collections);
  const collections = collectionFlag ? [collectionFlag] : allCollections;

  const agents = agentsFlag
    ? agentsFlag
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .flatMap((a) =>
          a === "__own__"
            ? process.env.AGENT_NAME
              ? [process.env.AGENT_NAME]
              : []
            : [a],
        )
    : undefined;

  await ensureCollections();
  const queryVector = await embedText(query, "RETRIEVAL_QUERY");
  const filter: { agentNames?: string[]; from?: string; to?: string } = {};
  if (agents && agents.length > 0) filter.agentNames = agents;
  if (fromFlag) filter.from = fromFlag;
  if (toFlag) filter.to = toFlag;
  const results = await search(
    collections,
    queryVector,
    config.searchDefaults.limit,
    config.searchDefaults.scoreThreshold,
    Object.keys(filter).length > 0 ? filter : undefined,
  );

  if (results.length === 0) {
    console.log("No results found.");
    return;
  }

  for (const r of results) {
    console.log(`\n--- [${r.score.toFixed(3)}] ${r.title} ---`);
    console.log(`Source: ${r.source}`);
    console.log(`Collection: ${r.collection}`);
    if (r.tags.length > 0) console.log(`Tags: ${r.tags.join(", ")}`);
    if (r.date) console.log(`Date: ${r.date}`);
    // Show first 300 chars of content
    const preview = r.content.length > 300
      ? r.content.slice(0, 300) + "..."
      : r.content;
    console.log(preview);
  }

  console.log(`\n${results.length} results found.`);
}

async function runStats() {
  await ensureCollections();
  const allCollections = Object.values(config.collections);

  console.log("the-brain collection stats:\n");
  for (const name of allCollections) {
    try {
      const info = await client.getCollection(name);
      console.log(`  ${name}: ${info.points_count ?? 0} points`);
    } catch {
      console.log(`  ${name}: (not found)`);
    }
  }

  // Show last index time from state
  try {
    const { readFile } = await import("fs/promises");
    const state = JSON.parse(await readFile(config.indexStatePath, "utf-8"));
    if (state.lastFullIndex) {
      console.log(`\nLast full index: ${state.lastFullIndex}`);
    }
    console.log(`Tracked files: ${Object.keys(state.files).length}`);
  } catch {
    console.log("\nNo index state found. Run 'pnpm index' first.");
  }
}

async function runCrossLink() {
  await ensureCollections();

  const fileArg = args[1];
  if (fileArg && fileArg !== "--all") {
    const filePath = resolve(fileArg);
    const count = await crossLinkFile(filePath);
    if (count > 0) {
      console.error(`Cross-linked ${count} brain files to ${filePath}`);
    } else {
      console.error(`No related brain files found (or already linked)`);
    }
  } else {
    const result = await crossLinkAll();
    console.error(
      `\nDone: ${result.linked} observations cross-linked, ${result.skipped} skipped`
    );
  }
}

async function runIndexMessages() {
  const sessionFlag = args.indexOf("--session");
  const singleSession =
    sessionFlag !== -1 && args[sessionFlag + 1]
      ? args[sessionFlag + 1]
      : undefined;

  const agentFlag = args.indexOf("--agent");
  const agentFilter =
    agentFlag !== -1 && args[agentFlag + 1]
      ? args[agentFlag + 1]
      : undefined;

  const result = await indexAllMessages(singleSession, agentFilter);

  console.error(
    `\nDone: ${result.sessionsProcessed} sessions processed, ${result.indexed} messages indexed, ${result.skipped} unchanged`
  );
}

async function runContext() {
  const timestamp = args[1];
  if (!timestamp) {
    console.error("Usage: tsx cli/index.ts context <timestamp>");
    console.error("  timestamp: ISO string or epoch ms");
    process.exit(1);
  }

  const windowFlag = args.indexOf("--window");
  const windowMinutes =
    windowFlag !== -1 && args[windowFlag + 1]
      ? parseInt(args[windowFlag + 1])
      : 15;

  const limitFlag = args.indexOf("--limit");
  const limit =
    limitFlag !== -1 && args[limitFlag + 1]
      ? parseInt(args[limitFlag + 1])
      : 30;

  const messages = await getMessageContext(timestamp, windowMinutes, limit);

  if (messages.length === 0) {
    console.log("No messages found in that time window.");
    return;
  }

  for (const msg of messages) {
    const time = new Date(msg.timestamp).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const sender = msg.role === "user" ? "User" : "Assistant";
    const preview =
      msg.content.length > 200
        ? msg.content.slice(0, 200) + "..."
        : msg.content;
    console.log(`[${time}] ${sender}: ${preview}`);
  }

  console.log(`\n${messages.length} messages found.`);
}

async function runIndexAssets() {
  const fileFlag = args.indexOf("--file");
  if (fileFlag !== -1 && args[fileFlag + 1]) {
    const filePath = resolve(args[fileFlag + 1]);
    await indexAssetFile(filePath);
  } else {
    const stats = await indexAllAssets();
    console.error(
      `\nDone: ${stats.images} images, ${stats.pdfs} PDFs, ${stats.audio} audio files indexed (${stats.chunks} chunks), ${stats.skipped} unchanged`
    );
  }
}

async function runAssets() {
  const assets = await listAssets();

  if (assets.length === 0) {
    console.log("No indexed assets. Run 'pnpm index-assets' first.");
    return;
  }

  console.log("Indexed assets:\n");
  for (const a of assets) {
    const typeIcon =
      a.assetType === "image" ? "[IMG]" :
      a.assetType === "pdf" ? "[PDF]" :
      a.assetType === "audio" ? "[AUD]" : "[???]";
    const desc = a.description ? ` — ${a.description}` : "";
    console.log(`  ${typeIcon} ${a.source}${desc}`);
  }

  console.log(`\n${assets.length} assets indexed.`);
}

// Exit codes for `agent init`, stable for scripts that call it:
//   0  done: created, repaired or already in place (safe to re-run)
//   1  bad arguments (missing or invalid name, unknown flag, --link dir absent)
//   2  environment problem (a template is missing, or a path is not writable)
//   3  conflict: --link target already points at a different silo (use --relink)
// It never prompts.
function runAgentInit() {
  const usage = "Usage: tsx cli/index.ts agent init <name> [--link <dir>] [--relink]";
  const sub = args[1];
  if (sub !== "init") {
    console.error(usage);
    process.exit(1);
  }

  const name = args[2];
  if (!name || name.startsWith("--")) {
    console.error("agent init: missing <name> (e.g. voice-polish-bot)");
    process.exit(1);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) {
    console.error(
      `agent init: invalid name "${name}" — use alphanumeric + hyphens only`,
    );
    process.exit(1);
  }

  let linkDir: string | undefined;
  let relink = false;
  const rest = args.slice(3);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--link") {
      if (!rest[i + 1] || rest[i + 1].startsWith("--")) {
        console.error("agent init: --link needs a directory");
        process.exit(1);
      }
      linkDir = resolve(rest[++i]);
    } else if (rest[i] === "--relink") {
      relink = true;
    } else {
      console.error(`agent init: unknown argument ${rest[i]}\n${usage}`);
      process.exit(1);
    }
  }
  // Validate before creating anything, so a failed call leaves no half-made silo.
  if (linkDir && !existsSync(linkDir)) {
    console.error(`--link: dir ${linkDir} does not exist`);
    process.exit(1);
  }

  // repoRoot = two levels up from cli/index.ts
  const here = fileURLToPath(import.meta.url);
  const repoRoot = resolve(dirname(here), "..");
  const templatesDir = join(repoRoot, "templates");
  const promptFiles = [
    ...["0", "1", "2", "3"].map((l) => `compress-era-level-${l}.md`),
    "compress-era-cap.md",
  ];
  for (const f of [
    "OBSERVATION-PROMPT.md",
    "live-state.json",
    "MEMORY.md",
    ...promptFiles.map((p) => join("prompts", p)),
  ]) {
    if (!existsSync(join(templatesDir, f))) {
      console.error(`agent init: template missing at ${join(templatesDir, f)}`);
      process.exit(2);
    }
  }

  const agentDir = join(homedir(), ".the-brain", "agents", name);
  const memoryDir = join(agentDir, "memory");
  const existed = existsSync(memoryDir);
  const added: string[] = [];

  // Create-if-missing, never overwrite: re-running repairs a partial silo and
  // leaves a live one (with real observations and edited prompts) untouched.
  const seed = (from: string | null, to: string, contents = "") => {
    if (existsSync(to)) return;
    try {
      if (from) copyFileSync(from, to, constants.COPYFILE_EXCL);
      else writeFileSync(to, contents, { flag: "wx" });
      added.push(to.slice(agentDir.length + 1));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  };

  try {
    for (const d of ["observations", "observer-pointers", "prompts"]) {
      mkdirSync(join(memoryDir, d), { recursive: true });
    }
    seed(join(templatesDir, "OBSERVATION-PROMPT.md"), join(memoryDir, "OBSERVATION-PROMPT.md"));
    seed(join(templatesDir, "live-state.json"), join(memoryDir, "live-state.json"));
    seed(join(templatesDir, "MEMORY.md"), join(agentDir, "MEMORY.md"));
    for (const f of promptFiles) {
      seed(join(templatesDir, "prompts", f), join(memoryDir, "prompts", f));
    }
    seed(null, join(memoryDir, "observer-state.json"), "{}\n");
  } catch (e) {
    console.error(`agent init: cannot write ${agentDir}: ${(e as Error).message}`);
    process.exit(2);
  }

  if (!existed) {
    console.log(`✅ Created agent dir: ${agentDir}`);
    console.log(`   memory/OBSERVATION-PROMPT.md  (observation contract)`);
    console.log(`   memory/live-state.json        (era-compression state)`);
    console.log(`   memory/observer-state.json    (bootstrap state)`);
    console.log(`   memory/observations/          (empty)`);
    console.log(`   memory/observer-pointers/     (empty)`);
    console.log(`   memory/prompts/               (era-compression prompt set)`);
    console.log(`   MEMORY.md                     (authored memory template)`);
  } else if (added.length > 0) {
    console.log(`✅ Agent dir already existed, restored missing files: ${agentDir}`);
    for (const f of added) console.log(`   ${f}`);
  } else {
    console.log(`✅ Agent dir already in place, nothing to change: ${agentDir}`);
  }

  if (linkDir) {
    const pointerDir = join(linkDir, ".the-brain");
    const pointer = join(pointerDir, "memory_root");
    const current = existsSync(pointer)
      ? readFileSync(pointer, "utf-8").split("\n")[0].trim()
      : null;
    if (current === memoryDir) {
      console.log(`✅ ${pointer} already points at ${memoryDir}`);
    } else if (current && !relink) {
      console.error(
        `agent init: ${pointer} already points at ${current}; pass --relink to repoint it at ${memoryDir}`,
      );
      process.exit(3);
    } else {
      try {
        mkdirSync(pointerDir, { recursive: true });
        writeFileSync(pointer, memoryDir + "\n");
      } catch (e) {
        console.error(`agent init: cannot write ${pointer}: ${(e as Error).message}`);
        process.exit(2);
      }
      console.log(`✅ Linked ${linkDir}/.the-brain/memory_root → ${memoryDir}`);
      console.log(`   Add ".the-brain/" to ${linkDir}/.gitignore to keep the pointer local.`);
    }
  } else if (!existed) {
    console.log();
    console.log(`Next: link a worktree by running in it:`);
    console.log(
      `   tsx ${repoRoot}/cli/index.ts agent init ${name} --link .`,
    );
    console.log(`(safe to re-run: existing files are never overwritten.)`);
  }
}

async function main() {
  if (isQdrantDryRun() && ["index", "index-assets", "index-messages", "cross-link"].includes(command)) {
    console.error(`EMBED_DRY_RUN: skipping ${command}`);
    return;
  }
  switch (command) {
    case "index":
      await runIndex();
      break;
    case "search":
      await runSearch();
      break;
    case "stats":
      await runStats();
      break;
    case "cross-link":
      await runCrossLink();
      break;
    case "index-messages":
      await runIndexMessages();
      break;
    case "context":
      await runContext();
      break;
    case "index-assets":
      await runIndexAssets();
      break;
    case "assets":
      await runAssets();
      break;
    case "agent":
      runAgentInit();
      break;
    default:
      console.error("Usage: tsx cli/index.ts <command>");
      console.error("  index [--file <path>]       Index all files or a single file");
      console.error('  search "query" [--agents a,b,__own__]  Semantic search');
      console.error("  stats                       Show collection statistics");
      console.error("  cross-link <file>           Cross-link observation to brain files");
      console.error("  cross-link --all            Cross-link all observations");
      console.error("  index-messages [--session]  Index conversation messages");
      console.error("  context <timestamp>         Show messages around a timestamp");
      console.error("  index-assets [--file <path>] Index images, PDFs, and audio");
      console.error("  assets                      List all indexed assets");
      console.error("  agent init <name> [--link <dir>] [--relink]  Create or repair an agent memory silo (scriptable, idempotent)");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err?.message || err);
  let cur: any = err?.cause;
  let depth = 0;
  while (cur && depth < 5) {
    console.error(`  Cause [${depth}]:`, cur?.message || cur);
    if (cur?.code) console.error(`    code:     ${cur.code}`);
    if (cur?.errno) console.error(`    errno:    ${cur.errno}`);
    if (cur?.syscall) console.error(`    syscall:  ${cur.syscall}`);
    if (cur?.hostname) console.error(`    hostname: ${cur.hostname}`);
    if (cur?.address) console.error(`    address:  ${cur.address}`);
    if (cur?.port) console.error(`    port:     ${cur.port}`);
    cur = cur?.cause;
    depth++;
  }
  if (err?.stack) console.error("\nStack:\n" + err.stack);
  process.exit(1);
});
