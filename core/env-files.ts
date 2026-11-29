import { homedir } from 'node:os';
import { resolve } from 'node:path';

// Watcher inputs captured from the caller before reading any dotenv file.
export const WATCHER_CALLER_SELECTORS = [
  'HOME', 'WORKSPACE_ROOT', 'WORKSPACE_MODE', 'BRAIN_ENV_FILE', 'BRAIN_RUNTIME_CONFIG',
] as const;

/** Highest precedence first. Workspace mode never reads ambient home files. */
export function brainEnvFiles(env: NodeJS.ProcessEnv, workspace: boolean): string[] {
  const selected = env.BRAIN_ENV_FILE?.trim();
  if (workspace) return selected ? [selected] : [];
  const home = env.HOME || homedir();
  return [selected, resolve(home, '.the-brain', '.env'), resolve(home, 'io-data', '.env')]
    .filter((path): path is string => Boolean(path));
}
