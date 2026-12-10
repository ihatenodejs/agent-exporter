import {homedir} from 'os';
import {join} from 'path';

import {discoverAntigravitySources} from '../providers/antigravity';
import {discoverMistralVibeSources} from '../providers/mistral-vibe';
import {pathExists} from './fs-utils';

export type ExecutableFinder = (executable: string) => string | null;

const findExecutable: ExecutableFinder = (executable) => Bun.which(executable);

export const hasCodexDataDirectory = (): boolean => {
  const codexHome = process.env.CODEX_HOME?.trim();
  const roots = codexHome
    ? codexHome
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [join(homedir(), '.codex')];

  return roots.some(
    (root) =>
      pathExists(join(root, 'sessions')) ||
      pathExists(join(root, 'archived_sessions')),
  );
};

export const resolveCCUsageCommand = (
  find: ExecutableFinder = findExecutable,
): 'bunx' | 'ccusage' | undefined => {
  if (find('ccusage')) return 'ccusage';
  if (find('bunx')) return 'bunx';
  return undefined;
};

/**
 * Build the ccusage CLI command array, preferring a global `ccusage` binary
 * and falling back to `bunx ccusage`.
 */
export const buildCCUsageCommand = (
  args: readonly string[],
  find: ExecutableFinder = findExecutable,
): string[] => {
  const executable = resolveCCUsageCommand(find);
  if (!executable) {
    throw new Error('ccusage or bunx must be available on PATH');
  }

  return executable === 'ccusage'
    ? ['ccusage', ...args]
    : ['bunx', 'ccusage', ...args];
};

export const hasAntigravityDataDirectory = (): boolean =>
  discoverAntigravitySources().length > 0;

export const hasMistralVibeDataDirectory = (): boolean =>
  discoverMistralVibeSources().length > 0;

export const isHarnessInstalled = (
  harness: string,
  find: ExecutableFinder = findExecutable,
  hasCodexData: () => boolean = hasCodexDataDirectory,
  hasAntigravityData: () => boolean = hasAntigravityDataDirectory,
  hasMistralVibeData: () => boolean = hasMistralVibeDataDirectory,
): boolean => {
  switch (harness) {
    case 'opencode':
      return Boolean(find('opencode'));
    case 'antigravity':
      return Boolean(find('agy')) || hasAntigravityData();
    case 'oh-my-pi':
      return Boolean(find('omp'));
    case 'mistral-vibe':
      return Boolean(find('vibe')) || hasMistralVibeData();
    case 'ccusage':
      return resolveCCUsageCommand(find) !== undefined;
    case 'codex':
      return (
        resolveCCUsageCommand(find) !== undefined &&
        (Boolean(find('codex')) || hasCodexData())
      );
    default:
      return false;
  }
};
