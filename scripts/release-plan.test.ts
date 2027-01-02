import {writeFileSync} from 'node:fs';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, test} from 'bun:test';

import {
  RELEASE_DEV_BRANCH,
  RELEASE_STABLE_BRANCH,
  createReleaseEngineOptions,
} from './release-config';
import {
  createPlanningEnvironment,
  describeReleaseEngine,
  planRelease,
  readOriginUrl,
} from './release-plan';

/**
 * The planner is exercised against disposable local repositories with a local
 * bare origin. The origin is reached through an `insteadOf` rewrite from a
 * GitHub-shaped URL so the engine builds realistic release notes without any
 * network access or credential.
 */

const REQUIRED_GATEWAY = 'https://github.com/ihatenodejs/agent-exporter';
const BASE_TAG = 'v1.0.4';
const temporaryDirectories: string[] = [];
const engine = describeReleaseEngine();
const planTest = test.skipIf(!engine.installed);

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ReleaseFixture {
  readonly origin: string;
  readonly work: string;
  checkout(branch: string): void;
  commit(message: string, file?: string): void;
  createBranch(branch: string): void;
  git(cwd: string, args: readonly string[]): string;
  merge(branch: string): void;
  originRefs(): string;
  push(): void;
  tag(name: string): void;
}

function baseEnvironment(root: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return {
    ...environment,
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_SYSTEM: join(root, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
}

function run(
  command: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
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

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function createFixture(): Promise<ReleaseFixture> {
  const root = await createTemporaryDirectory('agent-exporter-release-plan-');
  await writeFile(join(root, 'gitconfig'), '', 'utf8');
  const environment = baseEnvironment(root);
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');

  const git = (cwd: string, args: readonly string[]): string => {
    const result = run(['git', ...args], cwd, environment);
    if (result.code !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`,
      );
    }
    return result.stdout.trim();
  };

  await mkdir(origin, {recursive: true});
  git(root, ['init', '-q', '--bare', '-b', RELEASE_STABLE_BRANCH, origin]);
  git(root, ['init', '-q', '-b', RELEASE_STABLE_BRANCH, work]);
  git(work, ['config', 'user.email', 'release-tests@example.com']);
  git(work, ['config', 'user.name', 'Release Tests']);
  git(work, ['remote', 'add', 'origin', REQUIRED_GATEWAY]);
  git(work, ['config', `url.file://${origin}.insteadOf`, REQUIRED_GATEWAY]);
  git(work, ['config', 'tag.gpgsign', 'false']);

  let commitCount = 0;
  const commit = (message: string, file?: string): void => {
    commitCount += 1;
    const relativePath = file ?? `change-${commitCount}.txt`;
    writeFileSync(join(work, relativePath), `${message}\n`);
    git(work, ['add', relativePath]);
    git(work, ['commit', '-q', '-m', message]);
  };

  commit('chore: initial commit', 'README.md');
  git(work, ['tag', BASE_TAG]);
  git(work, ['push', '-q', '-u', 'origin', RELEASE_STABLE_BRANCH, '--tags']);
  git(work, ['checkout', '-q', '-b', RELEASE_DEV_BRANCH]);
  git(work, ['push', '-q', '-u', 'origin', RELEASE_DEV_BRANCH]);

  return {
    origin,
    work,
    checkout(branch: string): void {
      git(work, ['checkout', '-q', branch]);
    },
    commit,
    createBranch(branch: string): void {
      git(work, ['checkout', '-q', '-b', branch]);
    },
    git,
    merge(branch: string): void {
      git(work, ['merge', '--no-edit', branch]);
    },
    originRefs(): string {
      return git(origin, ['for-each-ref', '--format=%(refname) %(objectname)']);
    },
    push(): void {
      git(work, ['push', '-q', 'origin', 'HEAD']);
    },
    tag(name: string): void {
      git(work, ['tag', name]);
    },
  };
}

async function expectRejection(
  promise: Promise<unknown>,
  expected: string,
): Promise<void> {
  let message = 'the call did not reject';
  try {
    await promise;
  } catch (error: unknown) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain(expected);
}

afterAll(async () => {
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

describe('release engine contract', () => {
  test('plans in dry-run mode without a publish plugin', () => {
    const options = createReleaseEngineOptions('https://example.invalid/r');
    expect(options.dryRun).toBe(true);
    expect(options.ci).toBe(false);
    expect(options.repositoryUrl).toBe('https://example.invalid/r');
    expect(options.tagFormat).toBe('v${version}');
    expect(options.branches.map((branch) => branch.name)).toEqual([
      RELEASE_STABLE_BRANCH,
      RELEASE_DEV_BRANCH,
    ]);
    expect(options.plugins).toHaveLength(2);
    expect(options.plugins).not.toContain('@semantic-release/npm');
    expect(options.plugins).not.toContain('@semantic-release/github');
    expect(options.plugins).not.toContain('@semantic-release/git');
  });

  test('returns fresh plugin and branch objects for every plan', () => {
    const first = createReleaseEngineOptions();
    const second = createReleaseEngineOptions();
    expect(first.branches).not.toBe(second.branches);
    expect(first.branches[0]).not.toBe(second.branches[0]);
    expect(first.plugins).not.toBe(second.plugins);
  });

  test('reports whether the isolated toolchain is installed', () => {
    expect(engine.entry).toContain('release-tooling');
    expect(engine.entry).toContain('semantic-release');
    expect(typeof engine.installed).toBe('boolean');
  });

  test('drops CI markers and credentials from the planning environment', () => {
    const environment = createPlanningEnvironment({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      TMPDIR: '/tmp/planner',
      TEMP: '/tmp/planner',
      TMP: '/tmp/planner',
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      GIT_CREDENTIALS: 'audit:allow-secret',
      GH_TOKEN: 'audit:allow-secret',
      GITHUB_TOKEN: 'audit:allow-secret',
      GL_TOKEN: 'audit:allow-secret',
      GITLAB_TOKEN: 'audit:allow-secret',
      BB_TOKEN: 'audit:allow-secret',
      BB_TOKEN_BASIC_AUTH: 'audit:allow-secret',
      BITBUCKET_TOKEN: 'audit:allow-secret',
      BITBUCKET_TOKEN_BASIC_AUTH: 'audit:allow-secret',
      NPM_TOKEN: 'audit:allow-secret',
      GIT_ASKPASS: '/usr/local/bin/askpass',
    });
    expect(environment).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      TMPDIR: '/tmp/planner',
      TEMP: '/tmp/planner',
      TMP: '/tmp/planner',
    });
  });
});

describe('release plan branch guard', () => {
  test('rejects a dev plan when the stable release branch is checked out', async () => {
    const fixture = await createFixture();
    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.commit('feat: add the export command');
    await expectRejection(
      planRelease({repositoryPath: fixture.work, channel: 'dev'}),
      `requested channel "dev" does not match branch "${RELEASE_STABLE_BRANCH}" (channel "stable")`,
    );
  });

  test('rejects a non-release branch', async () => {
    const fixture = await createFixture();
    fixture.createBranch('feature/not-a-release');
    await expectRejection(
      planRelease({repositoryPath: fixture.work, channel: 'stable'}),
      'requested channel "stable" does not match branch "feature/not-a-release" (channel non-release)',
    );
  });

  test('rejects a detached HEAD checkout', async () => {
    const fixture = await createFixture();
    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.git(fixture.work, ['checkout', '-q', '--detach', 'HEAD']);
    await expectRejection(
      planRelease({repositoryPath: fixture.work, channel: 'stable'}),
      'detached HEAD',
    );
  });
});

describe(`planRelease${engine.installed ? '' : ' (release-tooling is not installed)'}`, () => {
  planTest(
    'bumps a minor version for a feature on the stable branch',
    async () => {
      const fixture = await createFixture();
      fixture.checkout(RELEASE_STABLE_BRANCH);
      fixture.commit('feat: add the export command');

      const plan = await planRelease({
        repositoryPath: fixture.work,
        channel: 'stable',
      });

      expect(plan.hasRelease).toBe(true);
      expect(plan.nextVersion).toBe('1.1.0');
      expect(plan.nextTag).toBe('v1.1.0');
      expect(plan.lastTag).toBe(BASE_TAG);
      expect(plan.lastVersion).toBe('1.0.4');
      expect(plan.commitsCount).toBe(1);
      expect(plan.releaseNotes).toContain('add the export command');
    },
  );

  planTest(
    'bumps a minor prerelease for a feature on the dev branch',
    async () => {
      const fixture = await createFixture();
      fixture.commit('feat: add the export command');

      const plan = await planRelease({
        repositoryPath: fixture.work,
        channel: 'dev',
      });

      expect(plan.hasRelease).toBe(true);
      expect(plan.nextVersion).toBe('1.1.0-dev.1');
      expect(plan.nextTag).toBe('v1.1.0-dev.1');
      expect(plan.lastTag).toBe(BASE_TAG);
    },
  );

  for (const [label, message] of [
    ['a fix', 'fix: correct the token total'],
    ['a performance change', 'perf: cache the pricing lookup'],
    ['a dependency fix', 'fix(deps): bump commander'],
  ] as const) {
    planTest(`bumps a patch version for ${label}`, async () => {
      const fixture = await createFixture();
      fixture.checkout(RELEASE_STABLE_BRANCH);
      fixture.commit(message);
      const stable = await planRelease({
        repositoryPath: fixture.work,
        channel: 'stable',
      });
      expect(stable.nextVersion).toBe('1.0.5');
      expect(stable.nextTag).toBe('v1.0.5');

      fixture.checkout(RELEASE_DEV_BRANCH);
      fixture.git(fixture.work, ['merge', '--no-edit', RELEASE_STABLE_BRANCH]);
      const dev = await planRelease({
        repositoryPath: fixture.work,
        channel: 'dev',
      });
      expect(dev.nextVersion).toBe('1.0.5-dev.1');
      expect(dev.nextTag).toBe('v1.0.5-dev.1');
    });
  }

  planTest('bumps a major version for a breaking change marker', async () => {
    const fixture = await createFixture();
    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.commit('feat!: drop the legacy export format');

    const plan = await planRelease({
      repositoryPath: fixture.work,
      channel: 'stable',
    });

    expect(plan.nextVersion).toBe('2.0.0');
    expect(plan.nextTag).toBe('v2.0.0');
  });

  planTest('bumps a major version for a BREAKING CHANGE footer', async () => {
    const fixture = await createFixture();
    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.commit(
      'feat: replace the exporter\n\nBREAKING CHANGE: the JSON shape changed',
    );

    const stable = await planRelease({
      repositoryPath: fixture.work,
      channel: 'stable',
    });
    expect(stable.nextVersion).toBe('2.0.0');

    fixture.checkout(RELEASE_DEV_BRANCH);
    fixture.git(fixture.work, ['merge', '--no-edit', RELEASE_STABLE_BRANCH]);
    const dev = await planRelease({
      repositoryPath: fixture.work,
      channel: 'dev',
    });
    expect(dev.nextVersion).toBe('2.0.0-dev.1');
  });

  for (const message of [
    'docs: describe the export formats',
    'test: cover the pricing fallback',
    'ci: pin the checkout action',
    'chore: refresh editor settings',
    'refactor: split the aggregator',
  ]) {
    planTest(`releases nothing for ${message.split(':')[0]}:`, async () => {
      const fixture = await createFixture();
      fixture.checkout(RELEASE_STABLE_BRANCH);
      fixture.commit(message);

      const stable = await planRelease({
        repositoryPath: fixture.work,
        channel: 'stable',
      });
      expect(stable.hasRelease).toBe(false);
      expect(stable.nextVersion).toBeUndefined();
      expect(stable.nextTag).toBeUndefined();
      expect(stable.releaseNotes).toBeUndefined();

      fixture.checkout(RELEASE_DEV_BRANCH);
      fixture.merge(RELEASE_STABLE_BRANCH);
      const dev = await planRelease({
        repositoryPath: fixture.work,
        channel: 'dev',
      });
      expect(dev.hasRelease).toBe(false);
    });
  }

  planTest(
    'treats a generated release metadata commit as non-releasable',
    async () => {
      const fixture = await createFixture();
      fixture.checkout(RELEASE_STABLE_BRANCH);
      fixture.commit('chore(release): v1.1.0 [skip ci]');

      const plan = await planRelease({
        repositoryPath: fixture.work,
        channel: 'stable',
      });

      expect(plan.hasRelease).toBe(false);
    },
  );

  planTest(
    'collapses several feature pull requests into one minor release',
    async () => {
      const fixture = await createFixture();
      fixture.checkout(RELEASE_STABLE_BRANCH);
      fixture.commit('feat: add the tokens command');
      fixture.commit('feat: add the costs command');
      fixture.commit('feat(cli): add the providers command');

      const plan = await planRelease({
        repositoryPath: fixture.work,
        channel: 'stable',
      });

      expect(plan.hasRelease).toBe(true);
      expect(plan.nextVersion).toBe('1.1.0');
      expect(plan.commitsCount).toBe(3);
    },
  );

  planTest('promotes a dev prerelease to the stable version', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command');
    fixture.tag('v1.1.0-dev.1');
    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.merge(RELEASE_DEV_BRANCH);

    const plan = await planRelease({
      repositoryPath: fixture.work,
      channel: 'stable',
    });

    expect(plan.hasRelease).toBe(true);
    expect(plan.nextVersion).toBe('1.1.0');
    expect(plan.lastVersion).toBe('1.0.4');
  });

  planTest('leaves the bare origin untouched', async () => {
    const fixture = await createFixture();
    const before = fixture.originRefs();

    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.commit('feat: add the export command');
    const stable = await planRelease({
      repositoryPath: fixture.work,
      channel: 'stable',
    });
    expect(stable.hasRelease).toBe(true);

    fixture.checkout(RELEASE_DEV_BRANCH);
    fixture.commit('fix: correct the token total');
    const dev = await planRelease({
      repositoryPath: fixture.work,
      channel: 'dev',
    });

    expect(dev.hasRelease).toBe(true);
    expect(fixture.originRefs()).toBe(before);
    expect(fixture.git(fixture.origin, ['tag', '-l'])).toBe(BASE_TAG);
    expect(fixture.git(fixture.origin, ['for-each-ref', 'refs/notes'])).toBe(
      '',
    );
  });

  planTest('reads the origin URL from the checkout', async () => {
    const fixture = await createFixture();
    expect(readOriginUrl(fixture.work)).toBe(REQUIRED_GATEWAY);
    expect(readOriginUrl(join(fixture.work, 'missing'))).toBeUndefined();
  });

  planTest('rejects a checkout without an origin remote', async () => {
    const root = await createTemporaryDirectory('agent-exporter-no-origin-');
    await writeFile(join(root, 'gitconfig'), '', 'utf8');
    const environment = baseEnvironment(root);
    const result = run(
      ['git', 'init', '-q', '-b', RELEASE_STABLE_BRANCH, root],
      root,
      environment,
    );
    expect(result.code).toBe(0);
    await expectRejection(
      planRelease({repositoryPath: root, channel: 'stable'}),
      'origin',
    );
  });
});
