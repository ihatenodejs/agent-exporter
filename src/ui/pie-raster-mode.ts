export type PieRasterMode = 'half-block' | 'sextant' | 'octant';

const PIE_DETAIL_ENV = 'AGENT_EXPORTER_PIE_DETAIL';
const STABLE_VERSION_PATTERN =
  /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const WEZTERM_BUILD_PATTERN = /^\d{8}-\d{6}-[0-9a-f]{7,40}$/u;
const WEZTERM_MIN_BUILD_TIMESTAMP = '20210814-124438';

const isStableVersionAtLeast = (
  version: string | undefined,
  minimum: readonly [number, number, number],
): boolean => {
  const match = version ? STABLE_VERSION_PATTERN.exec(version) : null;
  if (!match) {
    return false;
  }

  for (let index = 0; index < minimum.length; index += 1) {
    const component = Number.parseInt(match[index + 1], 10);
    if (component !== minimum[index]) {
      return component > minimum[index];
    }
  }

  return true;
};

const getAutomaticRasterMode = (env: NodeJS.ProcessEnv): PieRasterMode => {
  switch (env.TERM_PROGRAM) {
    case 'ghostty':
      return isStableVersionAtLeast(env.TERM_PROGRAM_VERSION, [1, 2, 0])
        ? 'octant'
        : 'half-block';
    case 'tern':
      return isStableVersionAtLeast(env.TERM_PROGRAM_VERSION, [0, 9, 61])
        ? 'sextant'
        : 'half-block';
    case 'WezTerm': {
      const version = env.TERM_PROGRAM_VERSION;
      return version &&
        WEZTERM_BUILD_PATTERN.test(version) &&
        version.slice(0, 15) >= WEZTERM_MIN_BUILD_TIMESTAMP
        ? 'sextant'
        : 'half-block';
    }
    case undefined:
    default:
      return 'half-block';
  }
};

export const resolvePieRasterMode = (
  isTTY: boolean,
  colorLevel: number,
  env: NodeJS.ProcessEnv,
): PieRasterMode => {
  if (!isTTY || colorLevel === 0 || env.TERM === 'dumb') {
    return 'half-block';
  }

  const detail = env[PIE_DETAIL_ENV];
  if (detail === 'half-block') {
    return 'half-block';
  }
  if (detail === 'sextant') {
    return 'sextant';
  }
  if (detail === 'octant') {
    return 'octant';
  }

  const term = env.TERM ?? '';
  if (
    (env.TMUX?.length ?? 0) > 0 ||
    (env.STY?.length ?? 0) > 0 ||
    term === 'screen' ||
    term === 'tmux' ||
    term.startsWith('screen-') ||
    term.startsWith('tmux-') ||
    term.startsWith('screen.') ||
    term.startsWith('tmux.')
  ) {
    return 'half-block';
  }

  return getAutomaticRasterMode(env);
};
