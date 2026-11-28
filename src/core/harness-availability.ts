import {homedir} from 'os';
import {join} from 'path';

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

export const isHarnessInstalled = (
  harness: string,
  find: ExecutableFinder = findExecutable,
  hasCodexData: () => boolean = hasCodexDataDirectory,
): boolean => {
  switch (harness) {
    case 'qwen':
      return Boolean(find('qwen'));
    case 'opencode':
      return Boolean(find('opencode'));
    case 'oh-my-pi':
      return Boolean(find('omp'));
    case 'antigravity':
      return Boolean(find('agy'));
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
