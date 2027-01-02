import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

import {
  HOOKS_DIRECTORY,
  SKIP_ENV_VARIABLE,
  describeEnvironmentSkip,
  exitCodeForResult,
  inspectRepository,
  installHooks,
  isTruthyEnvironmentFlag,
  parseInstallArguments,
  readConfiguredHooksPath,
  readEffectiveHooksPath,
} from './install-hooks';

const repositoryRoot = resolve(import.meta.dir, '..');
const hooksSource = join(repositoryRoot, HOOKS_DIRECTORY);
const temporaryDirectories: string[] = [];
const posixTest = test.skipIf(process.platform === 'win32');

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function cleanEnvironment(
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'CI' || key === SKIP_ENV_VARIABLE) {
      continue;
    }
    env[key] = value;
  }
  return {...env, ...overrides};
}

function run(
  command: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>> = cleanEnvironment(),
): CommandResult {
  const result = Bun.spawnSync([...command], {
    cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(cwd: string, args: readonly string[]): CommandResult {
  return run(['git', ...args], cwd);
}

function runHook(
  repoDir: string,
  hook: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = cleanEnvironment(),
): CommandResult {
  return run(
    ['sh', join(repoDir, HOOKS_DIRECTORY, hook), ...args],
    repoDir,
    env,
  );
}

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function createRepository(): Promise<string> {
  const directory = await createTemporaryDirectory('agent-exporter-repo-');
  const init = git(directory, ['init', '-q']);
  if (init.code !== 0) {
    throw new Error(`git init failed: ${init.stderr}`);
  }
  await cp(hooksSource, join(directory, HOOKS_DIRECTORY), {recursive: true});
  return directory;
}

async function commitFile(
  repoDir: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  git(repoDir, ['config', 'user.email', 'agent@example.com']);
  git(repoDir, ['config', 'user.name', 'Agent']);
  const absolute = join(repoDir, relativePath);
  await writeFile(absolute, contents, 'utf8');
  git(repoDir, ['add', relativePath]);
  const commit = git(repoDir, [
    'commit',
    '--no-gpg-sign',
    '-m',
    'chore: initial commit',
  ]);
  if (commit.code !== 0) {
    throw new Error(`git commit failed: ${commit.stderr}`);
  }
}

async function createBunStub(): Promise<Record<string, string>> {
  const directory = await createTemporaryDirectory('agent-exporter-bun-stub-');
  const binDirectory = join(directory, 'bin');
  await mkdir(binDirectory, {recursive: true});
  const stubPath = join(binDirectory, 'bun');
  await writeFile(
    stubPath,
    [
      '#!/bin/sh',
      'tool=$2',
      'shift 2',
      'case "$tool" in',
      '  prettier)',
      "    sed 's/FMT_BAD/FMT_OK/g'",
      '    ;;',
      '  eslint)',
      '    input=$(cat)',
      '    case "$input" in',
      '      *LINT_BAD*)',
      "        printf 'lint failure\\n' >&2",
      '        exit 1',
      '        ;;',
      '    esac',
      '    exit 0',
      '    ;;',
      '  *)',
      '    printf "unexpected bun stub invocation: %s\\n" "$tool" >&2',
      '    exit 2',
      '    ;;',
      'esac',
      '',
    ].join('\n'),
    'utf8',
  );
  await chmod(stubPath, 0o755);
  return cleanEnvironment({
    PATH: `${binDirectory}:${process.env.PATH ?? ''}`,
  });
}

let previousGitConfigGlobal: string | undefined;
let previousGitConfigNoSystem: string | undefined;

beforeAll(async () => {
  const directory = await createTemporaryDirectory('agent-exporter-gitconfig-');
  const isolatedGitConfigGlobal = join(directory, 'global.gitconfig');
  await writeFile(isolatedGitConfigGlobal, '', 'utf8');
  previousGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  previousGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = isolatedGitConfigGlobal;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(async () => {
  if (previousGitConfigGlobal === undefined) {
    delete process.env.GIT_CONFIG_GLOBAL;
  } else {
    process.env.GIT_CONFIG_GLOBAL = previousGitConfigGlobal;
  }
  if (previousGitConfigNoSystem === undefined) {
    delete process.env.GIT_CONFIG_NOSYSTEM;
  } else {
    process.env.GIT_CONFIG_NOSYSTEM = previousGitConfigNoSystem;
  }
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

describe('environment opt-out', () => {
  test('recognizes documented truthy values', () => {
    expect(isTruthyEnvironmentFlag(undefined)).toBe(false);
    expect(isTruthyEnvironmentFlag('')).toBe(false);
    expect(isTruthyEnvironmentFlag('0')).toBe(false);
    expect(isTruthyEnvironmentFlag('1')).toBe(true);
    expect(isTruthyEnvironmentFlag('TRUE')).toBe(true);
    expect(isTruthyEnvironmentFlag(' yes ')).toBe(true);
  });

  test('reports the skip reason', () => {
    expect(describeEnvironmentSkip({})).toBeUndefined();
    expect(describeEnvironmentSkip({CI: 'true'})).toContain('CI');
    expect(describeEnvironmentSkip({[SKIP_ENV_VARIABLE]: '1'})).toContain(
      SKIP_ENV_VARIABLE,
    );
  });

  test('explicit skip wins over CI', () => {
    const reason = describeEnvironmentSkip({
      CI: 'true',
      [SKIP_ENV_VARIABLE]: '1',
    });
    expect(reason).toContain(SKIP_ENV_VARIABLE);
  });
});

describe('installer', () => {
  test('installs an isolated checkout idempotently', async () => {
    const repository = await createRepository();
    const first = await installHooks({rootDir: repository, env: {}});
    expect(first.status).toBe('installed');
    expect(first.hooksPath).toBe(HOOKS_DIRECTORY);
    expect(readConfiguredHooksPath(repository)).toBe(HOOKS_DIRECTORY);

    const second = await installHooks({rootDir: repository, env: {}});
    expect(second.status).toBe('already-installed');

    for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
      const info = await stat(join(repository, HOOKS_DIRECTORY, hook));
      expect(info.mode & 0o111).not.toBe(0);
    }
  });

  test('skips when no .git entry is present', async () => {
    const directory = await createTemporaryDirectory(
      'agent-exporter-consumer-',
    );
    await cp(hooksSource, join(directory, HOOKS_DIRECTORY), {recursive: true});
    const result = await installHooks({rootDir: directory, env: {}});
    expect(result.status).toBe('skipped-no-git');
    expect(readConfiguredHooksPath(directory)).toBeUndefined();
  });

  test('skips from environment flags before touching git config', async () => {
    const repository = await createRepository();
    const ciSkip = await installHooks({rootDir: repository, env: {CI: 'true'}});
    expect(ciSkip.status).toBe('skipped-env');
    const explicitSkip = await installHooks({
      rootDir: repository,
      env: {[SKIP_ENV_VARIABLE]: '1'},
    });
    expect(explicitSkip.status).toBe('skipped-env');
    expect(readConfiguredHooksPath(repository)).toBeUndefined();
  });

  test('preserves a custom hooks path unless forced', async () => {
    const repository = await createRepository();
    git(repository, ['config', '--local', 'core.hooksPath', '.husky']);

    const conflict = await installHooks({rootDir: repository, env: {}});
    expect(conflict.status).toBe('conflict');
    expect(conflict.hooksPath).toBe('.husky');
    expect(readConfiguredHooksPath(repository)).toBe('.husky');
    expect(exitCodeForResult(conflict, false)).toBe(0);
    expect(exitCodeForResult(conflict, true)).toBe(1);

    const forced = await installHooks({
      rootDir: repository,
      env: {},
      force: true,
    });
    expect(forced.status).toBe('installed');
    expect(readConfiguredHooksPath(repository)).toBe(HOOKS_DIRECTORY);
  });

  test('detects a custom hooks path inherited from global config', async () => {
    const configDirectory = await createTemporaryDirectory(
      'agent-exporter-global-config-',
    );
    const globalConfigPath = join(configDirectory, 'gitconfig');
    await writeFile(
      globalConfigPath,
      '[core]\n\thooksPath = .global-hooks\n',
      'utf8',
    );
    const currentGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
    try {
      const repository = await createRepository();
      expect(readConfiguredHooksPath(repository)).toBeUndefined();
      expect(readEffectiveHooksPath(repository)).toBe('.global-hooks');

      const conflict = await installHooks({rootDir: repository, env: {}});
      expect(conflict.status).toBe('conflict');
      expect(conflict.hooksPath).toBe('.global-hooks');
      expect(readConfiguredHooksPath(repository)).toBeUndefined();

      const forced = await installHooks({
        rootDir: repository,
        env: {},
        force: true,
      });
      expect(forced.status).toBe('installed');
      expect(readConfiguredHooksPath(repository)).toBe(HOOKS_DIRECTORY);

      const repeat = await installHooks({rootDir: repository, env: {}});
      expect(repeat.status).toBe('already-installed');
    } finally {
      if (currentGlobalConfig === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL;
      } else {
        process.env.GIT_CONFIG_GLOBAL = currentGlobalConfig;
      }
    }
  });

  test('leaves linked worktrees alone unless forced', async () => {
    const repository = await createRepository();
    await commitFile(repository, 'README.md', '# Fixture\n');
    const worktreeParent = await createTemporaryDirectory(
      'agent-exporter-worktree-',
    );
    const worktreePath = join(worktreeParent, 'linked');
    const added = git(repository, ['worktree', 'add', worktreePath]);
    expect(added.code).toBe(0);

    const state = await inspectRepository(worktreePath);
    expect(state.gitPresent).toBe(true);
    expect(state.linkedWorktree).toBe(true);

    const skipped = await installHooks({rootDir: worktreePath, env: {}});
    expect(skipped.status).toBe('skipped-linked-worktree');

    await cp(hooksSource, join(worktreePath, HOOKS_DIRECTORY), {
      recursive: true,
    });

    const forced = await installHooks({
      rootDir: worktreePath,
      env: {},
      force: true,
    });
    expect(forced.status).toBe('installed');
  });

  test('reports missing hook scripts instead of installing', async () => {
    const repository = await createRepository();
    await rm(join(repository, HOOKS_DIRECTORY, 'pre-push'));
    const result = await installHooks({rootDir: repository, env: {}});
    expect(result.status).toBe('error');
    expect(result.message).toContain('pre-push');
    expect(exitCodeForResult(result, false)).toBe(1);
  });

  test('cli installs, repeats, and honors --strict', async () => {
    const repository = await createRepository();
    const script = join(repositoryRoot, 'scripts', 'install-hooks.ts');

    const first = run(['bun', script, '--root', repository], repositoryRoot);
    expect(first.code).toBe(0);
    expect(readConfiguredHooksPath(repository)).toBe(HOOKS_DIRECTORY);

    const repeat = run(
      ['bun', script, '--root', repository, '--quiet'],
      repositoryRoot,
    );
    expect(repeat.code).toBe(0);
    expect(repeat.stdout.trim()).toBe('');

    git(repository, ['config', '--local', 'core.hooksPath', '.husky']);
    const strict = run(
      ['bun', script, '--root', repository, '--strict'],
      repositoryRoot,
    );
    expect(strict.code).toBe(1);
    expect(strict.stderr).toContain('.husky');
  });

  test('parses cli arguments', () => {
    const options = parseInstallArguments(
      ['--root', '/tmp/example', '--force', '--strict', '--quiet'],
      repositoryRoot,
    );
    expect(options.rootDir).toBe('/tmp/example');
    expect(options.force).toBe(true);
    expect(options.strict).toBe(true);
    expect(options.quiet).toBe(true);
    expect(() => parseInstallArguments(['--nope'], repositoryRoot)).toThrow();
  });
});

describe('commit-msg hook', () => {
  const accepted = [
    'feat(cli): add export command',
    'fix: handle empty database',
    'chore(tooling): establish audit contract',
    'refactor(core)!: drop legacy adapter',
    "Merge branch 'dev' into main",
    'Revert "feat(cli): add export command"',
    'fixup! feat(cli): add export command',
    'squash! fix: handle empty database',
    'v1.4.5',
    'v1.4.5-rc.1',
    'v1.4.5+build.1',
  ];
  const rejected = [
    'add stuff',
    'Feat: capitalized type',
    'feat(cli) missing colon',
    'chore(): empty scope',
    'updated docs.',
    'v1.4.5 update dependencies',
  ];

  posixTest(
    'accepts conventional subjects and documented exceptions',
    async () => {
      const repository = await createRepository();
      for (const [index, subject] of accepted.entries()) {
        const messagePath = join(repository, `message-${index}.txt`);
        await writeFile(messagePath, `${subject}\n`, 'utf8');
        const result = runHook(repository, 'commit-msg', [messagePath]);
        expect(`${subject} -> ${result.stderr}`).toBe(`${subject} -> `);
        expect(result.code).toBe(0);
      }
    },
  );

  posixTest('rejects non conventional subjects', async () => {
    const repository = await createRepository();
    for (const [index, subject] of rejected.entries()) {
      const messagePath = join(repository, `bad-${index}.txt`);
      await writeFile(messagePath, `${subject}\n`, 'utf8');
      const result = runHook(repository, 'commit-msg', [messagePath]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('Conventional Commits');
      expect(result.stderr).toContain(subject);
    }
  });

  posixTest('reads the subject past comment lines', async () => {
    const repository = await createRepository();
    const messagePath = join(repository, 'commented.txt');
    await writeFile(
      messagePath,
      ['# Please enter the commit message', '', 'feat: real subject', ''].join(
        '\n',
      ),
      'utf8',
    );
    expect(runHook(repository, 'commit-msg', [messagePath]).code).toBe(0);
  });

  posixTest('rejects an empty message', async () => {
    const repository = await createRepository();
    const messagePath = join(repository, 'empty.txt');
    await writeFile(messagePath, '\n\n', 'utf8');
    const result = runHook(repository, 'commit-msg', [messagePath]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('empty commit message');
  });

  posixTest('skips when opt-out is requested', async () => {
    const repository = await createRepository();
    const messagePath = join(repository, 'skipped.txt');
    await writeFile(messagePath, 'not conventional\n', 'utf8');
    for (const value of ['1', 'yes', ' TRUE ']) {
      const result = runHook(
        repository,
        'commit-msg',
        [messagePath],
        cleanEnvironment({[SKIP_ENV_VARIABLE]: value}),
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('skipped');
    }
  });
});

describe('pre-commit hook', () => {
  posixTest('passes on clean staged content', async () => {
    const repository = await createRepository();
    await writeFile(join(repository, 'notes.md'), '# Notes\n', 'utf8');
    git(repository, ['add', 'notes.md']);
    const result = runHook(repository, 'pre-commit');
    expect(result.code).toBe(0);
  });

  posixTest('fails on staged conflict markers', async () => {
    const repository = await createRepository();
    await writeFile(
      join(repository, 'conflicted.txt'),
      [
        'kept',
        `${'<'.repeat(7)} HEAD`,
        'other',
        `${'>'.repeat(7)} dev`,
        '',
      ].join('\n'),
      'utf8',
    );
    git(repository, ['add', 'conflicted.txt']);
    const result = runHook(repository, 'pre-commit');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('conflict marker');
    expect(result.stderr).toContain('conflicted.txt');
  });

  posixTest('fails on staged private key material', async () => {
    const repository = await createRepository();
    const header = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('');
    await writeFile(
      join(repository, 'secret.pem'),
      `${header}\nbody\n`,
      'utf8',
    );
    git(repository, ['add', 'secret.pem']);
    const result = runHook(repository, 'pre-commit');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('private key');
  });

  posixTest('fails on oversized staged files', async () => {
    const repository = await createRepository();
    await writeFile(
      join(repository, 'large.txt'),
      `${'a'.repeat(600_000)}\n`,
      'utf8',
    );
    git(repository, ['add', 'large.txt']);
    const result = runHook(repository, 'pre-commit');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('too large');
  });

  posixTest('ignores unstaged changes', async () => {
    const repository = await createRepository();
    await writeFile(join(repository, 'clean.txt'), 'clean\n', 'utf8');
    await writeFile(
      join(repository, 'unrelated.txt'),
      `${'<'.repeat(7)} HEAD\n`,
      'utf8',
    );
    git(repository, ['add', 'clean.txt']);
    expect(runHook(repository, 'pre-commit').code).toBe(0);
  });

  posixTest('skips when opt-out is requested', async () => {
    const repository = await createRepository();
    await writeFile(
      join(repository, 'conflicted.txt'),
      `${'<'.repeat(7)} HEAD\n`,
      'utf8',
    );
    git(repository, ['add', 'conflicted.txt']);
    for (const value of ['1', 'yes', ' TRUE ']) {
      const result = runHook(
        repository,
        'pre-commit',
        [],
        cleanEnvironment({[SKIP_ENV_VARIABLE]: value}),
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('skipped');
    }
  });

  posixTest('skips for truthy CI values', async () => {
    const repository = await createRepository();
    await writeFile(
      join(repository, 'conflicted.txt'),
      `${'<'.repeat(7)} HEAD\n`,
      'utf8',
    );
    git(repository, ['add', 'conflicted.txt']);
    const result = runHook(
      repository,
      'pre-commit',
      [],
      cleanEnvironment({CI: ' yes '}),
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('skipped (CI)');
  });

  posixTest('does not rewrite staged content', async () => {
    const repository = await createRepository();
    const path = join(repository, 'needs-format.ts');
    const unformatted = 'export const value = {a:1};\n';
    await writeFile(path, unformatted, 'utf8');
    git(repository, ['add', 'needs-format.ts']);
    await writeFile(path, `${unformatted}export const later = 2;\n`, 'utf8');
    runHook(repository, 'pre-commit');
    expect(await readFile(path, 'utf8')).toBe(
      `${unformatted}export const later = 2;\n`,
    );
    const staged = git(repository, ['show', ':needs-format.ts']);
    expect(staged.stdout).toBe(unformatted);
  });

  posixTest('checks the staged blob instead of the working tree', async () => {
    const repository = await createRepository();
    const environment = await createBunStub();
    await writeFile(
      join(repository, 'package.json'),
      '{"name": "fixture", "private": true}\n',
      'utf8',
    );
    const path = join(repository, 'staged.ts');
    await writeFile(path, 'export const value = FMT_BAD;\n', 'utf8');
    git(repository, ['add', 'package.json', 'staged.ts']);
    await writeFile(path, 'export const value = FMT_OK;\n', 'utf8');

    const result = runHook(repository, 'pre-commit', [], environment);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('formatting issues');
    expect(result.stderr).toContain('staged.ts');
    expect(await readFile(path, 'utf8')).toBe('export const value = FMT_OK;\n');
    expect(git(repository, ['show', ':staged.ts']).stdout).toBe(
      'export const value = FMT_BAD;\n',
    );
  });

  posixTest(
    'passes when the staged blob is valid despite working tree edits',
    async () => {
      const repository = await createRepository();
      const environment = await createBunStub();
      await writeFile(
        join(repository, 'package.json'),
        '{"name": "fixture", "private": true}\n',
        'utf8',
      );
      const path = join(repository, 'staged.ts');
      await writeFile(path, 'export const value = FMT_OK;\n', 'utf8');
      git(repository, ['add', 'package.json', 'staged.ts']);
      await writeFile(path, 'export const value = LINT_BAD;\n', 'utf8');

      const result = runHook(repository, 'pre-commit', [], environment);
      expect(result.code).toBe(0);
    },
  );

  posixTest(
    'fails on staged lint issues even when the working tree is fixed',
    async () => {
      const repository = await createRepository();
      const environment = await createBunStub();
      await writeFile(
        join(repository, 'package.json'),
        '{"name": "fixture", "private": true}\n',
        'utf8',
      );
      const path = join(repository, 'staged.ts');
      await writeFile(path, 'export const value = LINT_BAD;\n', 'utf8');
      git(repository, ['add', 'package.json', 'staged.ts']);
      await writeFile(path, 'export const value = 1;\n', 'utf8');

      const result = runHook(repository, 'pre-commit', [], environment);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('lint issues');
      expect(result.stderr).toContain('staged.ts');
    },
  );

  posixTest('checks staged files deleted from the working tree', async () => {
    const repository = await createRepository();
    await commitFile(repository, 'removed.txt', 'clean\n');
    await writeFile(
      join(repository, 'removed.txt'),
      `${'<'.repeat(7)} HEAD\n`,
      'utf8',
    );
    git(repository, ['add', 'removed.txt']);
    await rm(join(repository, 'removed.txt'));

    const result = runHook(repository, 'pre-commit');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('conflict marker');
    expect(result.stderr).toContain('removed.txt');
  });

  posixTest('allows editing the pre-commit hook itself', async () => {
    const repository = await createRepository();
    const hookPath = join(repository, HOOKS_DIRECTORY, 'pre-commit');
    const original = await readFile(hookPath, 'utf8');
    await writeFile(hookPath, `${original}# edited without secrets\n`, 'utf8');
    git(repository, ['add', join(HOOKS_DIRECTORY, 'pre-commit')]);

    const result = runHook(repository, 'pre-commit');
    expect(result.code).toBe(0);
  });

  posixTest('honors audit:allow-secret for private key material', async () => {
    const repository = await createRepository();
    const header = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('');
    await writeFile(
      join(repository, 'allowed.pem'),
      `${header} // audit:allow-secret\nbody\n`,
      'utf8',
    );
    git(repository, ['add', 'allowed.pem']);

    const result = runHook(repository, 'pre-commit');
    expect(result.code).toBe(0);
  });
});

describe('pre-push hook', () => {
  posixTest('skips without a package manifest', async () => {
    const repository = await createRepository();
    const result = runHook(repository, 'pre-push');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('skipped (no package.json)');
  });

  posixTest('runs the repository audit script', async () => {
    const repository = await createRepository();
    await writeFile(
      join(repository, 'package.json'),
      `${JSON.stringify(
        {name: 'fixture', private: true, scripts: {audit: 'exit 0'}},
        null,
        2,
      )}\n`,
      'utf8',
    );
    const result = runHook(repository, 'pre-push');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('pre-push: running bun run audit');
  });

  posixTest('propagates audit failures', async () => {
    const repository = await createRepository();
    await writeFile(
      join(repository, 'package.json'),
      `${JSON.stringify(
        {name: 'fixture', private: true, scripts: {audit: 'exit 3'}},
        null,
        2,
      )}\n`,
      'utf8',
    );
    const result = runHook(repository, 'pre-push');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('audit failed');
  });

  posixTest('skips when opt-out is requested', async () => {
    const repository = await createRepository();
    for (const value of ['1', 'yes', ' TRUE ']) {
      const result = runHook(
        repository,
        'pre-push',
        [],
        cleanEnvironment({[SKIP_ENV_VARIABLE]: value}),
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('skipped');
    }
  });
});
