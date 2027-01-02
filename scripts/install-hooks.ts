import {existsSync} from 'node:fs';
import {chmod, stat} from 'node:fs/promises';
import {join, resolve} from 'node:path';

/**
 * Repository-managed git hook installer.
 *
 * Points `core.hooksPath` at `.githooks` so the hooks travel with the
 * repository instead of relying on a Python `pre-commit` runtime. The
 * installer is idempotent, never overwrites an existing custom hooks path
 * silently, and skips cleanly when it is not safe to install:
 *
 * - `AGENT_EXPORTER_SKIP_HOOKS=1` (or `true`/`yes`) opts out explicitly.
 * - `CI=1`/`CI=true` opts out in CI.
 * - No `.git` entry (npm consumers, packaged releases) means no install.
 * - A linked git worktree is left alone because the shared repository config
 *   points hooks at the primary checkout; pass `--force` to opt in.
 */

export const HOOKS_DIRECTORY = '.githooks';
export const MANAGED_HOOKS: readonly string[] = [
  'pre-commit',
  'commit-msg',
  'pre-push',
];
export const SKIP_ENV_VARIABLE = 'AGENT_EXPORTER_SKIP_HOOKS';

export type InstallStatus =
  | 'installed'
  | 'already-installed'
  | 'skipped-env'
  | 'skipped-no-git'
  | 'skipped-linked-worktree'
  | 'conflict'
  | 'error';

export interface InstallResult {
  status: InstallStatus;
  message: string;
  hooksPath: string | undefined;
}

export interface InstallOptions {
  rootDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  force?: boolean;
}

export interface RepositoryState {
  gitPresent: boolean;
  linkedWorktree: boolean;
}

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runGit(args: readonly string[], cwd: string): GitResult {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    env: process.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    // spawnSync exitCode is null when the child dies by signal; fail closed.
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

export function isTruthyEnvironmentFlag(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function describeEnvironmentSkip(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (isTruthyEnvironmentFlag(env[SKIP_ENV_VARIABLE])) {
    return `skipped (${SKIP_ENV_VARIABLE} is set)`;
  }
  if (isTruthyEnvironmentFlag(env.CI)) {
    return 'skipped (CI environment)';
  }
  return undefined;
}

export async function inspectRepository(
  rootDir: string,
): Promise<RepositoryState> {
  const dotGit = join(rootDir, '.git');
  if (!existsSync(dotGit)) {
    return {gitPresent: false, linkedWorktree: false};
  }
  const info = await stat(dotGit);
  if (info.isFile()) {
    return {gitPresent: true, linkedWorktree: true};
  }
  if (!info.isDirectory()) {
    return {gitPresent: false, linkedWorktree: false};
  }
  const check = runGit(['rev-parse', '--is-inside-work-tree'], rootDir);
  return {
    gitPresent: check.exitCode === 0 && check.stdout === 'true',
    linkedWorktree: false,
  };
}

function readGitConfigValue(
  args: readonly string[],
  rootDir: string,
): string | undefined {
  const result = runGit(args, rootDir);
  if (result.exitCode !== 0) {
    return undefined;
  }
  const value = result.stdout.trim();
  return value.length > 0 ? value : undefined;
}

export function readConfiguredHooksPath(rootDir: string): string | undefined {
  return readGitConfigValue(
    ['config', '--local', '--get', 'core.hooksPath'],
    rootDir,
  );
}

export function readEffectiveHooksPath(rootDir: string): string | undefined {
  return readGitConfigValue(['config', '--get', 'core.hooksPath'], rootDir);
}

export async function installHooks(
  options: InstallOptions,
): Promise<InstallResult> {
  const env = options.env ?? process.env;
  const skip = describeEnvironmentSkip(env);
  if (skip !== undefined) {
    return {status: 'skipped-env', message: skip, hooksPath: undefined};
  }

  const repository = await inspectRepository(options.rootDir);
  if (!repository.gitPresent) {
    return {
      status: 'skipped-no-git',
      message:
        'skipped (no .git entry; npm consumer installs install no hooks)',
      hooksPath: undefined,
    };
  }
  if (repository.linkedWorktree && options.force !== true) {
    return {
      status: 'skipped-linked-worktree',
      message:
        'skipped (linked git worktree; run in the primary checkout or pass --force)',
      hooksPath: undefined,
    };
  }

  const hooksDir = join(options.rootDir, HOOKS_DIRECTORY);
  const missing: string[] = [];
  for (const hook of MANAGED_HOOKS) {
    const hookPath = join(hooksDir, hook);
    if (!existsSync(hookPath)) {
      missing.push(hook);
      continue;
    }
    await chmod(hookPath, 0o755);
  }
  if (missing.length > 0) {
    return {
      status: 'error',
      message: `missing hook script(s) in ${HOOKS_DIRECTORY}: ${missing.join(', ')}`,
      hooksPath: undefined,
    };
  }

  const localHooksPath = readConfiguredHooksPath(options.rootDir);
  if (localHooksPath === HOOKS_DIRECTORY) {
    return {
      status: 'already-installed',
      message: `core.hooksPath already points at ${HOOKS_DIRECTORY}`,
      hooksPath: localHooksPath,
    };
  }
  const effectiveHooksPath = readEffectiveHooksPath(options.rootDir);
  if (
    effectiveHooksPath !== undefined &&
    effectiveHooksPath !== HOOKS_DIRECTORY &&
    options.force !== true
  ) {
    return {
      status: 'conflict',
      message: `core.hooksPath is already set to "${effectiveHooksPath}"; leaving it untouched (rerun with --force to replace it)`,
      hooksPath: effectiveHooksPath,
    };
  }

  const write = runGit(
    ['config', '--local', 'core.hooksPath', HOOKS_DIRECTORY],
    options.rootDir,
  );
  if (write.exitCode !== 0) {
    return {
      status: 'error',
      message: `git config failed: ${write.stderr}`,
      hooksPath: undefined,
    };
  }
  return {
    status: 'installed',
    message: `core.hooksPath set to ${HOOKS_DIRECTORY}`,
    hooksPath: HOOKS_DIRECTORY,
  };
}

export function exitCodeForResult(
  result: InstallResult,
  strict: boolean,
): number {
  if (result.status === 'error') {
    return 1;
  }
  if (result.status === 'conflict' && strict) {
    return 1;
  }
  return 0;
}

export interface InstallCliOptions {
  rootDir: string;
  force: boolean;
  strict: boolean;
  quiet: boolean;
  help: boolean;
}

function requireValue(argv: readonly string[], index: number): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error('expected a value after option');
  }
  return value;
}

export function parseInstallArguments(
  argv: readonly string[],
  defaultRoot: string,
): InstallCliOptions {
  const options: InstallCliOptions = {
    rootDir: defaultRoot,
    force: false,
    strict: false,
    quiet: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--force') {
      options.force = true;
    } else if (arg === '--strict') {
      options.strict = true;
    } else if (arg === '--quiet') {
      options.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--root') {
      index += 1;
      options.rootDir = resolve(requireValue(argv, index));
    } else if (arg.startsWith('--root=')) {
      options.rootDir = resolve(arg.slice('--root='.length));
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  return options;
}

function printUsage(): void {
  console.log(`Usage: bun run install-hooks [options]

Points core.hooksPath at .githooks so the repository-managed hooks run.
Idempotent, and safe for npm consumer installs and CI.

Options:
  --root <dir>   Repository root to install hooks for (default: this checkout)
  --force        Replace an existing custom core.hooksPath, and install inside
                 a linked worktree
  --strict       Exit non-zero when a custom core.hooksPath is detected
  --quiet        Only print warnings and errors
  --help, -h     Print this help

Environment:
  AGENT_EXPORTER_SKIP_HOOKS=1   Skip installation (hooks also skip at runtime)
  CI=true                       Skip installation in CI
`);
}

async function main(): Promise<number> {
  let options: InstallCliOptions;
  try {
    options = parseInstallArguments(
      Bun.argv.slice(2),
      resolve(import.meta.dir, '..'),
    );
  } catch (error: unknown) {
    console.error(
      `install-hooks: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  if (options.help) {
    printUsage();
    return 0;
  }

  const result = await installHooks({
    rootDir: options.rootDir,
    force: options.force,
  });

  const isWarning = result.status === 'conflict' || result.status === 'error';
  if (!options.quiet || isWarning) {
    const stream = isWarning ? console.error : console.log;
    stream(`install-hooks: ${result.message}`);
  }
  return exitCodeForResult(result, options.strict);
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
