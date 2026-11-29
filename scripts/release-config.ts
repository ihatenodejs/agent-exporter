/**
 * Release version contract.
 *
 * The branch-to-channel mapping and the commit rules live here so the planner,
 * the promotion script, and the workflows read the same definition. A change to
 * the contract then lands in one place instead of drifting between the tooling
 * that computes a version and the tooling that promotes it.
 */

export type ReleaseChannel = 'stable' | 'dev';

export type ReleaseSemverType = 'major' | 'minor' | 'patch';

export interface ReleaseCommitRule {
  readonly breaking?: boolean;
  readonly type?: string;
  readonly release: ReleaseSemverType;
}

export interface ReleaseEngineBranch {
  readonly name: string;
  readonly channel: string;
  readonly prerelease?: string;
}

export interface ReleaseEnginePluginOptions {
  readonly preset: string;
  readonly releaseRules?: readonly ReleaseCommitRule[];
}

export type ReleaseEnginePlugin =
  string | readonly [string, ReleaseEnginePluginOptions];

export interface ReleaseEngineOptions {
  readonly branches: ReleaseEngineBranch[];
  readonly ci: boolean;
  readonly dryRun: boolean;
  readonly plugins: ReleaseEnginePlugin[];
  readonly repositoryUrl?: string;
  readonly tagFormat: string;
}

export interface PromotionTarget {
  readonly channel: ReleaseChannel;
  readonly source: string;
  readonly target: string;
}

export const RELEASE_INTEGRATION_BRANCH = 'dev';
export const RELEASE_PRODUCTION_BRANCH = 'main';
export const RELEASE_STABLE_BRANCH = 'release/main';
export const RELEASE_DEV_BRANCH = 'release/dev';
export const RELEASE_STABLE_CHANNEL = 'latest';
export const RELEASE_DEV_CHANNEL = 'dev';
export const RELEASE_TAG_FORMAT = 'v${version}';
export const RELEASE_CHANGELOG_PRESET = 'conventionalcommits';
export const RELEASE_COMMIT_ANALYZER_PLUGIN =
  '@semantic-release/commit-analyzer';
export const RELEASE_NOTES_GENERATOR_PLUGIN =
  '@semantic-release/release-notes-generator';

/**
 * Branches the release engine publishes from. `release/main` is the stable
 * branch on the default `latest` channel; `release/dev` produces `-dev.N`
 * prereleases on the `dev` channel.
 */
export const RELEASE_ENGINE_BRANCHES: readonly ReleaseEngineBranch[] = [
  {name: RELEASE_STABLE_BRANCH, channel: RELEASE_STABLE_CHANNEL},
  {
    name: RELEASE_DEV_BRANCH,
    channel: RELEASE_DEV_CHANNEL,
    prerelease: RELEASE_DEV_CHANNEL,
  },
];

/**
 * Commit rules, ordered so the breaking rule always wins. Types that are absent
 * here - docs, test, ci, chore, refactor - carry no version bump of their own
 * and only release when they also carry a breaking change. `fix(deps)` still
 * bumps a patch because scopes are not filtered.
 */
export const RELEASE_COMMIT_RULES: readonly ReleaseCommitRule[] = [
  {breaking: true, release: 'major'},
  {type: 'feat', release: 'minor'},
  {type: 'fix', release: 'patch'},
  {type: 'perf', release: 'patch'},
];

/** Promotion pairs. Only a reviewed integration branch may reach its release branch. */
export const PROMOTION_TARGETS: readonly PromotionTarget[] = [
  {
    channel: 'dev',
    source: RELEASE_INTEGRATION_BRANCH,
    target: RELEASE_DEV_BRANCH,
  },
  {
    channel: 'stable',
    source: RELEASE_PRODUCTION_BRANCH,
    target: RELEASE_STABLE_BRANCH,
  },
];

function copyEngineBranch(branch: ReleaseEngineBranch): ReleaseEngineBranch {
  return {...branch};
}

function copyCommitRule(rule: ReleaseCommitRule): ReleaseCommitRule {
  return {...rule};
}

/**
 * Fresh engine branches. The engine annotates branch objects with resolved tags
 * and ranges, so every plan call needs its own copies rather than the module
 * constants.
 */
export function createEngineBranches(): ReleaseEngineBranch[] {
  return RELEASE_ENGINE_BRANCHES.map(copyEngineBranch);
}

/** Fresh commit rules, for the same reason as `createEngineBranches`. */
export function createCommitRules(): ReleaseCommitRule[] {
  return RELEASE_COMMIT_RULES.map(copyCommitRule);
}

/**
 * Pinned engine configuration: a dry run with analysis and notes only. No
 * publish plugin, no credential, and no lifecycle hook is part of the contract,
 * so computing a version can never tag, push, or publish.
 */
export function createReleaseEngineOptions(
  repositoryUrl?: string,
): ReleaseEngineOptions {
  return {
    branches: createEngineBranches(),
    ci: false,
    dryRun: true,
    plugins: [
      [
        RELEASE_COMMIT_ANALYZER_PLUGIN,
        {preset: RELEASE_CHANGELOG_PRESET, releaseRules: createCommitRules()},
      ],
      [RELEASE_NOTES_GENERATOR_PLUGIN, {preset: RELEASE_CHANGELOG_PRESET}],
    ],
    ...(repositoryUrl === undefined ? {} : {repositoryUrl}),
    tagFormat: RELEASE_TAG_FORMAT,
  };
}

export function releaseChannelForBranch(
  branch: string,
): ReleaseChannel | undefined {
  const match = RELEASE_ENGINE_BRANCHES.find((entry) => entry.name === branch);
  if (match === undefined) {
    return undefined;
  }
  return match.channel === RELEASE_STABLE_CHANNEL ? 'stable' : 'dev';
}

export function isReleaseBranch(branch: string): boolean {
  return releaseChannelForBranch(branch) !== undefined;
}

export function promotionTargetForChannel(
  channel: string,
): PromotionTarget | undefined {
  return PROMOTION_TARGETS.find((entry) => entry.channel === channel);
}

export function isReleaseChannel(value: string): value is ReleaseChannel {
  return PROMOTION_TARGETS.some((entry) => entry.channel === value);
}
