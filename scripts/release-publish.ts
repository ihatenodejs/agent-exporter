import {readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';

import {
  defaultCommandRunner,
  normalizeCommitSha,
  readRemoteRef,
  type CommandResult,
  type CommandRunner,
} from './promote-release';
import {
  RELEASE_DEV_BRANCH,
  RELEASE_DEV_CHANNEL,
  RELEASE_INTEGRATION_BRANCH,
  RELEASE_STABLE_BRANCH,
  RELEASE_STABLE_CHANNEL,
  type ReleaseChannel,
} from './release-config';
import {
  sha256Hex,
  validateReleaseManifest,
  type ReleaseManifest,
} from './release-manifest';
import {
  CHECKSUMS_FILE_NAME,
  NPM_PACKAGE_NAME,
  RELEASE_MANIFEST_FILE_NAME,
  verifyChecksumsFile,
} from './release-package';

/**
 * Gated publication, recovery, and retry.
 *
 * The publication state machine is derived from what actually exists - the
 * remote tag, the npm registry, the GitHub release, and the release branch -
 * so a run that stops halfway is resumed by re-reading that state instead of
 * replaying a version decision. Every phase is idempotent: a tag is created
 * once and never moved, npm bytes are compared before anything is uploaded,
 * an existing release only ever receives the assets it is missing, and the
 * metadata commit is skipped once the branch already carries it.
 *
 * The rules that make a resume safe also make a mismatch fatal: a tag on a
 * different commit, an npm integrity that does not match the prepared tarball,
 * a dist-tag on the wrong channel, a moved branch tip, or an edited artifact
 * all stop the run instead of overwriting published bytes.
 */

export type PublishMode = 'candidate' | 'retry';

export interface PublishRequest {
  readonly artifactDirectory: string;
  readonly branchRef: string;
  /** `needs.release_gate.result`; anything but `success` stops the run. */
  readonly gateResult: string;
  /** SHA-256 of the exact `release-manifest.json` a retry resumes. */
  readonly manifestHash?: string;
  readonly mode?: PublishMode;
  readonly originalRunId?: string;
  /** `vars.RELEASE_ENABLED`; publication is off unless it is exactly `true`. */
  readonly releaseEnabled: boolean;
  readonly remote?: string;
  readonly repository: string;
  readonly repositoryPath: string;
  readonly sourceSha: string;
}

export interface PublishDependencies {
  readonly npmValidationAttempts?: number;
  readonly npmValidationPollIntervalMs?: number;
  readonly run?: CommandRunner;
}

export interface PublishOutcome {
  readonly actions: readonly string[];
  readonly channel: ReleaseChannel;
  readonly npmIntegrity: string;
  readonly pullRequest: number | undefined;
  readonly skipped: boolean;
  readonly sourceSha: string;
  readonly tag: string;
  readonly version: string;
}

export interface VerifyOutcome {
  readonly channel: ReleaseChannel;
  readonly files: readonly string[];
  readonly sourceSha: string;
  readonly tag: string;
  readonly version: string;
}

export interface PublishCliOptions {
  readonly artifactDirectory: string;
  readonly help: boolean;
  readonly manifestHash: string | undefined;
  readonly mode: string;
  readonly originalRunId: string | undefined;
  readonly ref: string | undefined;
  readonly remote: string;
  readonly repository: string | undefined;
  readonly repositoryPath: string;
  readonly sourceSha: string | undefined;
  readonly verb: string;
}

interface ValidatedRelease {
  readonly artifactDirectory: string;
  readonly branch: string;
  readonly channel: ReleaseChannel;
  readonly manifest: ReleaseManifest;
  readonly notesText: string;
  readonly tarballPath: string;
  readonly tarballSri: string;
  readonly uploadPaths: readonly string[];
}

interface PublishContext extends ValidatedRelease {
  readonly npmValidationAttempts?: number;
  readonly npmValidationPollIntervalMs?: number;
  readonly remote: string;
  readonly repositoryPath: string;
  readonly run: CommandRunner;
  readonly sourceSha: string;
  readonly tag: string;
  readonly version: string;
}

interface PhaseOutcome {
  readonly actions: readonly string[];
  readonly mutations: number;
}

interface DraftOutcome extends PhaseOutcome {
  /** True when the release was already finalized before this run. */
  readonly published: boolean;
}

interface NpmOutcome extends PhaseOutcome {
  readonly integrity: string;
}

interface MetadataOutcome extends PhaseOutcome {
  readonly branchTip: string;
  readonly pullRequest: number | undefined;
}

interface ReleaseAsset {
  readonly digest: string | undefined;
  readonly name: string;
  readonly size: number;
}

interface ReleaseState {
  readonly assets: readonly ReleaseAsset[];
  readonly exists: boolean;
  readonly isDraft: boolean;
  readonly isPrerelease: boolean;
  readonly targetCommitish: string;
}

const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const CHANGELOG_FILE_NAME = 'CHANGELOG.md';
const CHANGELOG_HEADING = '# Changelog\n\n';
const METADATA_PATHS = ['CHANGELOG.md', 'package.json'] as const;
const GATE_SUCCESS = 'success';
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const PR_NUMBER_PATTERN = /\/pull\/(\d+)/;
const MISSING_FROM_REGISTRY_PATTERN =
  /\bE404\b|404 Not Found|is not in this registry|release not found|HTTP 404/i;
const ALREADY_EXISTS_PATTERN =
  /already exists|already been taken|a pull request already exists/i;

function describeError(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function hardStop(reason: string): never {
  throw new Error(`release publication stopped: ${reason}`);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

async function readBytes(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch {
    return undefined;
  }
}

function requireValue(argv: readonly string[], index: number): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error('expected a value after option');
  }
  return value;
}

/** `release/main` publishes `stable`; `release/dev` publishes `dev`. */
export function channelForRef(ref: string): ReleaseChannel | undefined {
  if (ref === `refs/heads/${RELEASE_STABLE_BRANCH}`) {
    return 'stable';
  }
  if (ref === `refs/heads/${RELEASE_DEV_BRANCH}`) {
    return 'dev';
  }
  return undefined;
}

function branchForChannel(channel: ReleaseChannel): string {
  return channel === 'stable' ? RELEASE_STABLE_BRANCH : RELEASE_DEV_BRANCH;
}

export function parseMode(value: string): PublishMode | undefined {
  return value === 'candidate' || value === 'retry' ? value : undefined;
}

function distTagForChannel(channel: ReleaseChannel): string {
  return channel === 'stable' ? RELEASE_STABLE_CHANNEL : RELEASE_DEV_CHANNEL;
}

function runChecked(
  run: CommandRunner,
  command: readonly string[],
  cwd: string,
  label: string,
): CommandResult {
  const result = run(command, cwd);
  if (result.code !== 0) {
    throw new Error(
      `${label} failed (exit ${result.code}): ${result.stderr.trim()}`,
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate everything that can be checked without touching remote state: the
 * gate result, the enable switch, the ref, the manifest, its digests, and the
 * artifacts the manifest claims. Nothing here writes to the repository, the
 * registry, or GitHub.
 */
async function validateRelease(
  request: PublishRequest,
): Promise<ValidatedRelease> {
  if (request.gateResult !== GATE_SUCCESS) {
    hardStop(
      `the release gate finished as "${request.gateResult}", expected "success"`,
    );
  }
  if (!request.releaseEnabled) {
    hardStop('RELEASE_ENABLED is not "true"; publication is disabled');
  }

  const channel = channelForRef(request.branchRef);
  if (channel === undefined) {
    hardStop(
      `"${request.branchRef}" is not a release branch; only ${RELEASE_STABLE_BRANCH} and ${RELEASE_DEV_BRANCH} publish`,
    );
  }

  const artifactDirectory = resolve(request.artifactDirectory);
  const manifestBytes = await readBytes(
    join(artifactDirectory, RELEASE_MANIFEST_FILE_NAME),
  );
  if (manifestBytes === undefined) {
    hardStop(
      `${RELEASE_MANIFEST_FILE_NAME} is missing from ${artifactDirectory}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString('utf8')) as unknown;
  } catch (error: unknown) {
    hardStop(
      `${RELEASE_MANIFEST_FILE_NAME} is not valid JSON: ${describeError(error)}`,
    );
  }

  const validation = await validateReleaseManifest(parsed, {
    directory: artifactDirectory,
    expectedChannel: channel,
    expectedRepository: request.repository,
  });
  if (!validation.ok || validation.manifest === undefined) {
    hardStop(
      `release manifest failed validation: ${validation.errors.join('; ')}`,
    );
  }
  const manifest = validation.manifest;

  const mode = request.mode ?? 'candidate';
  if (mode === 'candidate' && request.sourceSha !== manifest.sourceSha) {
    hardStop(
      `the caller expects ${request.sourceSha}, but the artifacts were prepared from ${manifest.sourceSha}`,
    );
  }
  if (mode === 'retry') {
    const originalRunId = request.originalRunId;
    const manifestHash = request.manifestHash;
    if (originalRunId === undefined || originalRunId.length === 0) {
      hardStop('retry mode requires original_run_id');
    }
    if (manifestHash === undefined || manifestHash.length === 0) {
      hardStop('retry mode requires manifest_hash');
    }
    if (manifest.runId !== originalRunId) {
      hardStop(
        `the manifest was produced by run ${manifest.runId}, not ${originalRunId}`,
      );
    }
    const digest = sha256Hex(manifestBytes);
    if (digest !== manifestHash.toLowerCase()) {
      hardStop(
        `the release manifest hashes to ${digest}, not the requested ${manifestHash}`,
      );
    }
  }

  const notesFile = manifest.files.find(
    (file) => file.kind === 'release-notes',
  );
  if (notesFile === undefined) {
    hardStop('the release manifest lists no release notes');
  }
  const notesBytes = await readBytes(
    join(artifactDirectory, notesFile.relativePath),
  );
  if (notesBytes === undefined) {
    hardStop(`release notes are missing from ${artifactDirectory}`);
  }
  const notesText = notesBytes.toString('utf8').trim();
  if (notesText.length === 0) {
    hardStop('the release notes are empty');
  }

  const tarball = manifest.files.find((file) => file.kind === 'npm-tarball');
  if (tarball === undefined) {
    hardStop('the release manifest lists no npm tarball');
  }
  const tarballSri = tarball.sriSha512;
  if (tarballSri === undefined) {
    hardStop(`the npm tarball entry carries no SRI digest`);
  }

  const checksums = await verifyChecksumsFile({
    directory: artifactDirectory,
    expectedPaths: manifest.files
      .map((file) => file.relativePath)
      .filter((path) => path !== CHECKSUMS_FILE_NAME),
  });
  if (!checksums.ok) {
    hardStop(
      `${CHECKSUMS_FILE_NAME} failed verification: ${checksums.errors.join('; ')}`,
    );
  }

  const uploadPaths = [
    ...manifest.files.map((file) => file.relativePath),
    RELEASE_MANIFEST_FILE_NAME,
  ];

  return {
    artifactDirectory,
    branch: branchForChannel(channel),
    channel,
    manifest,
    notesText,
    tarballPath: join(artifactDirectory, tarball.relativePath),
    tarballSri,
    uploadPaths,
  };
}

// ---------------------------------------------------------------------------
// Remote state probes
// ---------------------------------------------------------------------------

function readRemoteTag(
  run: CommandRunner,
  repositoryPath: string,
  remote: string,
  tag: string,
): string | undefined {
  const result = runChecked(
    run,
    [
      'git',
      'ls-remote',
      '--tags',
      '--',
      remote,
      `refs/tags/${tag}`,
      `refs/tags/${tag}^{}`,
    ],
    repositoryPath,
    `read tag ${tag} from ${remote}`,
  );
  let lightweight: string | undefined;
  for (const line of result.stdout.split('\n')) {
    const [rawSha = '', rawRef = ''] = line.split('\t');
    const sha = normalizeCommitSha(rawSha);
    if (sha === undefined) {
      continue;
    }
    if (rawRef === `refs/tags/${tag}^{}`) {
      return sha;
    }
    if (rawRef === `refs/tags/${tag}`) {
      lightweight = sha;
    }
  }
  return lightweight;
}

function parseReleaseState(payload: unknown): ReleaseState {
  const record = asRecord(payload);
  if (record === undefined) {
    hardStop('gh release view returned no object');
  }
  const assets: ReleaseAsset[] = [];
  for (const entry of asArray(record.assets)) {
    const asset = asRecord(entry);
    if (asset === undefined) {
      continue;
    }
    const name = asset.name;
    const size = asset.size;
    if (typeof name !== 'string' || typeof size !== 'number') {
      continue;
    }
    const digest = asset.digest;
    assets.push({
      digest: typeof digest === 'string' ? digest : undefined,
      name,
      size,
    });
  }
  return {
    assets,
    exists: true,
    isDraft: record.isDraft === true,
    isPrerelease: record.isPrerelease === true,
    targetCommitish:
      typeof record.targetCommitish === 'string' ? record.targetCommitish : '',
  };
}

function readReleaseState(
  run: CommandRunner,
  repositoryPath: string,
  tag: string,
): ReleaseState {
  const result = run(
    [
      'gh',
      'release',
      'view',
      tag,
      '--json',
      'assets,isDraft,isPrerelease,targetCommitish',
    ],
    repositoryPath,
  );
  if (result.code !== 0) {
    if (MISSING_FROM_REGISTRY_PATTERN.test(result.stderr)) {
      return {
        assets: [],
        exists: false,
        isDraft: true,
        isPrerelease: false,
        targetCommitish: '',
      };
    }
    throw new Error(`could not read release ${tag}: ${result.stderr.trim()}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch (error: unknown) {
    throw new Error(`could not parse release ${tag}: ${describeError(error)}`, {
      cause: error,
    });
  }
  return parseReleaseState(parsed);
}

function readPublishedIntegrity(
  run: CommandRunner,
  repositoryPath: string,
  version: string,
): string | undefined {
  const result = run(
    [
      'npm',
      'view',
      `${NPM_PACKAGE_NAME}@${version}`,
      'dist.integrity',
      '--json',
    ],
    repositoryPath,
  );
  if (result.code !== 0) {
    if (MISSING_FROM_REGISTRY_PATTERN.test(result.stderr)) {
      return undefined;
    }
    throw new Error(
      `could not read ${NPM_PACKAGE_NAME}@${version} from the registry: ${result.stderr.trim()}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch (error: unknown) {
    throw new Error(
      `could not parse the registry state of ${NPM_PACKAGE_NAME}@${version}: ${describeError(error)}`,
      {cause: error},
    );
  }
  return typeof parsed === 'string' ? parsed : undefined;
}

function readDistTags(
  run: CommandRunner,
  repositoryPath: string,
): Record<string, string> | undefined {
  const result = run(
    ['npm', 'view', NPM_PACKAGE_NAME, 'dist-tags', '--json'],
    repositoryPath,
  );
  if (result.code !== 0) {
    if (MISSING_FROM_REGISTRY_PATTERN.test(result.stderr)) {
      return undefined;
    }
    throw new Error(
      `could not read the dist-tags of ${NPM_PACKAGE_NAME}: ${result.stderr.trim()}`,
    );
  }
  const record = asRecord(JSON.parse(result.stdout) as unknown);
  if (record === undefined) {
    hardStop(`the dist-tags of ${NPM_PACKAGE_NAME} are not an object`);
  }
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') {
      tags[key] = value;
    }
  }
  return tags;
}

/**
 * True when every commit between two revisions touches generated release
 * metadata only. That is the single shape a release branch may legitimately
 * gain between packaging a candidate and resuming it.
 */
function isMetadataSuccessor(
  run: CommandRunner,
  repositoryPath: string,
  from: string,
  to: string,
): boolean {
  if (from === to) {
    return true;
  }
  const ancestor = run(
    ['git', 'merge-base', '--is-ancestor', from, to],
    repositoryPath,
  );
  if (ancestor.code !== 0) {
    return false;
  }
  const diff = run(
    ['git', 'diff', '--name-only', `${from}..${to}`],
    repositoryPath,
  );
  if (diff.code !== 0) {
    return false;
  }
  const changed = diff.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (changed.length === 0) {
    return false;
  }
  return changed.every((path) =>
    (METADATA_PATHS as readonly string[]).includes(path),
  );
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

function ensureReleaseTag(context: PublishContext): PhaseOutcome {
  const {repositoryPath, remote, run, sourceSha, tag} = context;
  const existing = readRemoteTag(run, repositoryPath, remote, tag);
  if (existing !== undefined) {
    if (existing !== sourceSha) {
      hardStop(
        `tag ${tag} already points at ${existing}; tags are never moved`,
      );
    }
    return {actions: [`tag:verified ${tag}@${sourceSha}`], mutations: 0};
  }

  const local = run(
    ['git', 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`],
    repositoryPath,
  );
  const localCommit =
    local.code === 0 ? normalizeCommitSha(local.stdout) : undefined;
  if (localCommit === sourceSha) {
    // A previous attempt created the tag and stopped before pushing it.
  } else if (localCommit === undefined) {
    runChecked(
      run,
      [
        'git',
        '-c',
        `user.name=${BOT_NAME}`,
        '-c',
        `user.email=${BOT_EMAIL}`,
        'tag',
        '--annotate',
        '--message',
        tag,
        tag,
        sourceSha,
      ],
      repositoryPath,
      `create tag ${tag}`,
    );
  } else {
    hardStop(`local tag ${tag} points at ${localCommit}; tags are never moved`);
  }

  const push = run(['git', 'push', remote, `refs/tags/${tag}`], repositoryPath);
  const landed = readRemoteTag(run, repositoryPath, remote, tag);
  if (landed !== sourceSha) {
    throw new Error(
      `could not push ${tag} (exit ${push.code}): ${push.stderr.trim()}`,
    );
  }
  return {actions: [`tag:created ${tag}@${sourceSha}`], mutations: 1};
}

function ensureReleaseChannelNote(context: PublishContext): PhaseOutcome {
  const {channel, repositoryPath, remote, run, sourceSha, tag} = context;
  const noteRef = `refs/notes/semantic-release-${tag}`;
  const existing = runChecked(
    run,
    ['git', 'ls-remote', '--', remote, noteRef],
    repositoryPath,
    `read channel note ${tag} from ${remote}`,
  );
  if (existing.stdout.trim().length > 0) {
    return {actions: [`note:verified ${tag}`], mutations: 0};
  }

  const releaseChannel =
    channel === 'stable' ? RELEASE_STABLE_CHANNEL : RELEASE_DEV_CHANNEL;
  runChecked(
    run,
    [
      'git',
      '-c',
      `user.name=${BOT_NAME}`,
      '-c',
      `user.email=${BOT_EMAIL}`,
      'notes',
      '--ref',
      `semantic-release-${tag}`,
      'add',
      '-f',
      '-m',
      JSON.stringify({channels: [releaseChannel]}),
      sourceSha,
    ],
    repositoryPath,
    `record channel note for ${tag}`,
  );
  runChecked(
    run,
    ['git', 'push', remote, noteRef],
    repositoryPath,
    `push channel note for ${tag}`,
  );
  return {actions: [`note:recorded ${tag}`], mutations: 1};
}

async function prepareDraftRelease(
  context: PublishContext,
): Promise<DraftOutcome> {
  const {artifactDirectory, channel, repositoryPath, run, sourceSha, tag} =
    context;
  const actions: string[] = [];
  let mutations = 0;
  let release = readReleaseState(run, repositoryPath, tag);

  if (release.exists) {
    const wantsPrerelease = channel === 'dev';
    if (release.isPrerelease !== wantsPrerelease) {
      hardStop(
        `release ${tag} is ${release.isPrerelease ? 'a prerelease' : 'a full release'}, which does not match the ${channel} channel`,
      );
    }
    if (
      COMMIT_SHA_PATTERN.test(release.targetCommitish) &&
      release.targetCommitish !== sourceSha
    ) {
      hardStop(
        `release ${tag} targets ${release.targetCommitish}, but the artifacts come from ${sourceSha}`,
      );
    }
  } else {
    const command = [
      'gh',
      'release',
      'create',
      tag,
      '--draft',
      '--title',
      tag,
      '--notes-file',
      join(artifactDirectory, notesRelativePath(context)),
      '--target',
      sourceSha,
    ];
    if (channel === 'dev') {
      command.push('--prerelease', '--latest=false');
    }
    runChecked(run, command, repositoryPath, `create draft release ${tag}`);
    actions.push(`release:drafted ${tag}`);
    mutations += 1;
    release = readReleaseState(run, repositoryPath, tag);
    if (!release.exists) {
      hardStop(`draft release ${tag} is missing right after creation`);
    }
  }

  const missing: string[] = [];
  for (const name of context.uploadPaths) {
    const bytes = await readBytes(join(artifactDirectory, name));
    if (bytes === undefined) {
      hardStop(`${name} is missing from the artifact directory`);
    }
    const existing = release.assets.find((asset) => asset.name === name);
    if (existing === undefined) {
      missing.push(name);
      continue;
    }
    if (existing.size !== bytes.byteLength) {
      hardStop(
        `release ${tag} already carries ${name} at ${existing.size} bytes, but the prepared artifact is ${bytes.byteLength} bytes`,
      );
    }
    const digest = `sha256:${sha256Hex(bytes)}`;
    if (existing.digest !== undefined && existing.digest !== digest) {
      hardStop(
        `release ${tag} already carries ${name} with digest ${existing.digest}, but the prepared artifact is ${digest}`,
      );
    }
  }

  if (missing.length > 0) {
    runChecked(
      run,
      [
        'gh',
        'release',
        'upload',
        tag,
        ...missing.map((name) => join(artifactDirectory, name)),
      ],
      repositoryPath,
      `upload assets for ${tag}`,
    );
    actions.push(`release:assets ${missing.length} uploaded`);
    mutations += 1;
  }

  return {
    actions,
    mutations,
    published: !release.isDraft,
  };
}

function notesRelativePath(context: PublishContext): string {
  const notesFile = context.manifest.files.find(
    (file) => file.kind === 'release-notes',
  );
  if (notesFile === undefined) {
    hardStop('the release manifest lists no release notes');
  }
  return notesFile.relativePath;
}

const NPM_VALIDATION_DEFAULT_ATTEMPTS = 36;
const NPM_VALIDATION_DEFAULT_INTERVAL_MS = 5_000;

async function waitForPublishedIntegrity(
  run: CommandRunner,
  repositoryPath: string,
  version: string,
  attempts: number,
  intervalMs: number,
): Promise<string | undefined> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const integrity = readPublishedIntegrity(run, repositoryPath, version);
    if (integrity !== undefined) {
      return integrity;
    }
    if (attempt < attempts && intervalMs > 0) {
      await new Promise<void>((resolveDelay) => {
        setTimeout(resolveDelay, intervalMs);
      });
    }
  }
  return undefined;
}

async function publishToNpm(context: PublishContext): Promise<NpmOutcome> {
  const {channel, repositoryPath, run, tarballPath, tarballSri, version} =
    context;
  const existing = readPublishedIntegrity(run, repositoryPath, version);
  const distTag = distTagForChannel(channel);

  if (existing !== undefined) {
    if (existing !== tarballSri) {
      hardStop(
        `npm already has ${NPM_PACKAGE_NAME}@${version} with integrity ${existing}, but the prepared tarball is ${tarballSri}; published bytes are never replaced`,
      );
    }
    const tags = readDistTags(run, repositoryPath);
    const assigned = tags?.[distTag];
    if (assigned !== version) {
      hardStop(
        `npm has ${NPM_PACKAGE_NAME}@${version} on dist-tag "${assigned ?? '(none)'}", but the ${channel} channel requires "${distTag}"`,
      );
    }
    return {
      actions: [`npm:verified ${NPM_PACKAGE_NAME}@${version} (${distTag})`],
      integrity: existing,
      mutations: 0,
    };
  }

  const latestBefore = readDistTags(run, repositoryPath)?.[
    RELEASE_STABLE_CHANNEL
  ];
  runChecked(
    run,
    ['npm', 'publish', tarballPath, '--tag', distTag, '--access', 'public'],
    repositoryPath,
    `npm publish ${NPM_PACKAGE_NAME}@${version}`,
  );

  // npmjs.com places newly uploaded OIDC packages into an automated
  // "Validating" state for ~30-90s before `npm view` can resolve them.
  const published = await waitForPublishedIntegrity(
    run,
    repositoryPath,
    version,
    context.npmValidationAttempts ?? NPM_VALIDATION_DEFAULT_ATTEMPTS,
    context.npmValidationPollIntervalMs ?? NPM_VALIDATION_DEFAULT_INTERVAL_MS,
  );
  if (published === undefined) {
    hardStop(
      `npm publish reported success, but ${NPM_PACKAGE_NAME}@${version} is not in the registry`,
    );
  }
  if (published !== tarballSri) {
    hardStop(
      `npm published ${NPM_PACKAGE_NAME}@${version} with integrity ${published}, but the prepared tarball is ${tarballSri}`,
    );
  }

  const tagsAfter = readDistTags(run, repositoryPath);
  const assigned = tagsAfter?.[distTag];
  if (assigned !== version) {
    hardStop(
      `npm publish left dist-tags.${distTag} on "${assigned ?? '(none)'}", expected "${version}"`,
    );
  }

  if (channel === 'dev') {
    const latestAfter = tagsAfter?.[RELEASE_STABLE_CHANNEL];
    if (latestAfter !== latestBefore) {
      hardStop(
        `the dev channel moved dist-tags.latest from ${latestBefore ?? '(none)'} to ${latestAfter ?? '(none)'}`,
      );
    }
  }

  return {
    actions: [`npm:published ${NPM_PACKAGE_NAME}@${version} (${distTag})`],
    integrity: published,
    mutations: 1,
  };
}

function finalizeRelease(
  context: PublishContext,
  published: boolean,
): PhaseOutcome {
  const {channel, repositoryPath, run, tag} = context;
  if (published) {
    return {actions: [`release:verified ${tag}`], mutations: 0};
  }
  const command = ['gh', 'release', 'edit', tag, '--draft=false'];
  if (channel === 'stable') {
    command.push('--latest');
  } else {
    command.push('--latest=false');
  }
  runChecked(run, command, repositoryPath, `publish release ${tag}`);

  const after = readReleaseState(run, repositoryPath, tag);
  if (!after.exists || after.isDraft) {
    hardStop(`release ${tag} is still a draft after finalization`);
  }
  return {actions: [`release:published ${tag}`], mutations: 1};
}

function readBranchFile(
  run: CommandRunner,
  repositoryPath: string,
  revision: string,
  path: string,
): string | undefined {
  const result = run(['git', 'show', `${revision}:${path}`], repositoryPath);
  return result.code === 0 ? result.stdout : undefined;
}

function metadataIsSynced(
  run: CommandRunner,
  repositoryPath: string,
  revision: string,
  version: string,
  notesText: string,
): boolean {
  const packageJson = readBranchFile(
    run,
    repositoryPath,
    revision,
    'package.json',
  );
  if (packageJson === undefined) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson) as unknown;
  } catch {
    return false;
  }
  const record = asRecord(parsed);
  if (record?.version !== version) {
    return false;
  }
  const changelog = readBranchFile(
    run,
    repositoryPath,
    revision,
    CHANGELOG_FILE_NAME,
  );
  if (changelog === undefined) {
    return false;
  }
  return changelog.includes(notesText);
}

function composeChangelog(
  existing: string | undefined,
  notesText: string,
): string {
  if (existing === undefined || existing.trim().length === 0) {
    return `${CHANGELOG_HEADING}${notesText}\n`;
  }
  return `${existing.trimEnd()}\n\n${notesText}\n`;
}

function setPackageVersion(raw: string, version: string): string {
  const record = asRecord(JSON.parse(raw) as unknown);
  if (record === undefined) {
    hardStop('package.json is not a JSON object');
  }
  return `${JSON.stringify({...record, version}, undefined, 2)}\n`;
}

function fetchBranch(
  run: CommandRunner,
  repositoryPath: string,
  remote: string,
  branch: string,
): void {
  runChecked(
    run,
    [
      'git',
      'fetch',
      '--no-tags',
      '--force',
      remote,
      `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
    ],
    repositoryPath,
    `fetch ${branch} from ${remote}`,
  );
}

function ensureGitIdentity(run: CommandRunner, repositoryPath: string): void {
  for (const [key, value] of [
    ['user.name', BOT_NAME],
    ['user.email', BOT_EMAIL],
  ] as const) {
    const current = run(['git', 'config', '--get', key], repositoryPath);
    if (current.code === 0 && current.stdout.trim().length > 0) {
      continue;
    }
    runChecked(
      run,
      ['git', 'config', key, value],
      repositoryPath,
      `set ${key}`,
    );
  }
}

function findOpenPullRequest(
  run: CommandRunner,
  repositoryPath: string,
  branch: string,
): number | undefined {
  const result = runChecked(
    run,
    [
      'gh',
      'pr',
      'list',
      '--head',
      branch,
      '--base',
      RELEASE_INTEGRATION_BRANCH,
      '--state',
      'open',
      '--json',
      'number',
    ],
    repositoryPath,
    `list open pull requests for ${branch}`,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch {
    return undefined;
  }
  for (const entry of asArray(parsed)) {
    const record = asRecord(entry);
    const number = record?.number;
    if (typeof number === 'number') {
      return number;
    }
  }
  return undefined;
}

async function synchronizeMetadata(
  context: PublishContext,
  branchTip: string,
): Promise<MetadataOutcome> {
  const {branch, manifest, notesText, remote, repositoryPath, run, tag} =
    context;
  const actions: string[] = [];
  let mutations = 0;
  let tip = branchTip;

  if (
    !metadataIsSynced(run, repositoryPath, tip, manifest.version, notesText)
  ) {
    ensureGitIdentity(run, repositoryPath);
    fetchBranch(run, repositoryPath, remote, branch);
    runChecked(
      run,
      [
        'git',
        'checkout',
        '--force',
        '--detach',
        `refs/remotes/${remote}/${branch}`,
      ],
      repositoryPath,
      `check out ${branch}`,
    );

    const packageJsonRaw = await readBytes(
      join(repositoryPath, 'package.json'),
    );
    if (packageJsonRaw === undefined) {
      hardStop('the checkout has no package.json to record the version on');
    }
    await writeFile(
      join(repositoryPath, 'package.json'),
      setPackageVersion(packageJsonRaw.toString('utf8'), manifest.version),
      'utf8',
    );
    const existingChangelog = await readBytes(
      join(repositoryPath, CHANGELOG_FILE_NAME),
    );
    await writeFile(
      join(repositoryPath, CHANGELOG_FILE_NAME),
      composeChangelog(existingChangelog?.toString('utf8'), notesText),
      'utf8',
    );

    const changed = run(
      ['git', 'status', '--porcelain', '--', ...METADATA_PATHS],
      repositoryPath,
    );
    if (changed.code !== 0 || changed.stdout.trim().length === 0) {
      actions.push('metadata:unchanged');
    } else {
      runChecked(
        run,
        ['git', 'add', '--', ...METADATA_PATHS],
        repositoryPath,
        'stage release metadata',
      );
      // No `[skip ci]` here: GitHub also honours it on the head commit of a
      // pull_request event, which suppresses the backmerge PR's Verify run and
      // leaves it stuck on the required `Test & Build Gate`. The release
      // workflow ignores pushes that only touch METADATA_PATHS instead, so the
      // metadata push still cannot re-trigger publication.
      runChecked(
        run,
        ['git', 'commit', '--message', `chore(release): sync ${tag} metadata`],
        repositoryPath,
        'commit release metadata',
      );
      const push = run(
        ['git', 'push', remote, `HEAD:refs/heads/${branch}`],
        repositoryPath,
      );
      const landed = readRemoteRef(repositoryPath, remote, branch, run);
      if (landed === undefined || landed === tip) {
        throw new Error(
          `could not push ${branch} (exit ${push.code}): ${push.stderr.trim()}`,
        );
      }
      tip = landed;
      actions.push(`metadata:recorded ${tip}`);
      mutations += 1;
    }
  } else {
    actions.push('metadata:verified');
  }

  const pullRequest = resolveBackmerge(context, tip);
  if (pullRequest !== undefined) {
    actions.push(`backmerge:${pullRequest.number}`);
    if (pullRequest.created) {
      mutations += 1;
    }
  }

  return {
    actions,
    branchTip: tip,
    mutations,
    pullRequest: pullRequest?.number,
  };
}

function resolveBackmerge(
  context: PublishContext,
  branchTip: string,
): {readonly number: number; readonly created: boolean} | undefined {
  const {branch, manifest, remote, repositoryPath, run, tag} = context;
  const devTip = readRemoteRef(
    repositoryPath,
    remote,
    RELEASE_INTEGRATION_BRANCH,
    run,
  );
  if (devTip === undefined) {
    return undefined;
  }

  fetchBranch(run, repositoryPath, remote, RELEASE_INTEGRATION_BRANCH);
  const contained = run(
    ['git', 'merge-base', '--is-ancestor', branchTip, devTip],
    repositoryPath,
  );
  if (contained.code === 0) {
    return undefined;
  }
  if (contained.code !== 1) {
    throw new Error(
      `could not compare ${branch} with ${RELEASE_INTEGRATION_BRANCH}: ${contained.stderr.trim()}`,
    );
  }

  const existing = findOpenPullRequest(run, repositoryPath, branch);
  if (existing !== undefined) {
    return {number: existing, created: false};
  }

  const body = [
    `Backmerge of \`${tag}\` metadata.`,
    '',
    `- Version: \`${manifest.version}\``,
    `- Source: \`${manifest.sourceSha}\``,
    `- Channel: \`${manifest.channel}\``,
    '',
    'This pull request carries the generated `package.json` version and the',
    '`CHANGELOG.md` fragment that the release recorded on the release branch.',
    'Resolve it with a normal merge; the automation never force pushes.',
  ].join('\n');
  const result = run(
    [
      'gh',
      'pr',
      'create',
      '--head',
      branch,
      '--base',
      RELEASE_INTEGRATION_BRANCH,
      '--title',
      `chore(release): sync ${tag} metadata`,
      '--body',
      body,
    ],
    repositoryPath,
  );
  if (result.code !== 0) {
    if (ALREADY_EXISTS_PATTERN.test(result.stderr)) {
      const found = findOpenPullRequest(run, repositoryPath, branch);
      return found === undefined ? undefined : {number: found, created: false};
    }
    throw new Error(
      `could not open the backmerge pull request: ${result.stderr.trim()}`,
    );
  }
  const match = PR_NUMBER_PATTERN.exec(result.stdout);
  return match === null
    ? undefined
    : {number: Number.parseInt(match[1], 10), created: true};
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Verify the artifact set and the ref without touching any remote state. This
 * is the pre-flight the publish job runs before it is allowed to write.
 */
export async function verifyReleaseArtifacts(
  request: PublishRequest,
): Promise<VerifyOutcome> {
  const validated = await validateRelease(request);
  return {
    channel: validated.channel,
    files: validated.uploadPaths,
    sourceSha: validated.manifest.sourceSha,
    tag: validated.manifest.tag,
    version: validated.manifest.version,
  };
}

/**
 * Publish a prepared release, or resume one that stopped partway. The run is
 * driven entirely by the state it finds: a created tag is never moved, a
 * published version is only compared, an existing release only receives the
 * assets it is missing, and metadata that is already recorded is left alone.
 */
export async function publishOrRecoverRelease(
  request: PublishRequest,
  dependencies: PublishDependencies = {},
): Promise<PublishOutcome> {
  const run = dependencies.run ?? defaultCommandRunner;
  const validated = await validateRelease(request);
  const remote = request.remote ?? 'origin';
  const repositoryPath = resolve(request.repositoryPath);
  const mode = request.mode ?? 'candidate';
  const {branch, channel, manifest} = validated;
  const sourceSha = manifest.sourceSha;

  const tip = readRemoteRef(repositoryPath, remote, branch, run);
  if (tip === undefined) {
    hardStop(`${branch} does not exist on ${remote}`);
  }
  if (mode === 'candidate') {
    if (tip !== sourceSha) {
      hardStop(
        `${branch} is at ${tip}, but the artifacts were prepared from ${sourceSha}`,
      );
    }
  } else {
    if (request.sourceSha !== sourceSha && request.sourceSha !== tip) {
      hardStop(
        `the caller expects ${request.sourceSha}, the artifacts come from ${sourceSha}, and ${branch} is at ${tip}`,
      );
    }
    if (!isMetadataSuccessor(run, repositoryPath, sourceSha, tip)) {
      hardStop(
        `${branch} moved from ${sourceSha} to ${tip} with changes that are not release metadata`,
      );
    }
  }

  const context: PublishContext = {
    ...validated,
    npmValidationAttempts: dependencies.npmValidationAttempts,
    npmValidationPollIntervalMs: dependencies.npmValidationPollIntervalMs,
    remote,
    repositoryPath,
    run,
    sourceSha,
    tag: manifest.tag,
    version: manifest.version,
  };

  const actions: string[] = [];
  let mutations = 0;
  const apply = (outcome: PhaseOutcome): void => {
    actions.push(...outcome.actions);
    mutations += outcome.mutations;
  };

  apply(ensureReleaseTag(context));
  apply(ensureReleaseChannelNote(context));
  const draft = await prepareDraftRelease(context);
  apply(draft);
  const npm = await publishToNpm(context);
  apply(npm);
  apply(finalizeRelease(context, draft.published));
  const metadata = await synchronizeMetadata(context, tip);
  apply(metadata);

  return {
    actions,
    channel,
    npmIntegrity: npm.integrity,
    pullRequest: metadata.pullRequest,
    skipped: mutations === 0,
    sourceSha,
    tag: manifest.tag,
    version: manifest.version,
  };
}

export function formatPublishSummary(outcome: PublishOutcome): string {
  const lines = [
    '### Release publication',
    '',
    `- Channel: \`${outcome.channel}\``,
    `- Version: \`${outcome.version}\` (tag \`${outcome.tag}\`)`,
    `- Source: \`${outcome.sourceSha}\``,
    `- npm integrity: \`${outcome.npmIntegrity}\``,
    `- Result: ${outcome.skipped ? 'already complete, nothing to do' : 'published'}`,
  ];
  if (outcome.pullRequest !== undefined) {
    lines.push(`- Backmerge pull request: #${outcome.pullRequest}`);
  }
  lines.push('', '| step | result |', '| --- | --- |');
  for (const action of outcome.actions) {
    lines.push(`| \`${action.split(' ')[0]}\` | ${action} |`);
  }
  return `${lines.join('\n')}\n`;
}

export function parsePublishArguments(
  argv: readonly string[],
): PublishCliOptions {
  const options: {
    artifactDirectory: string;
    help: boolean;
    manifestHash: string | undefined;
    mode: string;
    originalRunId: string | undefined;
    ref: string | undefined;
    remote: string;
    repository: string | undefined;
    repositoryPath: string;
    sourceSha: string | undefined;
    verb: string;
  } = {
    artifactDirectory: 'release-artifacts',
    help: false,
    manifestHash: undefined,
    mode: 'candidate',
    originalRunId: undefined,
    ref: process.env.GITHUB_REF,
    remote: 'origin',
    repository: process.env.GITHUB_REPOSITORY,
    repositoryPath: '.',
    sourceSha: process.env.GITHUB_SHA,
    verb: 'publish',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--artifact-dir') {
      index += 1;
      options.artifactDirectory = requireValue(argv, index);
    } else if (arg === '--ref') {
      index += 1;
      options.ref = requireValue(argv, index);
    } else if (arg === '--repository') {
      index += 1;
      options.repository = requireValue(argv, index);
    } else if (arg === '--repository-path') {
      index += 1;
      options.repositoryPath = requireValue(argv, index);
    } else if (arg === '--remote') {
      index += 1;
      options.remote = requireValue(argv, index);
    } else if (arg === '--source-sha') {
      index += 1;
      options.sourceSha = requireValue(argv, index);
    } else if (arg === '--mode') {
      index += 1;
      options.mode = requireValue(argv, index);
    } else if (arg === '--original-run-id') {
      index += 1;
      options.originalRunId = requireValue(argv, index);
    } else if (arg === '--manifest-hash') {
      index += 1;
      options.manifestHash = requireValue(argv, index);
    } else if (arg === 'publish' || arg === 'verify') {
      options.verb = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/release-publish.ts <publish|verify> [options]

Publishes a prepared release from an exact artifact set, or resumes a run that
stopped partway. The run reads the remote tag, the npm registry, the GitHub
release, and the release branch, then performs only the steps that are still
missing. It never moves a tag, never replaces published bytes, and never
overwrites an existing asset.

Options:
  --artifact-dir <dir>     Directory holding the verified artifacts
                           (default: release-artifacts)
  --ref <ref>              Branch ref that triggered the run (default: GITHUB_REF)
  --repository <slug>      owner/repo (default: GITHUB_REPOSITORY)
  --repository-path <dir>  Git checkout to publish from (default: .)
  --remote <name>          Git remote to read and push (default: origin)
  --source-sha <sha>       Commit the caller believes is being released
                           (default: GITHUB_SHA)
  --mode <candidate|retry> Publication mode (default: candidate)
  --original-run-id <id>   Run that produced the artifacts (retry only)
  --manifest-hash <sha>    SHA-256 of release-manifest.json (retry only)
  --help, -h               Print this help

Environment:
  RELEASE_ENABLED   Must be exactly "true"; anything else stops the run
  GATE_RESULT       The release gate result; must be "success"
  GH_TOKEN          Token used for gh, matching the release identity

Exit codes:
  0  the release is published, or was already complete
  1  a validation or state check failed; nothing was overwritten
`);
}

async function main(): Promise<number> {
  let options: PublishCliOptions;
  try {
    options = parsePublishArguments(Bun.argv.slice(2));
  } catch (error: unknown) {
    console.error(`release-publish: ${describeError(error)}`);
    return 1;
  }
  if (options.help) {
    printUsage();
    return 0;
  }

  const ref = options.ref;
  const repository = options.repository;
  const sourceSha = options.sourceSha;
  if (ref === undefined || ref.length === 0) {
    console.error('release-publish: a branch ref is required');
    return 1;
  }
  if (repository === undefined || repository.length === 0) {
    console.error('release-publish: a repository slug is required');
    return 1;
  }
  if (sourceSha === undefined || sourceSha.length === 0) {
    console.error('release-publish: a source commit is required');
    return 1;
  }
  const mode = parseMode(options.mode);
  if (mode === undefined) {
    console.error(
      `release-publish: unknown mode "${options.mode}"; expected candidate or retry`,
    );
    return 1;
  }

  const request: PublishRequest = {
    artifactDirectory: options.artifactDirectory,
    branchRef: ref,
    gateResult: process.env.GATE_RESULT ?? 'unknown',
    ...(options.manifestHash === undefined
      ? {}
      : {manifestHash: options.manifestHash}),
    mode,
    ...(options.originalRunId === undefined
      ? {}
      : {originalRunId: options.originalRunId}),
    releaseEnabled: process.env.RELEASE_ENABLED === 'true',
    remote: options.remote,
    repository,
    repositoryPath: options.repositoryPath,
    sourceSha,
  };

  try {
    if (options.verb === 'verify') {
      const verified = await verifyReleaseArtifacts(request);
      console.log(JSON.stringify(verified, undefined, 2));
      return 0;
    }
    const outcome = await publishOrRecoverRelease(request);
    console.log(JSON.stringify(outcome, undefined, 2));
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath !== undefined && summaryPath.length > 0) {
      await writeFile(summaryPath, formatPublishSummary(outcome), {
        flag: 'a',
      });
    }
    return 0;
  } catch (error: unknown) {
    console.error(`::error::${describeError(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
