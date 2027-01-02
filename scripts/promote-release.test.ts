import {writeFileSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, test} from 'bun:test';

import {
  createGateProbe,
  defaultCommandRunner,
  normalizeCommitSha,
  parsePromotionArguments,
  promoteRelease,
  type CommandResult,
  type CommandRunner,
} from './promote-release';
import {
  RELEASE_DEV_BRANCH,
  RELEASE_INTEGRATION_BRANCH,
  RELEASE_PRODUCTION_BRANCH,
  RELEASE_STABLE_BRANCH,
  promotionTargetForChannel,
  type ReleaseChannel,
} from './release-config';
import {ACTIONS_INTEGRATION_ID, GATE_CHECK_NAME} from './rulesets';

/**
 * Promotion is exercised against disposable local repositories with a local bare
 * origin. The GitHub check-run lookup is mocked at the command runner boundary,
 * so nothing here reaches the network, pushes a shared branch, or publishes.
 */

const temporaryDirectories: string[] = [];

interface PromotionFixture {
  readonly origin: string;
  readonly work: string;
  checkout(branch: string): void;
  commit(message: string, file: string, contents: string): void;
  git(cwd: string, args: readonly string[]): string;
  head(branch: string): string;
  originCommit(branch: string): string;
  push(branch: string): void;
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

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function createFixture(): Promise<PromotionFixture> {
  const root = await createTemporaryDirectory('agent-exporter-promote-');
  writeFileSync(join(root, 'gitconfig'), '', 'utf8');
  const environment = baseEnvironment(root);
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');

  const git = (cwd: string, args: readonly string[]): string => {
    const result = Bun.spawnSync(['git', ...args], {
      cwd,
      env: environment,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed in ${cwd}: ${result.stderr.toString()}`,
      );
    }
    return result.stdout.toString().trim();
  };

  await mkdir(origin, {recursive: true});
  git(root, ['init', '-q', '--bare', '-b', RELEASE_PRODUCTION_BRANCH, origin]);
  git(root, ['init', '-q', '-b', RELEASE_PRODUCTION_BRANCH, work]);
  git(work, ['config', 'user.email', 'release-tests@example.com']);
  git(work, ['config', 'user.name', 'Release Tests']);
  git(work, ['config', 'tag.gpgsign', 'false']);
  git(work, ['remote', 'add', 'origin', origin]);

  const commit = (message: string, file: string, contents: string): void => {
    writeFileSync(join(work, file), `${contents}\n`);
    git(work, ['add', file]);
    git(work, ['commit', '-q', '-m', message]);
  };

  const push = (branch: string): void => {
    git(work, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
  };

  commit('chore: initial commit', 'README.md', 'fixture');
  push(RELEASE_PRODUCTION_BRANCH);
  for (const branch of [
    RELEASE_INTEGRATION_BRANCH,
    RELEASE_STABLE_BRANCH,
    RELEASE_DEV_BRANCH,
  ]) {
    git(work, ['checkout', '-q', '-b', branch, RELEASE_PRODUCTION_BRANCH]);
    push(branch);
  }
  git(work, ['checkout', '-q', RELEASE_PRODUCTION_BRANCH]);

  return {
    origin,
    work,
    checkout(branch: string): void {
      git(work, ['checkout', '-q', branch]);
    },
    commit,
    git,
    head(branch: string): string {
      return git(work, ['rev-parse', branch]);
    },
    originCommit(branch: string): string {
      return git(origin, ['rev-parse', `refs/heads/${branch}`]);
    },
    push,
  };
}

function expectRejection(call: () => unknown, expected: string): void {
  let message = 'the call did not reject';
  try {
    call();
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

function acceptedGate(): {description: string; ok: boolean} {
  return {ok: true, description: `${GATE_CHECK_NAME} succeeded`};
}

function rejectedGate(description: string): {
  description: string;
  ok: boolean;
} {
  return {ok: false, description};
}

describe('promotion targets', () => {
  test('pairs each channel with its reviewed integration branch', () => {
    expect(promotionTargetForChannel('dev')).toEqual({
      channel: 'dev',
      source: RELEASE_INTEGRATION_BRANCH,
      target: RELEASE_DEV_BRANCH,
    });
    expect(promotionTargetForChannel('stable')).toEqual({
      channel: 'stable',
      source: RELEASE_PRODUCTION_BRANCH,
      target: RELEASE_STABLE_BRANCH,
    });
    expect(promotionTargetForChannel('beta')).toBeUndefined();
  });

  test('normalizes only a full lowercase commit SHA', () => {
    expect(normalizeCommitSha('ABCDEF0123456789ABCDEF0123456789ABCDEF01')).toBe(
      'abcdef0123456789abcdef0123456789abcdef01',
    );
    expect(
      normalizeCommitSha(' abcdef0123456789abcdef0123456789abcdef01 '),
    ).toBe('abcdef0123456789abcdef0123456789abcdef01');
    expect(normalizeCommitSha('abcdef0')).toBeUndefined();
    expect(normalizeCommitSha('refs/heads/dev')).toBeUndefined();
  });
});

describe('promoteRelease', () => {
  test('promotes a reviewed production head to the stable release branch', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    const outcome = promoteRelease(
      {channel: 'stable', expectedSha, repositoryPath: fixture.work},
      {gate: acceptedGate},
    );

    expect(outcome.pushed).toBe(true);
    expect(outcome.source).toBe(RELEASE_PRODUCTION_BRANCH);
    expect(outcome.target).toBe(RELEASE_STABLE_BRANCH);
    expect(outcome.sourceSha).toBe(expectedSha);
    expect(outcome.addedCommits).toBe(1);
    expect(outcome.targetShaBefore).toBe(targetBefore);
    expect(outcome.targetShaAfter).toBe(
      fixture.originCommit(RELEASE_STABLE_BRANCH),
    );
    expect(outcome.targetShaAfter).not.toBe(targetBefore);
    expect(fixture.originCommit(RELEASE_DEV_BRANCH)).toBe(targetBefore);
  });

  test('promotes the integration branch to the dev release branch', async () => {
    const fixture = await createFixture();
    fixture.checkout(RELEASE_INTEGRATION_BRANCH);
    fixture.commit('fix: correct the token total', 'total.ts', 'total');
    fixture.push(RELEASE_INTEGRATION_BRANCH);
    const expectedSha = fixture.head(RELEASE_INTEGRATION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_DEV_BRANCH);
    const stableBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    const outcome = promoteRelease(
      {channel: 'dev', expectedSha, repositoryPath: fixture.work},
      {gate: acceptedGate},
    );

    expect(outcome.pushed).toBe(true);
    expect(outcome.source).toBe(RELEASE_INTEGRATION_BRANCH);
    expect(outcome.target).toBe(RELEASE_DEV_BRANCH);
    expect(outcome.targetShaAfter).toBe(
      fixture.originCommit(RELEASE_DEV_BRANCH),
    );
    expect(outcome.targetShaAfter).not.toBe(targetBefore);
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(stableBefore);
  });

  test('rejects an expected SHA that the source branch has moved past', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const reviewed = fixture.head(RELEASE_PRODUCTION_BRANCH);
    fixture.commit('feat: add the costs command', 'costs.ts', 'costs');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'stable',
            expectedSha: reviewed,
            repositoryPath: fixture.work,
          },
          {gate: acceptedGate},
        ),
      're-run the gate and promote the reviewed head',
    );
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
  });

  test('rejects a source branch that does not exist on the remote', async () => {
    const fixture = await createFixture();
    fixture.git(fixture.origin, [
      'update-ref',
      '-d',
      `refs/heads/${RELEASE_INTEGRATION_BRANCH}`,
    ]);

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'dev',
            expectedSha: fixture.head(RELEASE_INTEGRATION_BRANCH),
            repositoryPath: fixture.work,
          },
          {gate: acceptedGate},
        ),
      'does not exist on origin',
    );
  });

  test('rejects a malformed expected SHA before touching git', async () => {
    const fixture = await createFixture();

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'stable',
            expectedSha: 'HEAD',
            repositoryPath: fixture.work,
          },
          {gate: acceptedGate},
        ),
      'expected_sha must be a 40 character commit SHA',
    );
  });

  test('rejects an unknown channel', async () => {
    const fixture = await createFixture();

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'beta' as ReleaseChannel,
            expectedSha: fixture.head(RELEASE_PRODUCTION_BRANCH),
            repositoryPath: fixture.work,
          },
          {gate: acceptedGate},
        ),
      'unknown release channel',
    );
  });

  test('rejects a promotion with no gate probe', async () => {
    const fixture = await createFixture();

    expectRejection(
      () =>
        promoteRelease({
          channel: 'stable',
          expectedSha: fixture.head(RELEASE_PRODUCTION_BRANCH),
          repositoryPath: fixture.work,
        }),
      'a check-run probe is required',
    );
  });

  test('rejects a missing gate check run and pushes nothing', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'stable',
            expectedSha: fixture.head(RELEASE_PRODUCTION_BRANCH),
            repositoryPath: fixture.work,
          },
          {gate: () => rejectedGate(`${GATE_CHECK_NAME} is missing`)},
        ),
      'verification gate did not pass',
    );
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
  });

  test('rejects a failed gate check run', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'stable',
            expectedSha: fixture.head(RELEASE_PRODUCTION_BRANCH),
            repositoryPath: fixture.work,
          },
          {gate: () => rejectedGate(`${GATE_CHECK_NAME} is completed/failure`)},
        ),
      'verification gate did not pass',
    );
  });

  test('asks the gate about the expected SHA only', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const seen: string[] = [];

    promoteRelease(
      {
        channel: 'stable',
        expectedSha: fixture.head(RELEASE_PRODUCTION_BRANCH),
        repositoryPath: fixture.work,
      },
      {
        gate: (sha: string) => {
          seen.push(sha);
          return acceptedGate();
        },
      },
    );

    expect(seen).toEqual([fixture.head(RELEASE_PRODUCTION_BRANCH)]);
  });

  test('fails on a merge conflict and leaves the release branch alone', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: change the export', 'shared.ts', 'production');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    fixture.checkout(RELEASE_STABLE_BRANCH);
    fixture.commit('fix: change the export', 'shared.ts', 'stable');
    fixture.push(RELEASE_STABLE_BRANCH);
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    expectRejection(
      () =>
        promoteRelease(
          {channel: 'stable', expectedSha, repositoryPath: fixture.work},
          {gate: acceptedGate},
        ),
      `does not merge cleanly into ${RELEASE_STABLE_BRANCH}`,
    );
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
    expect(
      fixture.git(fixture.work, [
        'status',
        '--porcelain',
        '--untracked-files=no',
      ]),
    ).toBe('');
    expect(fixture.git(fixture.work, ['rev-parse', 'HEAD'])).toBe(targetBefore);
  });

  test('skips the push when the merge adds no commit', async () => {
    const fixture = await createFixture();
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    const outcome = promoteRelease(
      {channel: 'stable', expectedSha, repositoryPath: fixture.work},
      {gate: acceptedGate},
    );

    expect(outcome.pushed).toBe(false);
    expect(outcome.addedCommits).toBe(0);
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
  });

  test('stops when the release branch moves during the promotion', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);
    const moved = 'f'.repeat(40);
    let targetReads = 0;

    expectRejection(
      () =>
        promoteRelease(
          {channel: 'stable', expectedSha, repositoryPath: fixture.work},
          {
            gate: acceptedGate,
            readRemoteRef: (branch: string): string | undefined => {
              if (branch === RELEASE_STABLE_BRANCH) {
                targetReads += 1;
                return targetReads === 1 ? targetBefore : moved;
              }
              return branch === RELEASE_PRODUCTION_BRANCH
                ? expectedSha
                : undefined;
            },
          },
        ),
      'moved to',
    );
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
  });

  test('merges the expected commit SHA rather than the source branch name', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const commands: string[][] = [];
    const run: CommandRunner = (command, cwd) => {
      commands.push([...command]);
      return defaultCommandRunner(command, cwd);
    };

    const outcome = promoteRelease(
      {channel: 'stable', expectedSha, repositoryPath: fixture.work},
      {gate: acceptedGate, run},
    );

    expect(outcome.pushed).toBe(true);
    expect(
      commands.find(
        (command) => command[0] === 'git' && command[1] === 'merge',
      ),
    ).toEqual(['git', 'merge', '--no-edit', expectedSha]);
  });

  test('rejects a source branch that moves between the initial read and the fetch', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const reviewed = fixture.head(RELEASE_PRODUCTION_BRANCH);
    fixture.commit('feat: add the costs command', 'costs.ts', 'costs');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    expectRejection(
      () =>
        promoteRelease(
          {
            channel: 'stable',
            expectedSha: reviewed,
            repositoryPath: fixture.work,
          },
          {
            gate: acceptedGate,
            // Report the reviewed head as the remote tip even though the
            // remote has advanced, simulating a stale read before the fetch.
            readRemoteRef: (branch: string): string | undefined => {
              if (branch === RELEASE_PRODUCTION_BRANCH) {
                return reviewed;
              }
              return branch === RELEASE_STABLE_BRANCH
                ? targetBefore
                : undefined;
            },
          },
        ),
      'nothing was merged or pushed',
    );
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
  });

  test('rejects a fetched source ref that differs from the expected SHA', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);
    const divergent = 'e'.repeat(40);
    const run: CommandRunner = (command, cwd) => {
      if (
        command[0] === 'git' &&
        command[1] === 'rev-parse' &&
        command.includes(`refs/remotes/origin/${RELEASE_PRODUCTION_BRANCH}`)
      ) {
        return {code: 0, stdout: `${divergent}\n`, stderr: ''};
      }
      return defaultCommandRunner(command, cwd);
    };

    expectRejection(
      () =>
        promoteRelease(
          {channel: 'stable', expectedSha, repositoryPath: fixture.work},
          {gate: acceptedGate, run},
        ),
      `fetched ${divergent} but expected_sha is ${expectedSha}`,
    );
    expect(fixture.originCommit(RELEASE_STABLE_BRANCH)).toBe(targetBefore);
  });

  test('only appends to the release branch history', async () => {
    const fixture = await createFixture();
    fixture.commit('feat: add the export command', 'export.ts', 'export');
    fixture.push(RELEASE_PRODUCTION_BRANCH);
    const expectedSha = fixture.head(RELEASE_PRODUCTION_BRANCH);
    const targetBefore = fixture.originCommit(RELEASE_STABLE_BRANCH);

    const outcome = promoteRelease(
      {channel: 'stable', expectedSha, repositoryPath: fixture.work},
      {gate: acceptedGate},
    );

    expect(outcome.pushed).toBe(true);
    const targetAfter = outcome.targetShaAfter ?? '';
    expect(
      fixture.git(fixture.origin, [
        'merge-base',
        '--is-ancestor',
        targetBefore,
        targetAfter,
      ]),
    ).toBe('');
    expect(
      fixture.git(fixture.origin, [
        'merge-base',
        '--is-ancestor',
        expectedSha,
        targetAfter,
      ]),
    ).toBe('');
    expect(
      fixture.git(fixture.origin, [
        'rev-list',
        '--count',
        `${targetBefore}..${targetAfter}`,
      ]),
    ).toBe('1');
  });
});

describe('createGateProbe', () => {
  function runJqExpression(
    expression: string,
    payload: unknown,
  ): CommandResult {
    const jq = Bun.which('jq');
    if (jq === null) {
      throw new Error(
        'jq is required to evaluate the gate query, but it was not found on PATH',
      );
    }
    const result = Bun.spawnSync([jq, '-r', expression], {
      stdin: Buffer.from(JSON.stringify(payload), 'utf8'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `jq failed to evaluate the gate query (exit ${result.exitCode}): ${result.stderr.toString().trim()}`,
      );
    }
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  }

  function recordingRunner(result: {
    code: number;
    stdout: string;
    stderr: string;
  }): {calls: string[][]; run: CommandRunner} {
    const calls: string[][] = [];
    const run: CommandRunner = (command: readonly string[]) => {
      calls.push([...command]);
      return result;
    };
    return {calls, run};
  }

  test('accepts a completed successful check run', () => {
    const {calls, run} = recordingRunner({
      code: 0,
      stdout: 'completed/success\n',
      stderr: '',
    });
    const report = createGateProbe({repository: 'owner/repo', run})(
      'a'.repeat(40),
    );
    expect(report.ok).toBe(true);
    expect(calls[0]?.join(' ')).toContain(
      `check-runs?check_name=${encodeURIComponent(GATE_CHECK_NAME)}`,
    );
    expect(calls[0]?.join(' ')).toContain(`app_id=${ACTIONS_INTEGRATION_ID}`);
    expect(calls[0]?.join(' ')).toContain(
      `(.app.id // 0) != ${ACTIONS_INTEGRATION_ID}`,
    );
    expect(calls[0]?.join(' ')).toContain(`commits/${'a'.repeat(40)}`);
  });

  test('rejects a same-named success from another app', () => {
    let expression = '';
    const payload = {
      total_count: 1,
      check_runs: [
        {
          app: {id: 9999},
          conclusion: 'success',
          name: GATE_CHECK_NAME,
          status: 'completed',
        },
      ],
    };
    const run: CommandRunner = (command) => {
      const jqIndex = command.indexOf('--jq');
      if (jqIndex < 0) {
        throw new Error(`gate query did not pass --jq: ${command.join(' ')}`);
      }
      const value = command.at(jqIndex + 1);
      if (value === undefined) {
        throw new Error(`gate query did not include a jq expression`);
      }
      expression = value;
      return runJqExpression(value, payload);
    };

    const report = createGateProbe({repository: 'owner/repo', run})(
      'a'.repeat(40),
    );
    expect(report.ok).toBe(false);
    expect(report.description).toContain('not produced by the Actions app');
    const appFilter = `(.app.id // 0) != ${ACTIONS_INTEGRATION_ID}`;
    expect(expression).toContain(appFilter);
    expect(
      runJqExpression(expression, {
        total_count: 1,
        check_runs: [
          {
            app: {id: ACTIONS_INTEGRATION_ID},
            conclusion: 'success',
            name: GATE_CHECK_NAME,
            status: 'completed',
          },
        ],
      }).stdout.trim(),
    ).toBe('completed/success');
  });

  test('rejects an in progress check run', () => {
    const {run} = recordingRunner({
      code: 0,
      stdout: 'in_progress/none\n',
      stderr: '',
    });
    const report = createGateProbe({repository: 'owner/repo', run})(
      'a'.repeat(40),
    );
    expect(report.ok).toBe(false);
    expect(report.description).toContain('in_progress/none');
  });

  test('rejects a failed check run', () => {
    const {run} = recordingRunner({
      code: 0,
      stdout: 'completed/failure\n',
      stderr: '',
    });
    expect(
      createGateProbe({repository: 'owner/repo', run})('a'.repeat(40)).ok,
    ).toBe(false);
  });

  test('rejects a missing check run', () => {
    const {run} = recordingRunner({code: 0, stdout: 'missing\n', stderr: ''});
    const report = createGateProbe({repository: 'owner/repo', run})(
      'a'.repeat(40),
    );
    expect(report.ok).toBe(false);
    expect(report.description).toContain('is missing');
  });

  test('rejects when the check-run lookup fails', () => {
    const {run} = recordingRunner({
      code: 1,
      stdout: '',
      stderr: 'gh: Not Found (HTTP 404)',
    });
    const report = createGateProbe({repository: 'owner/repo', run})(
      'a'.repeat(40),
    );
    expect(report.ok).toBe(false);
    expect(report.description).toContain('could not read');
  });
});

describe('parsePromotionArguments', () => {
  test('defaults to the current checkout on origin', () => {
    const options = parsePromotionArguments([
      'promote',
      '--channel',
      'stable',
      '--expected-sha',
      'a'.repeat(40),
    ]);
    expect(options).toEqual({
      channel: 'stable',
      expectedSha: 'a'.repeat(40),
      help: false,
      remote: 'origin',
      repository: undefined,
      repositoryPath: '.',
    });
  });

  test('accepts explicit paths, remotes, and repositories', () => {
    const options = parsePromotionArguments([
      '--channel',
      'dev',
      '--expected-sha',
      'b'.repeat(40),
      '--repository',
      'owner/repo',
      '--repository-path',
      '/tmp/checkout',
      '--remote',
      'upstream',
    ]);
    expect(options.repository).toBe('owner/repo');
    expect(options.repositoryPath).toBe('/tmp/checkout');
    expect(options.remote).toBe('upstream');
  });

  test('parses help', () => {
    expect(parsePromotionArguments(['--help']).help).toBe(true);
    expect(parsePromotionArguments(['promote', '-h']).help).toBe(true);
  });

  test('rejects unknown and incomplete arguments', () => {
    expect(() => parsePromotionArguments(['promote', '--force'])).toThrow(
      'unknown argument: --force',
    );
    expect(() => parsePromotionArguments(['--channel'])).toThrow(
      'expected a value after option',
    );
  });
});
