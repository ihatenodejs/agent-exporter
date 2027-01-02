import {createHash} from 'node:crypto';
import {readFile, realpath} from 'node:fs/promises';
import {isAbsolute, join, posix, relative} from 'node:path';

/**
 * Machine-readable release manifest, schema version 1.
 *
 * The manifest is the contract between the build that produces artifacts and
 * every later phase that promotes, verifies, or publishes them: it names the
 * exact source commit, the exact release version, and the exact bytes of each
 * artifact. Validation is strict on purpose - a manifest that points outside the
 * artifact directory, repeats a path, or disagrees with the files on disk is a
 * failure, not a warning.
 */

export const RELEASE_MANIFEST_SCHEMA_VERSION = 1;

export const RELEASE_MANIFEST_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'windows-x64',
] as const;

export const RELEASE_MANIFEST_FILE_KINDS = [
  'npm-tarball',
  'native-archive',
  'compat-alias',
  'checksums',
  'release-notes',
] as const;

export type ReleaseManifestChannel = 'stable' | 'dev';

export type ReleaseManifestFileKind =
  (typeof RELEASE_MANIFEST_FILE_KINDS)[number];

export interface ReleaseManifestFile {
  readonly relativePath: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly sriSha512?: string;
  readonly kind: ReleaseManifestFileKind;
}

export interface ReleaseManifestToolchain {
  readonly bun: string;
  readonly node: string;
  readonly npm: string;
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly repository: string;
  readonly channel: ReleaseManifestChannel;
  readonly version: string;
  readonly tag: string;
  readonly sourceSha: string;
  readonly preparedPackageVersion: string;
  readonly packageJsonHash: string;
  readonly releaseNotesHash: string;
  readonly changelogHash: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly targets: readonly string[];
  readonly files: readonly ReleaseManifestFile[];
  readonly toolchain: ReleaseManifestToolchain;
}

export interface ReleaseManifestValidationOptions {
  /** Verify every listed file against this directory: byte length and SHA-256. */
  readonly directory?: string;
  readonly expectedChannel?: ReleaseManifestChannel;
  readonly expectedFiles?: readonly string[];
  readonly expectedRepository?: string;
  readonly expectedSourceSha?: string;
  readonly expectedTargets?: readonly string[];
  readonly expectedVersion?: string;
}

export interface ReleaseManifestValidationResult {
  readonly errors: readonly string[];
  /** Present once the manifest parses structurally, even if later checks fail. */
  readonly manifest: ReleaseManifest | undefined;
  readonly ok: boolean;
}

const MANIFEST_KEYS = [
  'schemaVersion',
  'repository',
  'channel',
  'version',
  'tag',
  'sourceSha',
  'preparedPackageVersion',
  'packageJsonHash',
  'releaseNotesHash',
  'changelogHash',
  'runId',
  'runAttempt',
  'targets',
  'files',
  'toolchain',
] as const;

const FILE_KEYS = [
  'relativePath',
  'byteLength',
  'sha256',
  'sriSha512',
  'kind',
] as const;

const TOOLCHAIN_KEYS = ['bun', 'node', 'npm'] as const;

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const DEV_VERSION_PATTERN = /^\d+\.\d+\.\d+-dev\.\d+$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SOURCE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SRI_SHA512_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const TARGET_PATTERN = /^[a-z0-9]+-[a-z0-9]+$/;
const RUN_ID_PATTERN = /^\d+$/;
const MACHINE_PATH_PATTERN =
  /^(?:[\\/]|[A-Za-z]:[\\/])|(?:^|[\\/])(?:Users|home|private[\\/]var|tmp)[\\/]/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function readString(
  record: Record<string, unknown>,
  key: string,
  label: string,
  errors: string[],
): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') {
    errors.push(
      `${label}.${key} must be a string, found ${describeType(value)}`,
    );
    return undefined;
  }
  return value;
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  known: readonly string[],
  label: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!known.includes(key)) {
      errors.push(`${label}.${key} is not part of schema version 1`);
    }
  }
}

function checkPattern(
  value: string | undefined,
  pattern: RegExp,
  label: string,
  expectation: string,
  errors: string[],
): void {
  if (value !== undefined && !pattern.test(value)) {
    errors.push(`${label} must be ${expectation}, found "${value}"`);
  }
}

/**
 * Reject absolute machine paths anywhere in the manifest. The schema carries no
 * host path, so a leak here means an artifact path or a toolchain string escaped
 * the working directory.
 */
function findMachinePathLeaks(value: unknown, path: string): string[] {
  if (typeof value === 'string') {
    return MACHINE_PATH_PATTERN.test(value)
      ? [`${path} contains an absolute machine path: "${value}"`]
      : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      findMachinePathLeaks(entry, `${path}[${index}]`),
    );
  }
  const record = asRecord(value);
  if (record === undefined) {
    return [];
  }
  return Object.entries(record).flatMap(([key, entry]) =>
    findMachinePathLeaks(entry, `${path}.${key}`),
  );
}

function checkRelativePath(
  relativePath: string | undefined,
  label: string,
  errors: string[],
): void {
  if (relativePath === undefined) {
    return;
  }
  if (relativePath.trim().length === 0) {
    errors.push(`${label} must not be empty`);
    return;
  }
  if (relativePath.includes('\\')) {
    errors.push(`${label} must use posix separators, found "${relativePath}"`);
    return;
  }
  if (MACHINE_PATH_PATTERN.test(relativePath)) {
    errors.push(
      `${label} must be relative, found absolute path "${relativePath}"`,
    );
    return;
  }
  if (posix.normalize(relativePath) !== relativePath) {
    errors.push(
      `${label} must be normalized without "." or ".." segments, found "${relativePath}"`,
    );
    return;
  }
  if (relativePath.startsWith('./') || relativePath.endsWith('/')) {
    errors.push(`${label} must name a file, found "${relativePath}"`);
    return;
  }
  for (const segment of relativePath.split('/')) {
    if (segment === '..') {
      errors.push(
        `${label} must not traverse outside the artifact directory, found "${relativePath}"`,
      );
      return;
    }
    if (segment === '.' || segment.length === 0) {
      errors.push(
        `${label} must not contain "." or empty segments, found "${relativePath}"`,
      );
      return;
    }
  }
}

function parseFile(
  value: unknown,
  index: number,
  errors: string[],
): ReleaseManifestFile | undefined {
  const label = `files[${index}]`;
  const record = asRecord(value);
  if (record === undefined) {
    errors.push(`${label} must be an object, found ${describeType(value)}`);
    return undefined;
  }
  rejectUnknownKeys(record, FILE_KEYS, label, errors);

  const relativePath = readString(record, 'relativePath', label, errors);
  checkRelativePath(relativePath, `${label}.relativePath`, errors);
  const sha256 = readString(record, 'sha256', label, errors);
  checkPattern(
    sha256,
    SHA256_PATTERN,
    `${label}.sha256`,
    'a lowercase sha256 hex digest',
    errors,
  );
  const sriSha512 = record.sriSha512;
  if (sriSha512 !== undefined) {
    if (typeof sriSha512 !== 'string') {
      errors.push(
        `${label}.sriSha512 must be a string, found ${describeType(sriSha512)}`,
      );
    } else {
      checkPattern(
        sriSha512,
        SRI_SHA512_PATTERN,
        `${label}.sriSha512`,
        'a "sha512-" prefixed subresource integrity digest',
        errors,
      );
    }
  }

  const byteLength = record.byteLength;
  if (typeof byteLength !== 'number' || !Number.isInteger(byteLength)) {
    errors.push(
      `${label}.byteLength must be an integer, found ${describeType(byteLength)}`,
    );
  } else if (byteLength < 0) {
    errors.push(`${label}.byteLength must not be negative`);
  }

  const kind = record.kind;
  if (
    typeof kind !== 'string' ||
    !(RELEASE_MANIFEST_FILE_KINDS as readonly string[]).includes(kind)
  ) {
    errors.push(
      `${label}.kind must be one of ${RELEASE_MANIFEST_FILE_KINDS.join(', ')}, found ${describeType(kind)}`,
    );
  }

  if (
    relativePath === undefined ||
    sha256 === undefined ||
    typeof byteLength !== 'number' ||
    typeof kind !== 'string'
  ) {
    return undefined;
  }
  return {
    relativePath,
    byteLength,
    sha256,
    ...(typeof sriSha512 === 'string' ? {sriSha512} : {}),
    kind: kind as ReleaseManifestFileKind,
  };
}

function parseToolchain(
  value: unknown,
  errors: string[],
): ReleaseManifestToolchain | undefined {
  const record = asRecord(value);
  if (record === undefined) {
    errors.push(`toolchain must be an object, found ${describeType(value)}`);
    return undefined;
  }
  rejectUnknownKeys(record, TOOLCHAIN_KEYS, 'toolchain', errors);
  const bun = readString(record, 'bun', 'toolchain', errors);
  const node = readString(record, 'node', 'toolchain', errors);
  const npm = readString(record, 'npm', 'toolchain', errors);
  checkPattern(bun, SEMVER_PATTERN, 'toolchain.bun', 'a version', errors);
  checkPattern(node, SEMVER_PATTERN, 'toolchain.node', 'a version', errors);
  checkPattern(npm, SEMVER_PATTERN, 'toolchain.npm', 'a version', errors);
  if (bun === undefined || node === undefined || npm === undefined) {
    return undefined;
  }
  return {bun, node, npm};
}

function parseTargets(value: unknown, errors: string[]): string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(`targets must be an array, found ${describeType(value)}`);
    return undefined;
  }
  if (value.length === 0) {
    errors.push('targets must list at least one target');
    return undefined;
  }
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') {
      errors.push(`targets[${index}] must be a string`);
      continue;
    }
    checkPattern(
      entry,
      TARGET_PATTERN,
      `targets[${index}]`,
      '"<os>-<arch>"',
      errors,
    );
    if (seen.has(entry)) {
      errors.push(`targets repeats "${entry}"`);
      continue;
    }
    seen.add(entry);
    targets.push(entry);
  }
  return targets;
}

function parseFiles(
  value: unknown,
  errors: string[],
): ReleaseManifestFile[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(`files must be an array, found ${describeType(value)}`);
    return undefined;
  }
  if (value.length === 0) {
    errors.push('files must list at least one artifact');
    return undefined;
  }
  const files: ReleaseManifestFile[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const file = parseFile(entry, index, errors);
    if (file === undefined) {
      continue;
    }
    if (seen.has(file.relativePath)) {
      errors.push(`files repeats relativePath "${file.relativePath}"`);
      continue;
    }
    seen.add(file.relativePath);
    files.push(file);
  }
  return files;
}

/** Parse the schema shape. Returns the manifest only when every field parsed. */
export function parseReleaseManifest(
  value: unknown,
): ReleaseManifestValidationResult {
  const errors: string[] = [];
  const record = asRecord(value);
  if (record === undefined) {
    return {
      errors: [`manifest must be an object, found ${describeType(value)}`],
      manifest: undefined,
      ok: false,
    };
  }
  rejectUnknownKeys(record, MANIFEST_KEYS, 'manifest', errors);

  if (record.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    errors.push(
      `schemaVersion must be ${RELEASE_MANIFEST_SCHEMA_VERSION}, found ${JSON.stringify(record.schemaVersion)}`,
    );
  }

  const repository = readString(record, 'repository', 'manifest', errors);
  checkPattern(
    repository,
    REPOSITORY_PATTERN,
    'repository',
    'an "owner/repo" slug',
    errors,
  );

  const channel = record.channel;
  if (channel !== 'stable' && channel !== 'dev') {
    errors.push(
      `channel must be "stable" or "dev", found ${JSON.stringify(channel)}`,
    );
  }

  const version = readString(record, 'version', 'manifest', errors);
  checkPattern(version, SEMVER_PATTERN, 'version', 'a semver version', errors);
  if (version !== undefined && (channel === 'stable' || channel === 'dev')) {
    const pattern =
      channel === 'stable' ? STABLE_VERSION_PATTERN : DEV_VERSION_PATTERN;
    if (!pattern.test(version)) {
      const expectation =
        channel === 'stable'
          ? 'a stable MAJOR.MINOR.PATCH version'
          : 'a dev MAJOR.MINOR.PATCH-dev.N version';
      errors.push(
        `channel "${channel}" requires ${expectation}, found version "${version}"`,
      );
    }
  }

  const tag = readString(record, 'tag', 'manifest', errors);
  if (tag !== undefined && version !== undefined && tag !== `v${version}`) {
    errors.push(`tag must be "v${version}", found "${tag}"`);
  }

  const sourceSha = readString(record, 'sourceSha', 'manifest', errors);
  checkPattern(
    sourceSha,
    SOURCE_SHA_PATTERN,
    'sourceSha',
    'a 40 character lowercase hex commit SHA',
    errors,
  );

  const preparedPackageVersion = readString(
    record,
    'preparedPackageVersion',
    'manifest',
    errors,
  );
  checkPattern(
    preparedPackageVersion,
    SEMVER_PATTERN,
    'preparedPackageVersion',
    'a semver version',
    errors,
  );
  if (
    preparedPackageVersion !== undefined &&
    version !== undefined &&
    preparedPackageVersion !== version
  ) {
    errors.push(
      `preparedPackageVersion "${preparedPackageVersion}" must match version "${version}"`,
    );
  }

  const packageJsonHash = readString(
    record,
    'packageJsonHash',
    'manifest',
    errors,
  );
  const releaseNotesHash = readString(
    record,
    'releaseNotesHash',
    'manifest',
    errors,
  );
  const changelogHash = readString(record, 'changelogHash', 'manifest', errors);
  for (const [key, hash] of [
    ['packageJsonHash', packageJsonHash],
    ['releaseNotesHash', releaseNotesHash],
    ['changelogHash', changelogHash],
  ] as const) {
    checkPattern(
      hash,
      SHA256_PATTERN,
      key,
      'a lowercase sha256 hex digest',
      errors,
    );
  }

  const runId = readString(record, 'runId', 'manifest', errors);
  const runAttempt = readString(record, 'runAttempt', 'manifest', errors);
  checkPattern(runId, RUN_ID_PATTERN, 'runId', 'a numeric string', errors);
  checkPattern(
    runAttempt,
    RUN_ID_PATTERN,
    'runAttempt',
    'a numeric string',
    errors,
  );

  const targets = parseTargets(record.targets, errors);
  const files = parseFiles(record.files, errors);
  const toolchain = parseToolchain(record.toolchain, errors);

  for (const leak of findMachinePathLeaks(record, 'manifest')) {
    errors.push(leak);
  }

  if (
    errors.length > 0 ||
    repository === undefined ||
    (channel !== 'stable' && channel !== 'dev') ||
    version === undefined ||
    tag === undefined ||
    sourceSha === undefined ||
    preparedPackageVersion === undefined ||
    packageJsonHash === undefined ||
    releaseNotesHash === undefined ||
    changelogHash === undefined ||
    runId === undefined ||
    runAttempt === undefined ||
    targets === undefined ||
    files === undefined ||
    toolchain === undefined
  ) {
    return {errors, manifest: undefined, ok: false};
  }

  return {
    errors,
    manifest: {
      schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
      repository,
      channel,
      version,
      tag,
      sourceSha,
      preparedPackageVersion,
      packageJsonHash,
      releaseNotesHash,
      changelogHash,
      runId,
      runAttempt,
      targets,
      files,
      toolchain,
    },
    ok: true,
  };
}

function checkExpectations(
  manifest: ReleaseManifest,
  options: ReleaseManifestValidationOptions,
  errors: string[],
): void {
  if (
    options.expectedRepository !== undefined &&
    manifest.repository !== options.expectedRepository
  ) {
    errors.push(
      `repository is "${manifest.repository}", expected "${options.expectedRepository}"`,
    );
  }
  if (
    options.expectedChannel !== undefined &&
    manifest.channel !== options.expectedChannel
  ) {
    errors.push(
      `channel is "${manifest.channel}", expected "${options.expectedChannel}"`,
    );
  }
  if (
    options.expectedVersion !== undefined &&
    manifest.version !== options.expectedVersion
  ) {
    errors.push(
      `version is "${manifest.version}", expected "${options.expectedVersion}"`,
    );
  }
  if (
    options.expectedSourceSha !== undefined &&
    manifest.sourceSha !== options.expectedSourceSha
  ) {
    errors.push(
      `sourceSha is "${manifest.sourceSha}", expected "${options.expectedSourceSha}"`,
    );
  }
  if (options.expectedTargets !== undefined) {
    const expected = [...options.expectedTargets].sort();
    const actual = [...manifest.targets].sort();
    if (expected.join(',') !== actual.join(',')) {
      errors.push(
        `targets are [${actual.join(', ')}], expected [${expected.join(', ')}]`,
      );
    }
  }
  if (options.expectedFiles !== undefined) {
    const actual = new Set(manifest.files.map((file) => file.relativePath));
    const expected = new Set(options.expectedFiles);
    const missing = [...expected].filter((path) => !actual.has(path)).sort();
    const extra = [...actual].filter((path) => !expected.has(path)).sort();
    if (missing.length > 0) {
      errors.push(`manifest is missing files: ${missing.join(', ')}`);
    }
    if (extra.length > 0) {
      errors.push(`manifest lists unexpected files: ${extra.join(', ')}`);
    }
  }
}

async function checkFilesOnDisk(
  manifest: ReleaseManifest,
  directory: string,
  errors: string[],
): Promise<void> {
  const resolvedDirectory = await realpath(directory).catch(() => undefined);
  if (resolvedDirectory === undefined) {
    errors.push(`artifact directory "${directory}" is missing`);
    return;
  }

  let notesArtifactCount = 0;
  for (const file of manifest.files) {
    if (file.kind === 'release-notes') {
      notesArtifactCount += 1;
    }
    if (file.kind === 'npm-tarball' && file.sriSha512 === undefined) {
      errors.push(`${file.relativePath} (npm-tarball) must declare sriSha512`);
    }

    const resolvedTarget = await realpath(
      join(resolvedDirectory, file.relativePath),
    ).catch(() => undefined);
    if (resolvedTarget === undefined) {
      errors.push(
        `${file.relativePath} is missing from artifact directory "${directory}"`,
      );
      continue;
    }
    const targetRelative = relative(resolvedDirectory, resolvedTarget);
    if (targetRelative.startsWith('..') || isAbsolute(targetRelative)) {
      errors.push(
        `${file.relativePath} resolves outside the artifact directory "${directory}"`,
      );
      continue;
    }

    let contents: Buffer;
    try {
      contents = await readFile(resolvedTarget);
    } catch {
      errors.push(
        `${file.relativePath} is missing from artifact directory "${directory}"`,
      );
      continue;
    }
    if (contents.byteLength !== file.byteLength) {
      errors.push(
        `${file.relativePath} is ${contents.byteLength} bytes, manifest says ${file.byteLength}`,
      );
    }
    const digest = sha256Hex(contents);
    if (digest !== file.sha256) {
      errors.push(
        `${file.relativePath} has sha256 ${digest}, manifest says ${file.sha256}`,
      );
    }
    if (file.sriSha512 !== undefined) {
      const sri = sriSha512Hex(contents);
      if (sri !== file.sriSha512) {
        errors.push(
          `${file.relativePath} has SRI ${sri}, manifest says ${file.sriSha512}`,
        );
      }
    }
    if (file.kind === 'release-notes') {
      if (digest !== manifest.releaseNotesHash) {
        errors.push(
          `release-notes artifact ${file.relativePath} has sha256 ${digest}, while releaseNotesHash is ${manifest.releaseNotesHash}`,
        );
      }
    }
  }

  if (notesArtifactCount === 0) {
    errors.push(
      'manifest lists no release-notes artifact to bind releaseNotesHash',
    );
  }
  if (manifest.changelogHash !== manifest.releaseNotesHash) {
    errors.push(
      `changelogHash "${manifest.changelogHash}" must match releaseNotesHash "${manifest.releaseNotesHash}"`,
    );
  }
}

export function sha256Hex(contents: Uint8Array): string {
  return createHash('sha256').update(contents).digest('hex');
}

export function sriSha512Hex(contents: Uint8Array): string {
  return `sha512-${createHash('sha512').update(contents).digest('base64')}`;
}

/**
 * Validate a candidate manifest against the schema, the caller's expectations,
 * and optionally the artifact directory it claims to describe.
 */
export async function validateReleaseManifest(
  value: unknown,
  options: ReleaseManifestValidationOptions = {},
): Promise<ReleaseManifestValidationResult> {
  const parsed = parseReleaseManifest(value);
  if (parsed.manifest === undefined) {
    return parsed;
  }
  const errors = [...parsed.errors];
  checkExpectations(parsed.manifest, options, errors);
  if (options.directory !== undefined) {
    await checkFilesOnDisk(parsed.manifest, options.directory, errors);
  }
  return {
    errors,
    manifest: parsed.manifest,
    ok: errors.length === 0,
  };
}
