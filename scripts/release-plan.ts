import {existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {Writable} from 'node:stream';

import {
  RELEASE_DEV_BRANCH,
  RELEASE_STABLE_BRANCH,
  createReleaseEngineOptions,
  releaseChannelForBranch,
  type ReleaseChannel,
  type ReleaseEngineOptions,
} from './release-config';

/**
 * Side-effect-free version planner.
 *
 * The planner drives the pinned semantic-release engine in dry-run mode with an
 * isolated configuration: only the commit analyzer and the release notes
 * generator are loaded, so there is nothing in the run that can tag, push,
 * comment, or publish. The engine still needs a git checkout to read history
 * from, and it will not modify that checkout beyond the refs a fetch updates.
 */

export interface ReleasePlanRequest {
  /** Git working tree to analyze. */
  readonly repositoryPath: string;
  readonly channel: ReleaseChannel;
  /** Defaults to the checkout's `origin` URL. */
  readonly repositoryUrl?: string;
}

export interface ReleaseEngineStatus {
  /** Where the pinned engine is expected to live. */
  readonly entry: string;
  /** False until `bun install` has run inside `release-tooling`. */
  readonly installed: boolean;
}

export interface ReleasePlan {
  readonly channel: ReleaseChannel;
  readonly commitsCount: number;
  readonly hasRelease: boolean;
  readonly lastTag: string | undefined;
  readonly lastVersion: string | undefined;
  readonly nextTag: string | undefined;
  readonly nextVersion: string | undefined;
  readonly releaseNotes: string | undefined;
}

interface EngineRelease {
  readonly version?: string;
  readonly gitTag?: string;
  readonly notes?: string;
  readonly type?: string;
}

interface EngineResult {
  readonly lastRelease?: EngineRelease;
  readonly nextRelease?: EngineRelease;
  readonly commits?: readonly unknown[];
}

interface EngineContext {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

type ReleaseEngine = (
  options: ReleaseEngineOptions,
  context: EngineContext,
) => Promise<EngineResult | false>;

/**
 * Environment variables the engine must not see. CI markers would make it infer
 * a branch from the runner instead of the checkout, and credentials would let it
 * authenticate a push the planner never intends to make.
 */
const PRIVATE_ENVIRONMENT_PATTERN =
  /^(?:ACTIONS_|APPVEYOR|BB_TOKEN|BITBUCKET_|BUILDKITE|CI$|CIRCLE|CODEBUILD|DRONE|GH_|GITHUB_|GITLAB_|GIT_ASKPASS|GIT_CREDENTIALS|GL_|HEROKU|JENKINS|NETLIFY|NODE_AUTH|NPM_|SEMAPHORE|TEAMCITY|TRAVIS|VERCEL)/;

const RELEASE_TOOLING_ROOT = join(import.meta.dir, '..', 'release-tooling');
const ENGINE_ENTRY = join(
  RELEASE_TOOLING_ROOT,
  'node_modules',
  'semantic-release',
  'index.js',
);

/**
 * Report whether the isolated engine is installed. Callers that only have the
 * repository dependencies cannot plan, so they check this first instead of
 * treating a missing toolchain as a version of `0.0.0`.
 */
export function describeReleaseEngine(): ReleaseEngineStatus {
  return {entry: ENGINE_ENTRY, installed: existsSync(ENGINE_ENTRY)};
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Copy the process environment minus CI markers and credentials. The engine
 * therefore plans against the checkout it is given, and authenticates only with
 * whatever authority the clone already has.
 */
export function createPlanningEnvironment(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || PRIVATE_ENVIRONMENT_PATTERN.test(key)) {
      continue;
    }
    environment[key] = value;
  }
  return environment;
}

function resolveCurrentBranch(repositoryPath: string): string {
  const result = Bun.spawnSync(
    ['git', '-C', repositoryPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'},
  );
  const branch = result.exitCode === 0 ? result.stdout.toString().trim() : '';
  if (branch.length === 0) {
    throw new Error(
      `cannot determine the current branch in ${repositoryPath}; detached HEAD or git could not read HEAD`,
    );
  }
  return branch;
}

export function readOriginUrl(repositoryPath: string): string | undefined {
  const result = Bun.spawnSync(
    ['git', '-C', repositoryPath, 'config', '--get', 'remote.origin.url'],
    {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'},
  );
  if (result.exitCode !== 0) {
    return undefined;
  }
  const value = result.stdout.toString().trim();
  return value.length === 0 ? undefined : value;
}

async function loadReleaseEngine(): Promise<ReleaseEngine> {
  try {
    const module = (await import(ENGINE_ENTRY)) as {default: ReleaseEngine};
    return module.default;
  } catch (error: unknown) {
    throw new Error(
      `release engine is unavailable; run "bun install" in release-tooling first: ${describeError(error)}`,
      {cause: error},
    );
  }
}

function createSilentStream(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

function toPlan(
  channel: ReleaseChannel,
  result: EngineResult | false,
): ReleasePlan {
  const noRelease: ReleasePlan = {
    channel,
    commitsCount: 0,
    hasRelease: false,
    lastTag: undefined,
    lastVersion: undefined,
    nextTag: undefined,
    nextVersion: undefined,
    releaseNotes: undefined,
  };
  if (result === false) {
    return noRelease;
  }
  const commitsCount = result.commits?.length ?? 0;
  const nextVersion = result.nextRelease?.version;
  const nextTag = result.nextRelease?.gitTag;
  if (nextVersion === undefined || nextTag === undefined) {
    return {...noRelease, commitsCount};
  }
  return {
    channel,
    commitsCount,
    hasRelease: true,
    lastTag: result.lastRelease?.gitTag,
    lastVersion: result.lastRelease?.version,
    nextTag,
    nextVersion,
    releaseNotes: result.nextRelease?.notes,
  };
}

function requireRepositoryUrl(
  repositoryPath: string,
  explicit: string | undefined,
): string {
  const repositoryUrl = explicit ?? readOriginUrl(repositoryPath);
  if (repositoryUrl === undefined) {
    throw new Error(
      `${repositoryPath} has no origin remote; pass repositoryUrl explicitly`,
    );
  }
  return repositoryUrl;
}

/**
 * Compute the release the given channel would produce from the given checkout.
 * Nothing is written to the repository or to its remote.
 */
export async function planRelease(
  request: ReleasePlanRequest,
): Promise<ReleasePlan> {
  const repositoryPath = resolve(request.repositoryPath);
  const repositoryUrl = requireRepositoryUrl(
    repositoryPath,
    request.repositoryUrl,
  );
  const branch = resolveCurrentBranch(repositoryPath);
  const branchChannel = releaseChannelForBranch(branch);
  if (branchChannel !== request.channel) {
    const expectedBranch =
      request.channel === 'stable' ? RELEASE_STABLE_BRANCH : RELEASE_DEV_BRANCH;
    throw new Error(
      `requested channel "${request.channel}" does not match branch "${branch}" (channel ${branchChannel === undefined ? 'non-release' : `"${branchChannel}"`}); check out ${expectedBranch}`,
    );
  }
  const engine = await loadReleaseEngine();
  const sink = createSilentStream();
  const result = await engine(createReleaseEngineOptions(repositoryUrl), {
    cwd: repositoryPath,
    env: createPlanningEnvironment(),
    stdout: sink,
    stderr: sink,
  });
  return toPlan(request.channel, result);
}
