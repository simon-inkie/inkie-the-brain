import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { transformSync } from 'esbuild';

export type Fault = 'close' | 'ack' | 'busy' | 'reserve' | 'reuse' | 'local' | 'partial-source' | 'relocated-partial' | 'producer-partial' | 'single-group' | 'unchanged' | 'changed';

// Mutations affect only module loads in explicitly selected offline fixture children.
if (!process.send || !process.connected) throw new Error('3E preload requires fixture IPC');
const { fault, fakeFile } = JSON.parse(process.argv[2]) as { fault?: Fault; fakeFile?: string };
if (fault && !fakeFile) throw new Error('3E fault requires an offline store');

// Node loads the fixture's TypeScript directly. Resolve the repository's
// emitted-style imports here and transform only an explicitly mutated module.
const repo = new URL('../../', import.meta.url);
const dependencies = new URL('node_modules/', repo).href;

function installPdfPreload() {
  type Patch = [file: string, from: string, to: string];
  const patches: Partial<Record<Fault, Patch>> = {
    ack: ['core/qdrant/workspace-write.ts', "if (receipt.status !== 'completed') throw new Error('Workspace upsert has no completion acknowledgement');", ''],
    busy: ['core/workspace-lock.ts', 'constants.O_EXCL |', 'constants.O_TRUNC |'],
    reserve: ['core/indexer/workspace-ingest.ts', 'tick.runUnit(amount, async () =>',
      '(async (_amount, run) => run())(amount, async () =>'],
    reuse: ['core/indexer/workspace-ingest.ts', 'vector = await tick.runUnit(amount, async () =>',
      'vector = (item.asset && await globalThis.__fixtureForbiddenReuse(collection, unit)) || await tick.runUnit(amount, async () =>'],
    local: ['core/indexer/workspace-assets.ts', '!local || groups.size !== 1', 'groups.size !== 1'],
    'partial-source': ['core/indexer/workspace-pdf.ts', 'p.source === source && p.title === filename', 'p.title === filename'],
    'producer-partial': ['core/indexer/workspace-pdf.ts', 'group.length === count && group.every', 'group.every'],
    'single-group': ['core/indexer/workspace-assets.ts', '!local || groups.size !== 1', '!local'],
    unchanged: ['core/indexer/workspace-ingest.ts', 'while (accepted < units.length) {',
      'if (asset && checkpoint) { accepted = 0; exact.clear(); }\n        while (accepted < units.length) {'],
    changed: ['core/indexer/workspace-assets.ts', "skip(source, 'replacement-required');\n      continue;", ''],
  };
  const edits = fault === 'relocated-partial' ? [patches.local!, patches['partial-source']!] :
    fault && patches[fault] ? [patches[fault]!] : [];
  const byFile = new Map(edits.map(edit => [edit[0], edit]));
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (/^(?:@google\/genai|@google\/generative-ai|openai)(?:\/|$)/.test(specifier) ||
          /(?:^|\/)embedder\/(?:provider|gate|text|gemini|openai)\.[jt]s$/.test(specifier))
        throw new Error('3E real provider or unexpected protocol import refused');
      if (context.parentURL?.startsWith(repo.href) && !context.parentURL.startsWith(dependencies) &&
          /^\.\.?\/.*\.js$/.test(specifier)) {
        const requested = new URL(specifier, context.parentURL);
        const typed = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
        if (typed.href.startsWith(repo.href) && !existsSync(requested) && existsSync(typed))
          return nextResolve(typed.href, context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(repo.href) || url.startsWith(dependencies) || !url.endsWith('.ts'))
        return nextLoad(url, context);
      const path = new URL(url).pathname;
      const patch = [...byFile].find(([file]) => path.endsWith('/' + file))?.[1];
      if (!patch) return nextLoad(url, context);
      const source = readFileSync(new URL(url), 'utf8');
      const [, from, to] = patch;
      if (source.split(from).length !== 2) throw new Error(`3E guard mutation did not apply exactly once: ${fault}`);
      const { code } = transformSync(source.replace(from, to), {
        format: 'esm', loader: 'ts', target: 'node22', sourcefile: path, sourcemap: 'inline',
      });
      return { format: 'module', source: code, shortCircuit: true };
    },
  });
}

installPdfPreload();
