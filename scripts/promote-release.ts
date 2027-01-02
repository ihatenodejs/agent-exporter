import {resolve} from 'node:path';

import {
  isReleaseChannel,
  promotionTargetForChannel,
  type PromotionTarget,
  type ReleaseChannel,
} from './release-config';
import {ACTIONS_INTEGRATION_ID, GATE_CHECK_NAME} from './rulesets';

/**
 * Protected promotion.
 *
 * A release branch only ever moves through this script: it validates the
 * channel pairing, requires the reviewed integration head the caller claims,
 * requires the verification gate to have succeeded for that exact commit, and
 * then merges without force, so a fast forward is only allowed when it discards
 * nothing. Nothing here cherry picks, tags, or publishes.
 */

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: readonly string[],
  cwd: string,
) => CommandResult;

export interface GateReport {
  readonly ok: boolean;
  readonly description: string;
}

export type GateProbe = (sha: string) => GateReport;

export interface PromotionRequest {
  readonly repositoryPath: string;
  readonly channel: ReleaseChannel;
  readonly expectedSha: string;
  readonly remote?: string;
}

export interface PromotionDependencies {
  /** Overrides the GitHub check-run probe. */
  readonly gate?: GateProbe;
  /** Overrides the remote ref reader, used to recheck the target before pushing. */
  readonly readRemoteRef?: (branch: string) => string | undefined;
  readonly run?: CommandRunner;
}

export interface PromotionOutcome {
  readonly addedCommits: number;
  readonly channel: ReleaseChannel;
  readonly expectedSha: string;
  readonly pushed: boolean;
  readonly source: string;
  readonly sourceSha: string;
  readonly target: string;
  readonly targetShaAfter: string | undefined;
  readonly targetShaBefore: string | undefined;
}

export interface PromotionCliOptions {
  readonly channel: string | undefined;
  readonly expectedSha: string | undefined;
  readonly help: boolean;
  readonly remote: string;
  readonly repository: string | undefined;
  readonly repositoryPath: string;
}

export interface GateProbeOptions {
  readonly repository: string;
  readonly run?: CommandRunner;
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const DEFAULT_REMOTE = 'origin';

export const defaultCommandRunner: CommandRunner = (command, cwd) => {
  const result = Bun.spawnSync([...command], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    // spawnSync exitCode is null when the child dies by signal; fail closed.
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function truncate(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 400) {
    return trimmed;
  }
  return `${trimmed.slice(0, 400)}...`;
}

export function normalizeCommitSha(value: string): string | undefined {
  const normalized = value.trim().toLowerCase();
  return COMMIT_SHA_PATTERN.test(normalized) ? normalized : undefined;
}

function requireTarget(channel: string): PromotionTarget {
  const target = promotionTargetForChannel(channel);
  if (target === undefined) {
    throw new Error(
      `unknown release channel "${channel}"; expected dev or stable`,
    );
  }
  return target;
}

function formatRef(remote: string, branch: string): string {
  return `${remote}/${branch}`;
}

export function readRemoteRef(
  repositoryPath: string,
  remote: string,
  branch: string,
  run: CommandRunner = defaultCommandRunner,
): string | undefined {
  const result = run(
    ['git', 'ls-remote', '--heads', '--', remote, `refs/heads/${branch}`],
    repositoryPath,
  );
  if (result.code !== 0) {
    throw new Error(
      `could not read ${branch} from ${remote}: ${truncate(result.stderr)}`,
    );
  }
  const line = result.stdout
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (line === undefined) {
    return undefined;
  }
  const parts = line.split('\t');
  return normalizeCommitSha(parts[0]);
}

/**
 * Real check-run probe. Requires a `gh` CLI authenticated for the repository;
 * the workflow supplies it with the release app installation token.
 */
export function createGateProbe(options: GateProbeOptions): GateProbe {
  const run = options.run ?? defaultCommandRunner;
  const query = `check-runs?check_name=${encodeURIComponent(GATE_CHECK_NAME)}&app_id=${ACTIONS_INTEGRATION_ID}&filter=latest&per_page=10`;
  const expression = `.check_runs | if length == 0 then "missing" elif any(.[]; (.app.id // 0) != ${ACTIONS_INTEGRATION_ID}) then "wrong-app" elif all(.[]; .status == "completed" and .conclusion == "success") then "completed/success" else (map(.status + "/" + (.conclusion // "none")) | join(",")) end`;
  return (sha: string): GateReport => {
    const result = run(
      [
        'gh',
        'api',
        `repos/${options.repository}/commits/${sha}/${query}`,
        '--jq',
        expression,
      ],
      process.cwd(),
    );
    if (result.code !== 0) {
      return {
        ok: false,
        description: `could not read the ${GATE_CHECK_NAME} check run: ${truncate(result.stderr)}`,
      };
    }
    const value = result.stdout.trim();
    if (value.length === 0) {
      return {
        ok: false,
        description: `${GATE_CHECK_NAME} is missing for ${sha}`,
      };
    }
    if (value === 'wrong-app') {
      return {
        ok: false,
        description: `${GATE_CHECK_NAME} for ${sha} was not produced by the Actions app`,
      };
    }
    if (value !== 'completed/success') {
      return {
        ok: false,
        description: `${GATE_CHECK_NAME} for ${sha} is ${value}, expected completed/success`,
      };
    }
    return {
      ok: true,
      description: `${GATE_CHECK_NAME} succeeded for ${sha}`,
    };
  };
}

function ensureGitIdentity(repositoryPath: string, run: CommandRunner): void {
  for (const [key, value] of [
    ['user.name', BOT_NAME],
    ['user.email', BOT_EMAIL],
  ] as const) {
    const current = run(['git', 'config', '--get', key], repositoryPath);
    if (current.code === 0 && current.stdout.trim().length > 0) {
      continue;
    }
    const set = run(['git', 'config', key, value], repositoryPath);
    if (set.code !== 0) {
      throw new Error(`could not set ${key}: ${truncate(set.stderr)}`);
    }
  }
}

function fetchBranch(
  repositoryPath: string,
  remote: string,
  branch: string,
  run: CommandRunner,
): void {
  const result = run(
    [
      'git',
      'fetch',
      '--no-tags',
      '--force',
      remote,
      `+refs/heads/${branch}:refs/remotes/${formatRef(remote, branch)}`,
    ],
    repositoryPath,
  );
  if (result.code !== 0) {
    throw new Error(
      `could not fetch ${branch} from ${remote}: ${truncate(result.stderr)}`,
    );
  }
}

function readFetchedRef(
  repositoryPath: string,
  remote: string,
  branch: string,
  run: CommandRunner,
): string | undefined {
  const result = run(
    [
      'git',
      'rev-parse',
      '--verify',
      `refs/remotes/${formatRef(remote, branch)}`,
    ],
    repositoryPath,
  );
  if (result.code !== 0) {
    return undefined;
  }
  return normalizeCommitSha(result.stdout);
}

function countAddedCommits(
  repositoryPath: string,
  base: string,
  run: CommandRunner,
): number {
  const result = run(
    ['git', 'rev-list', '--count', `${base}..HEAD`],
    repositoryPath,
  );
  if (result.code !== 0) {
    throw new Error(
      `could not count promoted commits: ${truncate(result.stderr)}`,
    );
  }
  return Number.parseInt(result.stdout.trim(), 10);
}

/**
 * Run a promotion. Throws on any validation failure; returns an outcome whose
 * `pushed` flag is false when the merge would not add a commit.
 */
export function promoteRelease(
  request: PromotionRequest,
  dependencies: PromotionDependencies = {},
): PromotionOutcome {
  const run = dependencies.run ?? defaultCommandRunner;
  const remote = request.remote ?? DEFAULT_REMOTE;
  const repositoryPath = resolve(request.repositoryPath);
  const target = requireTarget(request.channel);

  const expectedSha = normalizeCommitSha(request.expectedSha);
  if (expectedSha === undefined) {
    throw new Error(
      `expected_sha must be a 40 character commit SHA, found "${request.expectedSha}"`,
    );
  }

  const readRef =
    dependencies.readRemoteRef ??
    ((branch: string): string | undefined =>
      readRemoteRef(repositoryPath, remote, branch, run));

  const sourceSha = readRef(target.source);
  if (sourceSha === undefined) {
    throw new Error(
      `${target.source} does not exist on ${remote}; nothing to promote`,
    );
  }
  if (sourceSha !== expectedSha) {
    throw new Error(
      `${target.source} is at ${sourceSha} but expected_sha is ${expectedSha}; re-run the gate and promote the reviewed head`,
    );
  }

  const gate = dependencies.gate;
  if (gate === undefined) {
    throw new Error(
      'a check-run probe is required to confirm the verification gate',
    );
  }
  const gateReport = gate(expectedSha);
  if (!gateReport.ok) {
    throw new Error(
      `verification gate did not pass: ${gateReport.description}`,
    );
  }

  const targetShaBefore = readRef(target.target);

  ensureGitIdentity(repositoryPath, run);
  fetchBranch(repositoryPath, remote, target.source, run);

  const fetchedSourceSha = readFetchedRef(
    repositoryPath,
    remote,
    target.source,
    run,
  );
  if (fetchedSourceSha !== expectedSha) {
    throw new Error(
      `${target.source} at ${remote} fetched ${fetchedSourceSha ?? '(missing)'} but expected_sha is ${expectedSha}; nothing was merged or pushed`,
    );
  }

  fetchBranch(repositoryPath, remote, target.target, run);

  const checkout = run(
    ['git', 'checkout', '--detach', formatRef(remote, target.target)],
    repositoryPath,
  );
  if (checkout.code !== 0) {
    throw new Error(
      `could not check out ${formatRef(remote, target.target)}: ${truncate(checkout.stderr)}`,
    );
  }

  const merge = run(['git', 'merge', '--no-edit', expectedSha], repositoryPath);
  if (merge.code !== 0) {
    run(['git', 'merge', '--abort'], repositoryPath);
    throw new Error(
      `${target.source} does not merge cleanly into ${target.target}: ${truncate(merge.stderr)}`,
    );
  }

  const addedCommits = countAddedCommits(
    repositoryPath,
    formatRef(remote, target.target),
    run,
  );

  const outcomeBase = {
    addedCommits,
    channel: request.channel,
    expectedSha,
    source: target.source,
    sourceSha,
    target: target.target,
    targetShaBefore,
  };

  if (addedCommits === 0) {
    return {
      ...outcomeBase,
      pushed: false,
      targetShaAfter: targetShaBefore,
    };
  }

  const recheck = readRef(target.target);
  if (recheck !== targetShaBefore) {
    throw new Error(
      `${target.target} moved to ${recheck ?? '(deleted)'} while promoting; nothing was pushed`,
    );
  }

  const push = run(
    ['git', 'push', remote, `HEAD:refs/heads/${target.target}`],
    repositoryPath,
  );
  if (push.code !== 0) {
    throw new Error(
      `could not push ${target.target}: ${truncate(push.stderr)}`,
    );
  }

  return {
    ...outcomeBase,
    pushed: true,
    targetShaAfter: readRef(target.target),
  };
}

function requireValue(argv: readonly string[], index: number): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error('expected a value after option');
  }
  return value;
}

export function parsePromotionArguments(
  argv: readonly string[],
): PromotionCliOptions {
  const options: {
    channel: string | undefined;
    expectedSha: string | undefined;
    help: boolean;
    remote: string;
    repository: string | undefined;
    repositoryPath: string;
  } = {
    channel: undefined,
    expectedSha: undefined,
    help: false,
    remote: DEFAULT_REMOTE,
    repository: undefined,
    repositoryPath: '.',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--channel') {
      index += 1;
      options.channel = requireValue(argv, index);
    } else if (arg === '--expected-sha') {
      index += 1;
      options.expectedSha = requireValue(argv, index);
    } else if (arg === '--repository') {
      index += 1;
      options.repository = requireValue(argv, index);
    } else if (arg === '--repository-path') {
      index += 1;
      options.repositoryPath = requireValue(argv, index);
    } else if (arg === '--remote') {
      index += 1;
      options.remote = requireValue(argv, index);
    } else if (arg === 'promote') {
      continue;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/promote-release.ts promote [options]

Merges a reviewed integration branch into its protected release branch. The
script validates the channel pairing, the expected source head, and the
"${GATE_CHECK_NAME}" check run before touching the release branch, then merges
without force and skips the push when the merge adds no commit.

Options:
  --channel <dev|stable>  Release channel to promote (required)
  --expected-sha <sha>    Full 40 character SHA the source branch must be at
  --repository <slug>     owner/repo for the check-run query (default:
                          GITHUB_REPOSITORY)
  --repository-path <dir> Git checkout to promote from (default: .)
  --remote <name>         Git remote to read and push (default: origin)
  --help, -h              Print this help

Exit codes:
  0  the promotion is complete, or was already up to date
  1  a validation or merge failure; nothing was pushed
`);
}

function main(): number {
  let options: PromotionCliOptions;
  try {
    options = parsePromotionArguments(Bun.argv.slice(2));
  } catch (error: unknown) {
    console.error(`promote-release: ${describeError(error)}`);
    return 1;
  }
  if (options.help) {
    printUsage();
    return 0;
  }

  const repository = options.repository ?? process.env.GITHUB_REPOSITORY;
  if (options.channel === undefined || options.expectedSha === undefined) {
    console.error('promote-release: --channel and --expected-sha are required');
    return 1;
  }
  if (!isReleaseChannel(options.channel)) {
    console.error(
      `promote-release: unknown channel "${options.channel}"; expected dev or stable`,
    );
    return 1;
  }
  if (repository === undefined || repository.length === 0) {
    console.error(
      'promote-release: a repository slug is required for the gate',
    );
    return 1;
  }

  try {
    const outcome = promoteRelease(
      {
        channel: options.channel,
        expectedSha: options.expectedSha,
        remote: options.remote,
        repositoryPath: options.repositoryPath,
      },
      {gate: createGateProbe({repository})},
    );
    console.log(JSON.stringify(outcome, undefined, 2));
    if (!outcome.pushed) {
      console.log(
        `promote-release: ${outcome.target} already contains ${outcome.source}; nothing pushed`,
      );
    }
    return 0;
  } catch (error: unknown) {
    console.error(`::error::${describeError(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(main());
}
