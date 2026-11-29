import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFoundationEnv } from '../core/workspace-env.js';

const watcherEntry = fileURLToPath(new URL('../daemon/watcher.js', import.meta.url));

try {
  const [entry, ...args] = process.argv.slice(2);
  const { values: env } = loadFoundationEnv(process.env, true);
  if (!entry || resolve(entry) !== watcherEntry || !lstatSync(watcherEntry).isFile() ||
      realpathSync(watcherEntry) !== watcherEntry) {
    throw new Error('built watcher missing or invalid');
  }
  // Launch through Node's entry-file argument. The child sees NODE_OPTIONS and
  // other startup settings before Node initialises. The service owns both.
  const child = spawn(process.execPath, [watcherEntry, ...args], { env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => { child.kill(signal); });
  }
  child.once('error', (error) => {
    console.error('the-brain: watcher launch failed:', error.message);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else {
      process.exitCode = code ?? 1;
    }
  });
} catch (error) {
  console.error('the-brain: watcher launch failed:', (error as Error).message);
  process.exitCode = 1;
}
