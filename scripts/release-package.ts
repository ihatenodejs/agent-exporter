import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';

import {
  findForbiddenPackagePaths as findForbiddenPackagePathMatches,
  isForbiddenPackagePath,
} from './package-privacy';
import {isReleaseChannel} from './release-config';
import {
  RELEASE_MANIFEST_SCHEMA_VERSION,
  RELEASE_MANIFEST_TARGETS,
  sha256Hex,
  sriSha512Hex,
  validateReleaseManifest,
  type ReleaseManifest,
  type ReleaseManifestChannel,
  type ReleaseManifestFile,
  type ReleaseManifestFileKind,
  type ReleaseManifestToolchain,
} from './release-manifest';

/**
 * Exact release artifact packaging.
 *
 * Everything a release publishes is produced once, in an isolated directory,
 * and then described by its own bytes: the npm tarball is packed from a staging
 * copy so the checkout never changes, native binaries are compiled per target
 * and archived, and the manifest records the byte length and digest of every
 * deliverable. Nothing here publishes, tags, or pushes; the caller decides what
 * to do with the verified artifact directory.
 */

export const NPM_PACKAGE_NAME = 'agent-exporter';
export const CHECKSUMS_FILE_NAME = 'SHA256SUMS.txt';
export const RELEASE_MANIFEST_FILE_NAME = 'release-manifest.json';
export const RELEASE_NOTES_FILE_NAME = 'RELEASE_NOTES.md';
export const COMPAT_ALIAS_FILE_NAME = 'agent-exporter';
export const COMPAT_ALIAS_TARGET = 'linux-x64';

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SOURCE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const CHECKSUM_LINE_PATTERN = /^([0-9a-f]{64})\s{1,2}(\S.*)$/;
const VERSION_OUTPUT_PATTERN = /\d+\.\d+\.\d+/;

/** Metadata files the published tarball must always carry. */
const PACKAGE_METADATA_FILES: readonly string[] = [
  'LICENSE',
  'README.md',
  'package.json',
];

/** Files the published tarball must contain, relative to the package root. */
export const REQUIRED_PACKAGE_FILES: readonly string[] = [
  'LICENSE',
  'README.md',
  'package.json',
  'src/cli.ts',
];

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type CommandRunner = (
  command: readonly string[],
  options: CommandOptions,
) => Promise<CommandResult>;

export interface NativeTarget {
  readonly archiveExtension: 'tar.gz' | 'zip';
  readonly archiveName: string;
  readonly binaryName: string;
  readonly bunTarget: string;
  readonly target: string;
}

/** The advertised native matrix. A target is only claimed once it executes on its runner. */
export const NATIVE_TARGETS: readonly NativeTarget[] = [
  {
    archiveExtension: 'tar.gz',
    archiveName: 'agent-exporter-darwin-arm64.tar.gz',
    binaryName: COMPAT_ALIAS_FILE_NAME,
    bunTarget: 'bun-darwin-arm64',
    target: 'darwin-arm64',
  },
  {
    archiveExtension: 'tar.gz',
    archiveName: 'agent-exporter-darwin-x64.tar.gz',
    binaryName: COMPAT_ALIAS_FILE_NAME,
    bunTarget: 'bun-darwin-x64',
    target: 'darwin-x64',
  },
  {
    archiveExtension: 'tar.gz',
    archiveName: 'agent-exporter-linux-x64.tar.gz',
    binaryName: COMPAT_ALIAS_FILE_NAME,
    bunTarget: 'bun-linux-x64',
    target: 'linux-x64',
  },
  {
    archiveExtension: 'tar.gz',
    archiveName: 'agent-exporter-linux-arm64.tar.gz',
    binaryName: COMPAT_ALIAS_FILE_NAME,
    bunTarget: 'bun-linux-arm64',
    target: 'linux-arm64',
  },
  {
    archiveExtension: 'zip',
    archiveName: 'agent-exporter-windows-x64.zip',
    binaryName: `${COMPAT_ALIAS_FILE_NAME}.exe`,
    bunTarget: 'bun-windows-x64',
    target: 'windows-x64',
  },
];

export interface PreparedTarball {
  readonly byteLength: number;
  readonly files: readonly string[];
  readonly packageName: string;
  readonly packageVersion: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly sriSha512: string;
  readonly tarballPath: string;
}

export interface PrepareNpmTarballOptions {
  readonly checkoutDir: string;
  readonly outputDir: string;
  readonly run?: CommandRunner;
  readonly version: string;
  readonly workDir?: string;
}

export interface NativeArchive {
  readonly archivePath: string;
  readonly binaryByteLength: number;
  readonly binaryName: string;
  readonly binaryPath: string;
  readonly binarySha256: string;
  readonly byteLength: number;
  readonly relativePath: string;
  readonly sha256: string;
  readonly sriSha512: string;
  readonly target: string;
}

export interface BuildNativeArchiveOptions {
  readonly checkoutDir: string;
  readonly outputDir: string;
  readonly run?: CommandRunner;
  readonly target: NativeTarget;
  readonly workDir?: string;
}

export interface ArchiveExtraction {
  readonly binaryName: string;
  readonly binaryPath: string;
  readonly destinationDir: string;
  readonly entries: readonly string[];
}

export interface ExtractReleaseArchiveOptions {
  readonly archivePath: string;
  readonly destinationDir: string;
  readonly run?: CommandRunner;
}

export interface NativeSmokeOptions {
  readonly binaryPath: string;
  readonly expectedVersion: string;
  readonly run?: CommandRunner;
  readonly workDir?: string;
}

export interface NativeSmokeResult {
  readonly version: string;
}

export interface ChecksumEntry {
  readonly relativePath: string;
  readonly sha256: string;
}

export interface WriteChecksumsOptions {
  readonly directory: string;
  readonly entries: readonly ChecksumEntry[];
  readonly fileName?: string;
}

export interface WrittenChecksums {
  readonly content: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface VerifyChecksumsOptions {
  readonly directory: string;
  readonly expectedPaths?: readonly string[];
  readonly fileName?: string;
}

export interface ChecksumsVerification {
  readonly entries: readonly ChecksumEntry[];
  readonly errors: readonly string[];
  readonly ok: boolean;
}

export interface ArtifactInput {
  readonly kind: ReleaseManifestFileKind;
  readonly relativePath: string;
}

export interface ReleaseManifestAssemblyOptions {
  readonly artifacts: readonly ArtifactInput[];
  readonly changelogPath: string;
  readonly channel: ReleaseManifestChannel;
  readonly directory: string;
  readonly packageJsonPath: string;
  readonly releaseNotesPath: string;
  readonly repository: string;
  readonly runAttempt: string;
  readonly runId: string;
  readonly sourceSha: string;
  readonly targets: readonly string[];
  readonly toolchain: ReleaseManifestToolchain;
  readonly version: string;
}

export interface ReleaseManifestAssemblyResult {
  readonly errors: readonly string[];
  readonly manifest: ReleaseManifest | undefined;
  readonly ok: boolean;
}

export interface ReleasePackagingOptions {
  readonly changelogPath: string;
  readonly channel: ReleaseManifestChannel;
  readonly checkoutDir: string;
  readonly outputDir: string;
  readonly releaseNotesPath: string;
  readonly repository: string;
  readonly run?: CommandRunner;
  readonly runAttempt: string;
  readonly runId: string;
  readonly sourceSha: string;
  readonly targets?: readonly string[];
  readonly toolchain?: ReleaseManifestToolchain;
  readonly version: string;
  readonly workDir?: string;
}

export interface ReleasePackagingResult {
  readonly checksumsPath: string;
  readonly compatAlias: ReleaseManifestFile | undefined;
  readonly manifest: ReleaseManifest;
  readonly manifestPath: string;
  readonly nativeArchives: readonly NativeArchive[];
  readonly npmTarball: PreparedTarball;
}

interface SpawnPlan {
  readonly args: readonly string[];
  readonly executable: string;
  readonly windowsVerbatimArguments: boolean;
}

const HOST_TARGETS: readonly {
  readonly arch: string;
  readonly platform: string;
  readonly target: string;
}[] = [
  {arch: 'arm64', platform: 'darwin', target: 'darwin-arm64'},
  {arch: 'x64', platform: 'darwin', target: 'darwin-x64'},
  {arch: 'arm64', platform: 'linux', target: 'linux-arm64'},
  {arch: 'x64', platform: 'linux', target: 'linux-x64'},
  {arch: 'x64', platform: 'win32', target: 'windows-x64'},
];

/** The Bun that runs this script is the pinned Bun from `.bun-version`. */
const BUN_EXECUTABLE = process.execPath;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= 400 ? trimmed : `${trimmed.slice(0, 400)}...`;
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function planSpawn(command: readonly string[]): SpawnPlan {
  const executable = command.at(0);
  const args = command.slice(1);
  if (executable === undefined) {
    throw new Error('command must not be empty');
  }
  const needsCommandShell =
    process.platform === 'win32' &&
    (executable === 'npm' ||
      executable.endsWith('.cmd') ||
      executable.endsWith('.bat'));
  if (!needsCommandShell) {
    return {args, executable, windowsVerbatimArguments: false};
  }
  const quote = (value: string): string =>
    /[\s"&|<>^()]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  return {
    args: ['/d', '/s', '/c', `"${command.map(quote).join(' ')}"`],
    executable: process.env.ComSpec ?? 'cmd.exe',
    windowsVerbatimArguments: true,
  };
}

export const defaultCommandRunner: CommandRunner = async (command, options) => {
  const plan = planSpawn(command);
  const child = Bun.spawn([plan.executable, ...plan.args], {
    cwd: options.cwd,
    env: {...process.env, ...options.env},
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return {code, stdout, stderr};
};

async function runChecked(
  run: CommandRunner,
  command: readonly string[],
  options: CommandOptions,
  label: string,
): Promise<CommandResult> {
  const result = await run(command, options);
  if (result.code !== 0) {
    throw new Error(
      `${label} failed (exit ${result.code}): ${truncate(result.stderr)}`,
    );
  }
  return result;
}

async function listDirectory(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    // A missing directory is an empty one: the caller creates it next.
    return [];
  }
}

async function sha256File(path: string): Promise<string> {
  try {
    return sha256Hex(await readFile(path));
  } catch (error: unknown) {
    throw new Error(`could not hash ${path}: ${describeError(error)}`, {
      cause: error,
    });
  }
}

function assertReleaseVersion(version: string, label: string): void {
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(`${label} must be a semver version, got "${version}"`);
  }
}

/** Paths inside a package that must never ship, reported instead of thrown. */
export function findForbiddenPackagePaths(
  paths: readonly string[],
): readonly string[] {
  return findForbiddenPackagePathMatches(paths);
}

export function findMissingPackageFiles(
  paths: readonly string[],
): readonly string[] {
  const present = new Set(paths.map((path) => toPosixPath(path)));
  return REQUIRED_PACKAGE_FILES.filter((file) => !present.has(file));
}

function assertPackageContents(paths: readonly string[], label: string): void {
  const forbidden = findForbiddenPackagePaths(paths);
  if (forbidden.length > 0) {
    throw new Error(
      `${label} contains paths that must not ship: ${forbidden.join(', ')}`,
    );
  }
  const missing = findMissingPackageFiles(paths);
  if (missing.length > 0) {
    throw new Error(
      `${label} is missing required files: ${missing.join(', ')}`,
    );
  }
}

export function nativeTargetForName(name: string): NativeTarget | undefined {
  return NATIVE_TARGETS.find((target) => target.target === name);
}

export function parseTargetNames(value: string): readonly string[] {
  const names = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (names.length === 0) {
    throw new Error('at least one native target is required');
  }
  for (const name of names) {
    if (nativeTargetForName(name) === undefined) {
      throw new Error(
        `unknown native target "${name}"; expected one of ${RELEASE_MANIFEST_TARGETS.join(', ')}`,
      );
    }
  }
  return names;
}

export function hostNativeTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): NativeTarget | undefined {
  const match = HOST_TARGETS.find(
    (entry) => entry.platform === platform && entry.arch === arch,
  );
  return match === undefined ? undefined : nativeTargetForName(match.target);
}

async function copySourceTree(
  sourceDir: string,
  destinationDir: string,
): Promise<void> {
  await mkdir(destinationDir, {recursive: true});
  for (const entry of await readdir(sourceDir, {withFileTypes: true})) {
    if (entry.isDirectory()) {
      if (isForbiddenPackagePath(entry.name)) {
        continue;
      }
      await copySourceTree(
        join(sourceDir, entry.name),
        join(destinationDir, entry.name),
      );
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (isForbiddenPackagePath(entry.name)) {
      continue;
    }
    await copyFile(
      join(sourceDir, entry.name),
      join(destinationDir, entry.name),
    );
  }
}

/**
 * Stage a copy of the publishable package sources. The checkout is only read, so
 * a release build can never leave a version bump or a stray artifact behind.
 */
async function copyPackageSources(
  checkoutDir: string,
  stageDir: string,
): Promise<void> {
  const root = resolve(checkoutDir);
  for (const name of PACKAGE_METADATA_FILES) {
    await copyFile(join(root, name), join(stageDir, name));
  }
  await copySourceTree(join(root, 'src'), join(stageDir, 'src'));
}

interface PackMetadataEntry {
  readonly filename?: string;
  readonly files?: readonly {readonly path?: string}[];
}

function parsePackOutput(stdout: string): {
  readonly filename: string;
  readonly files: readonly string[];
} {
  const start = stdout.indexOf('[');
  const end = stdout.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`failed to parse npm pack output:\n${stdout}`);
  }
  const parsed = JSON.parse(stdout.slice(start, end + 1)) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('npm pack returned no package metadata');
  }
  const [entry] = parsed as readonly PackMetadataEntry[];
  if (entry.filename === undefined) {
    throw new Error('npm pack metadata is missing the tarball filename');
  }
  const files: string[] = [];
  for (const file of entry.files ?? []) {
    if (typeof file.path === 'string') {
      files.push(file.path);
    }
  }
  return {filename: entry.filename, files};
}

/**
 * Pack the npm source package exactly once.
 *
 * The version bump happens in a fresh staging copy under a per-invocation run
 * directory, never in the checkout or a reused stage, and the resulting
 * tarball is both validated against its own pack manifest and re-read from
 * disk so a lying manifest cannot slip past.
 */
export async function prepareNpmTarball(
  options: PrepareNpmTarballOptions,
): Promise<PreparedTarball> {
  const ownedWorkDir = options.workDir === undefined;
  let workDir: string | undefined;
  let runDir: string | undefined;
  try {
    workDir =
      options.workDir === undefined
        ? await mkdtemp(join(tmpdir(), 'agent-exporter-npm-'))
        : resolve(options.workDir);
    await mkdir(workDir, {recursive: true});
    runDir = await mkdtemp(join(workDir, 'run-'));
    return await packNpmTarballInRunDir(options, runDir);
  } finally {
    if (runDir !== undefined) {
      await rm(runDir, {recursive: true, force: true});
    }
    if (ownedWorkDir && workDir !== undefined) {
      await rm(workDir, {recursive: true, force: true});
    }
  }
}

async function packNpmTarballInRunDir(
  options: PrepareNpmTarballOptions,
  runDir: string,
): Promise<PreparedTarball> {
  const run = options.run ?? defaultCommandRunner;
  assertReleaseVersion(options.version, 'version');
  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, {recursive: true});

  const stageDir = join(runDir, 'stage');
  await mkdir(stageDir, {recursive: true});
  await copyPackageSources(options.checkoutDir, stageDir);

  await runChecked(
    run,
    [
      'npm',
      'version',
      options.version,
      '--no-git-tag-version',
      '--ignore-scripts',
      '--allow-same-version',
    ],
    {cwd: stageDir},
    'npm version',
  );

  const stagedPackage = JSON.parse(
    await readFile(join(stageDir, 'package.json'), 'utf8'),
  ) as {name?: string; version?: string};
  if (stagedPackage.name !== NPM_PACKAGE_NAME) {
    throw new Error(
      `unexpected staged package name: "${stagedPackage.name ?? ''}"`,
    );
  }
  if (stagedPackage.version !== options.version) {
    throw new Error(
      `staged package version is "${stagedPackage.version ?? ''}", expected "${options.version}"`,
    );
  }

  const packResult = await runChecked(
    run,
    [
      'npm',
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      outputDir,
    ],
    {cwd: stageDir},
    'npm pack',
  );
  const packEntry = parsePackOutput(packResult.stdout);
  const expectedFileName = `${NPM_PACKAGE_NAME}-${options.version}.tgz`;
  if (packEntry.filename !== expectedFileName) {
    throw new Error(
      `npm pack produced "${packEntry.filename}", expected "${expectedFileName}"`,
    );
  }

  const tarballPath = join(outputDir, packEntry.filename);
  assertPackageContents(packEntry.files, 'npm pack manifest');

  // Re-read the produced tarball: the pack manifest is a claim, not proof.
  const extractionDir = join(runDir, 'tarball');
  await mkdir(extractionDir, {recursive: true});
  await runChecked(
    run,
    ['tar', '-xzf', tarballPath, '-C', extractionDir],
    {cwd: extractionDir},
    'tar extraction',
  );
  const extractedRoot = join(extractionDir, 'package');
  const extractedEntries = await readdir(extractedRoot, {recursive: true});
  const extractedFiles = extractedEntries.map((entry) => toPosixPath(entry));
  assertPackageContents(extractedFiles, 'npm tarball');
  const tarballPackage = JSON.parse(
    await readFile(join(extractedRoot, 'package.json'), 'utf8'),
  ) as {version?: string};
  if (tarballPackage.version !== options.version) {
    throw new Error(
      `tarball package version is "${tarballPackage.version ?? ''}", expected "${options.version}"`,
    );
  }

  const contents = await readFile(tarballPath);
  return {
    byteLength: contents.byteLength,
    files: packEntry.files,
    packageName: NPM_PACKAGE_NAME,
    packageVersion: options.version,
    relativePath: packEntry.filename,
    sha256: sha256Hex(contents),
    sriSha512: sriSha512Hex(contents),
    tarballPath,
  };
}

async function createArchive(
  run: CommandRunner,
  target: NativeTarget,
  archivePath: string,
  stageDir: string,
): Promise<void> {
  if (target.archiveExtension === 'zip') {
    const command =
      process.platform === 'win32'
        ? [
            'tar',
            '-a',
            '-c',
            '-f',
            archivePath,
            '-C',
            stageDir,
            target.binaryName,
          ]
        : ['zip', '-j', '-q', archivePath, join(stageDir, target.binaryName)];
    await runChecked(run, command, {cwd: stageDir}, 'zip archive');
    return;
  }
  await runChecked(
    run,
    ['tar', '-czf', archivePath, '-C', stageDir, target.binaryName],
    {cwd: stageDir},
    'tar archive',
  );
}

/** Compile one native target and archive the executable for distribution. */
export async function buildNativeArchive(
  options: BuildNativeArchiveOptions,
): Promise<NativeArchive> {
  const run = options.run ?? defaultCommandRunner;
  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, {recursive: true});

  const ownedWorkDir = options.workDir === undefined;
  const workDir =
    options.workDir === undefined
      ? await mkdtemp(join(tmpdir(), 'agent-exporter-native-'))
      : resolve(options.workDir);

  try {
    const stageDir = join(workDir, options.target.target);
    await mkdir(stageDir, {recursive: true});
    const binaryPath = join(stageDir, options.target.binaryName);

    await runChecked(
      run,
      [
        BUN_EXECUTABLE,
        'build',
        'src/cli.ts',
        '--compile',
        '--minify',
        `--target=${options.target.bunTarget}`,
        '--outfile',
        binaryPath,
      ],
      {cwd: resolve(options.checkoutDir)},
      `bun build --compile (${options.target.target})`,
    );

    const binary = await stat(binaryPath).catch((error: unknown) => {
      throw new Error(
        `compiled binary for ${options.target.target} is missing: ${describeError(error)}`,
        {cause: error},
      );
    });
    if (!binary.isFile() || binary.size === 0) {
      throw new Error(`compiled binary for ${options.target.target} is empty`);
    }

    const archivePath = join(outputDir, options.target.archiveName);
    await createArchive(run, options.target, archivePath, stageDir);

    const archiveContents = await readFile(archivePath);
    const binaryContents = await readFile(binaryPath);
    return {
      archivePath,
      binaryByteLength: binaryContents.byteLength,
      binaryName: options.target.binaryName,
      binaryPath,
      binarySha256: sha256Hex(binaryContents),
      byteLength: archiveContents.byteLength,
      relativePath: options.target.archiveName,
      sha256: sha256Hex(archiveContents),
      sriSha512: sriSha512Hex(archiveContents),
      target: options.target.target,
    };
  } finally {
    if (ownedWorkDir) {
      await rm(workDir, {recursive: true, force: true});
    }
  }
}

function archiveBinaryName(entries: readonly string[]): string | undefined {
  return entries.find(
    (entry) =>
      entry === COMPAT_ALIAS_FILE_NAME ||
      entry === `${COMPAT_ALIAS_FILE_NAME}.exe`,
  );
}

/** Extract a release archive and locate the executable it carries. */
export async function extractReleaseArchive(
  options: ExtractReleaseArchiveOptions,
): Promise<ArchiveExtraction> {
  const run = options.run ?? defaultCommandRunner;
  const archivePath = resolve(options.archivePath);
  const destinationDir = resolve(options.destinationDir);

  const archive = await stat(archivePath).catch((error: unknown) => {
    throw new Error(`archive is missing: ${describeError(error)}`, {
      cause: error,
    });
  });
  if (!archive.isFile()) {
    throw new Error(`archive is not a file: ${archivePath}`);
  }

  await mkdir(destinationDir, {recursive: true});
  if (archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')) {
    await runChecked(
      run,
      ['tar', '-xzf', archivePath, '-C', destinationDir],
      {cwd: destinationDir},
      'tar extraction',
    );
  } else if (archivePath.endsWith('.zip')) {
    const command =
      process.platform === 'win32'
        ? ['tar', '-xf', archivePath, '-C', destinationDir]
        : ['unzip', '-q', '-o', archivePath, '-d', destinationDir];
    await runChecked(run, command, {cwd: destinationDir}, 'zip extraction');
  } else {
    throw new Error(`unsupported archive extension: ${archivePath}`);
  }

  const extractedEntries = await readdir(destinationDir, {recursive: true});
  const entries = extractedEntries.map((entry) => toPosixPath(entry));
  const binaryName = archiveBinaryName(entries);
  if (binaryName === undefined) {
    throw new Error(
      `archive carries no ${COMPAT_ALIAS_FILE_NAME} executable: ${entries.join(', ')}`,
    );
  }
  return {
    binaryName,
    binaryPath: join(destinationDir, binaryName),
    destinationDir,
    entries,
  };
}

/**
 * Run an extracted native binary the way a user would: `--version` must match the
 * release, `--help` must list the commands, and an empty JSON export against an
 * in-memory database must succeed with isolated HOME and temp state.
 */
export async function smokeNativeBinary(
  options: NativeSmokeOptions,
): Promise<NativeSmokeResult> {
  const run = options.run ?? defaultCommandRunner;
  const ownedWorkDir = options.workDir === undefined;
  const workDir =
    options.workDir === undefined
      ? await mkdtemp(join(tmpdir(), 'agent-exporter-native-smoke-'))
      : resolve(options.workDir);

  try {
    const home = join(workDir, 'home');
    const state = join(workDir, 'tmp');
    await mkdir(home, {recursive: true});
    await mkdir(state, {recursive: true});
    const env: Record<string, string> = {
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      TMPDIR: state,
      TEMP: state,
      TMP: state,
    };

    const binaryPath = resolve(options.binaryPath);
    const runBinary = async (args: readonly string[]): Promise<CommandResult> =>
      await run([binaryPath, ...args], {cwd: workDir, env});

    const versionResult = await runBinary(['--version']);
    if (versionResult.code !== 0) {
      throw new Error(
        `--version failed (${versionResult.code}): ${truncate(versionResult.stderr)}`,
      );
    }
    const version = versionResult.stdout.trim();
    if (version !== options.expectedVersion) {
      throw new Error(
        `version mismatch: expected "${options.expectedVersion}", got "${version}"`,
      );
    }

    const helpResult = await runBinary(['--help']);
    if (helpResult.code !== 0) {
      throw new Error(
        `--help failed (${helpResult.code}): ${truncate(helpResult.stderr)}`,
      );
    }
    if (
      !helpResult.stdout.includes('json') ||
      !helpResult.stdout.includes('export')
    ) {
      throw new Error(`--help output is missing expected commands`);
    }

    const jsonResult = await runBinary(['json', '--db', ':memory:']);
    if (jsonResult.code !== 0) {
      throw new Error(
        `json --db :memory: failed (${jsonResult.code}): ${truncate(jsonResult.stderr)}`,
      );
    }
    const parsed: unknown = JSON.parse(jsonResult.stdout.trim());
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length !== 0
    ) {
      throw new Error(
        `json --db :memory: expected an empty object, got: ${JSON.stringify(parsed)}`,
      );
    }

    return {version};
  } finally {
    if (ownedWorkDir) {
      await rm(workDir, {recursive: true, force: true});
    }
  }
}

export function formatChecksumsFile(entries: readonly ChecksumEntry[]): string {
  const sorted = [...entries].sort((left, right) => {
    if (left.relativePath === right.relativePath) {
      return 0;
    }
    return left.relativePath < right.relativePath ? -1 : 1;
  });
  return `${sorted
    .map((entry) => `${entry.sha256}  ${entry.relativePath}`)
    .join('\n')}\n`;
}

/** Write a sha256sum-compatible manifest that never lists itself. */
export async function writeChecksumsFile(
  options: WriteChecksumsOptions,
): Promise<WrittenChecksums> {
  const fileName = options.fileName ?? CHECKSUMS_FILE_NAME;
  if (options.entries.length === 0) {
    throw new Error('checksums need at least one entry');
  }
  const paths = options.entries.map((entry) => entry.relativePath);
  if (new Set(paths).size !== paths.length) {
    throw new Error('checksum entries repeat a path');
  }
  if (paths.includes(fileName)) {
    throw new Error(`${fileName} must not list itself`);
  }
  const content = formatChecksumsFile(options.entries);
  const path = join(resolve(options.directory), fileName);
  await writeFile(path, content, 'utf8');
  return {content, path, relativePath: fileName};
}

/** Recompute every digest in a checksum file, so a tampered artifact fails. */
export async function verifyChecksumsFile(
  options: VerifyChecksumsOptions,
): Promise<ChecksumsVerification> {
  const directory = resolve(options.directory);
  const fileName = options.fileName ?? CHECKSUMS_FILE_NAME;
  const errors: string[] = [];
  const entries: ChecksumEntry[] = [];

  let contents: string;
  try {
    contents = await readFile(join(directory, fileName), 'utf8');
  } catch (error: unknown) {
    return {
      entries,
      errors: [`${fileName} is missing: ${describeError(error)}`],
      ok: false,
    };
  }

  const seen = new Set<string>();
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) {
      continue;
    }
    const match = CHECKSUM_LINE_PATTERN.exec(line);
    if (match === null) {
      errors.push(`${fileName}:${index + 1} is not "<sha256>  <path>"`);
      continue;
    }
    const digest = match[1].toLowerCase();
    const relativePath = toPosixPath(match[2]).replace(/^\.\//, '');
    if (relativePath === fileName) {
      errors.push(`${fileName} must not list itself`);
      continue;
    }
    if (isAbsolute(relativePath) || relativePath.split('/').includes('..')) {
      errors.push(`${fileName}:${index + 1} escapes the artifact directory`);
      continue;
    }
    if (seen.has(relativePath)) {
      errors.push(`${fileName} repeats "${relativePath}"`);
      continue;
    }
    seen.add(relativePath);

    let artifact: Uint8Array;
    try {
      artifact = await readFile(join(directory, relativePath));
    } catch (error: unknown) {
      errors.push(`${relativePath} is missing: ${describeError(error)}`);
      continue;
    }
    const actual = sha256Hex(artifact);
    if (actual !== digest) {
      errors.push(
        `${relativePath} has sha256 ${actual}, checksum says ${digest}`,
      );
      continue;
    }
    entries.push({relativePath, sha256: actual});
  }

  if (options.expectedPaths !== undefined) {
    const expected = new Set(
      options.expectedPaths.map((path) => toPosixPath(path)),
    );
    const missing = [...expected].filter((path) => !seen.has(path)).sort();
    const extra = [...seen].filter((path) => !expected.has(path)).sort();
    if (missing.length > 0) {
      errors.push(`${fileName} is missing entries: ${missing.join(', ')}`);
    }
    if (extra.length > 0) {
      errors.push(`${fileName} lists unexpected entries: ${extra.join(', ')}`);
    }
  }

  return {entries, errors, ok: errors.length === 0};
}

/** Describe one artifact by its own bytes; the manifest carries no host paths. */
export async function describeArtifact(
  directory: string,
  artifact: ArtifactInput,
): Promise<ReleaseManifestFile> {
  const relativePath = toPosixPath(artifact.relativePath);
  const contents = await readFile(join(resolve(directory), relativePath));
  return {
    relativePath,
    byteLength: contents.byteLength,
    sha256: sha256Hex(contents),
    ...(artifact.kind === 'npm-tarball'
      ? {sriSha512: sriSha512Hex(contents)}
      : {}),
    kind: artifact.kind,
  };
}

/**
 * Assemble the release manifest and validate it against the artifact directory,
 * the caller's expectations, and schema version 1.
 */
export async function assembleReleaseManifest(
  options: ReleaseManifestAssemblyOptions,
): Promise<ReleaseManifestAssemblyResult> {
  assertReleaseVersion(options.version, 'version');
  if (!SOURCE_SHA_PATTERN.test(options.sourceSha)) {
    throw new Error(
      `sourceSha must be a 40 character lowercase hex commit SHA, got "${options.sourceSha}"`,
    );
  }

  const errors: string[] = [];
  const files: ReleaseManifestFile[] = [];
  const seen = new Set<string>();
  for (const artifact of options.artifacts) {
    const relativePath = toPosixPath(artifact.relativePath);
    if (seen.has(relativePath)) {
      errors.push(`files repeats relativePath "${relativePath}"`);
      continue;
    }
    seen.add(relativePath);
    try {
      files.push(
        await describeArtifact(options.directory, {
          kind: artifact.kind,
          relativePath,
        }),
      );
    } catch (error: unknown) {
      errors.push(
        `${relativePath} could not be described: ${describeError(error)}`,
      );
    }
  }
  if (
    !options.artifacts.some((artifact) => artifact.kind === 'release-notes')
  ) {
    errors.push('artifacts must include the release notes file');
  }

  const [packageJsonHash, releaseNotesHash, changelogHash] = await Promise.all([
    sha256File(options.packageJsonPath),
    sha256File(options.releaseNotesPath),
    sha256File(options.changelogPath),
  ]);

  const releaseNotesArtifact = files.find(
    (file) => file.kind === 'release-notes',
  );
  if (
    releaseNotesArtifact !== undefined &&
    releaseNotesArtifact.sha256 !== releaseNotesHash
  ) {
    errors.push(
      `releaseNotesHash does not match the release notes artifact "${releaseNotesArtifact.relativePath}"`,
    );
  }

  const manifest: ReleaseManifest = {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    repository: options.repository,
    channel: options.channel,
    version: options.version,
    tag: `v${options.version}`,
    sourceSha: options.sourceSha,
    preparedPackageVersion: options.version,
    packageJsonHash,
    releaseNotesHash,
    changelogHash,
    runId: options.runId,
    runAttempt: options.runAttempt,
    targets: [...options.targets],
    files,
    toolchain: options.toolchain,
  };

  const validation = await validateReleaseManifest(manifest, {
    directory: resolve(options.directory),
    expectedChannel: options.channel,
    expectedFiles: options.artifacts.map((artifact) =>
      toPosixPath(artifact.relativePath),
    ),
    expectedRepository: options.repository,
    expectedSourceSha: options.sourceSha,
    expectedTargets: options.targets,
    expectedVersion: options.version,
  });

  const allErrors = [...errors, ...validation.errors];
  return {
    errors: allErrors,
    manifest: allErrors.length === 0 ? validation.manifest : undefined,
    ok: allErrors.length === 0,
  };
}

async function readToolVersion(
  run: CommandRunner,
  command: readonly string[],
  label: string,
  cwd: string,
): Promise<string> {
  const result = await runChecked(run, command, {cwd}, `${label} --version`);
  const match = VERSION_OUTPUT_PATTERN.exec(result.stdout);
  if (match === null) {
    throw new Error(
      `could not read the ${label} version from "${result.stdout.trim()}"`,
    );
  }
  return match[0];
}

export async function readToolchain(
  run: CommandRunner,
  cwd: string = process.cwd(),
): Promise<ReleaseManifestToolchain> {
  const [bun, node, npm] = await Promise.all([
    readToolVersion(run, [BUN_EXECUTABLE, '--version'], 'bun', cwd),
    readToolVersion(run, ['node', '--version'], 'node', cwd),
    readToolVersion(run, ['npm', '--version'], 'npm', cwd),
  ]);
  return {bun, node, npm};
}

async function prepareOutputDirectory(directory: string): Promise<void> {
  const existing = await listDirectory(directory);
  if (existing.length > 0) {
    throw new Error(
      `output directory must be empty so stale artifacts cannot ship: ${directory}`,
    );
  }
  await mkdir(directory, {recursive: true});
}

/** Produce the full verified artifact set: tarball, native matrix, checksums, manifest. */
export async function packageRelease(
  options: ReleasePackagingOptions,
): Promise<ReleasePackagingResult> {
  const run = options.run ?? defaultCommandRunner;
  const outputDir = resolve(options.outputDir);
  await prepareOutputDirectory(outputDir);

  // Every invocation gets a fresh run directory under the work root so stale
  // stages, extractions, and binaries can never survive into a new release.
  const ownedWorkRoot = options.workDir === undefined;
  let workRoot: string | undefined;
  let runDir: string | undefined;
  try {
    workRoot =
      options.workDir === undefined
        ? await mkdtemp(join(tmpdir(), 'agent-exporter-release-'))
        : resolve(options.workDir);
    await mkdir(workRoot, {recursive: true});
    runDir = await mkdtemp(join(workRoot, 'run-'));
    return await produceReleaseArtifacts(options, run, outputDir, runDir);
  } finally {
    if (runDir !== undefined) {
      await rm(runDir, {recursive: true, force: true});
    }
    if (ownedWorkRoot && workRoot !== undefined) {
      await rm(workRoot, {recursive: true, force: true});
    }
  }
}

async function produceReleaseArtifacts(
  options: ReleasePackagingOptions,
  run: CommandRunner,
  outputDir: string,
  workDir: string,
): Promise<ReleasePackagingResult> {
  const npmTarballOptions: PrepareNpmTarballOptions = {
    checkoutDir: options.checkoutDir,
    outputDir,
    version: options.version,
    run,
  };
  const npmTarball = await packNpmTarballInRunDir(npmTarballOptions, workDir);

  // Reuse the bumped staging tree for native compilation so compiled binaries
  // and packageJsonHash match the planned version instead of the unbumped
  // checkout. Link node_modules only after npm pack so dependencies never enter
  // the tarball staging step.
  const stageDir = join(workDir, 'stage');
  const checkoutRoot = resolve(options.checkoutDir);
  const checkoutTsconfig = join(checkoutRoot, 'tsconfig.json');
  try {
    await copyFile(checkoutTsconfig, join(stageDir, 'tsconfig.json'));
  } catch {
    // tsconfig.json is optional when compiling standalone CLI sources
  }
  const checkoutNodeModules = join(checkoutRoot, 'node_modules');
  const stageNodeModules = join(stageDir, 'node_modules');
  try {
    const nodeModulesStat = await stat(checkoutNodeModules);
    if (nodeModulesStat.isDirectory()) {
      await symlink(
        checkoutNodeModules,
        stageNodeModules,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }
  } catch {
    // Fake command-runner tests may omit node_modules in synthetic checkouts
  }

  const targetNames = options.targets ?? [...RELEASE_MANIFEST_TARGETS];
  const nativeArchives: NativeArchive[] = [];
  for (const name of targetNames) {
    const target = nativeTargetForName(name);
    if (target === undefined) {
      throw new Error(
        `unknown native target "${name}"; expected one of ${RELEASE_MANIFEST_TARGETS.join(', ')}`,
      );
    }
    nativeArchives.push(
      await buildNativeArchive({
        checkoutDir: stageDir,
        outputDir,
        target,
        run,
        workDir,
      }),
    );
  }

  let compatAlias: ReleaseManifestFile | undefined;
  const linuxX64 = nativeArchives.find(
    (archive) => archive.target === COMPAT_ALIAS_TARGET,
  );
  if (linuxX64 !== undefined) {
    const aliasPath = join(outputDir, COMPAT_ALIAS_FILE_NAME);
    const aliasContents = await readFile(linuxX64.binaryPath);
    await writeFile(aliasPath, aliasContents);
    if (process.platform !== 'win32') {
      await chmod(aliasPath, 0o755);
    }
    compatAlias = await describeArtifact(outputDir, {
      kind: 'compat-alias',
      relativePath: COMPAT_ALIAS_FILE_NAME,
    });
    if (compatAlias.sha256 !== sha256Hex(aliasContents)) {
      throw new Error(
        `compatibility alias ${COMPAT_ALIAS_FILE_NAME} does not match the extracted ${COMPAT_ALIAS_TARGET} binary`,
      );
    }
  }

  // The notes are produced before packaging, so they are copied in rather than
  // required to already sit in the fresh artifact directory.
  const releaseNotesTarget = join(outputDir, RELEASE_NOTES_FILE_NAME);
  await copyFile(resolve(options.releaseNotesPath), releaseNotesTarget);
  const releaseNotesRelative = RELEASE_NOTES_FILE_NAME;
  const artifactInputs: ArtifactInput[] = [
    {kind: 'npm-tarball', relativePath: npmTarball.relativePath},
  ];
  for (const archive of nativeArchives) {
    artifactInputs.push({
      kind: 'native-archive',
      relativePath: archive.relativePath,
    });
  }
  if (compatAlias !== undefined) {
    artifactInputs.push({
      kind: 'compat-alias',
      relativePath: compatAlias.relativePath,
    });
  }
  artifactInputs.push({
    kind: 'release-notes',
    relativePath: releaseNotesRelative,
  });

  const artifacts: ReleaseManifestFile[] = [];
  for (const input of artifactInputs) {
    artifacts.push(await describeArtifact(outputDir, input));
  }

  const checksums = await writeChecksumsFile({
    directory: outputDir,
    entries: artifacts.map((artifact) => ({
      relativePath: artifact.relativePath,
      sha256: artifact.sha256,
    })),
  });
  const checksumArtifact = await describeArtifact(outputDir, {
    kind: 'checksums',
    relativePath: checksums.relativePath,
  });

  const listed = [...artifacts, checksumArtifact];
  const verification = await verifyChecksumsFile({
    directory: outputDir,
    expectedPaths: artifacts.map((artifact) => artifact.relativePath),
  });
  if (!verification.ok) {
    throw new Error(
      `${checksums.relativePath} failed verification: ${verification.errors.join('; ')}`,
    );
  }

  const assembly = await assembleReleaseManifest({
    artifacts: listed.map((artifact) => ({
      kind: artifact.kind,
      relativePath: artifact.relativePath,
    })),
    changelogPath: options.changelogPath,
    channel: options.channel,
    directory: outputDir,
    packageJsonPath: join(stageDir, 'package.json'),
    releaseNotesPath: releaseNotesTarget,
    repository: options.repository,
    runAttempt: options.runAttempt,
    runId: options.runId,
    sourceSha: options.sourceSha,
    targets: nativeArchives.map((archive) => archive.target),
    toolchain: options.toolchain ?? (await readToolchain(run)),
    version: options.version,
  });
  if (!assembly.ok || assembly.manifest === undefined) {
    throw new Error(
      `release manifest is invalid: ${assembly.errors.join('; ')}`,
    );
  }

  const manifestPath = join(outputDir, RELEASE_MANIFEST_FILE_NAME);
  await writeFile(
    manifestPath,
    `${JSON.stringify(assembly.manifest, undefined, 2)}\n`,
    'utf8',
  );

  const onDisk = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown;
  const onDiskValidation = await validateReleaseManifest(onDisk, {
    directory: outputDir,
    expectedVersion: options.version,
  });
  if (!onDiskValidation.ok) {
    throw new Error(
      `written release manifest failed validation: ${onDiskValidation.errors.join('; ')}`,
    );
  }

  return {
    checksumsPath: checksums.path,
    compatAlias,
    manifest: assembly.manifest,
    manifestPath,
    nativeArchives,
    npmTarball,
  };
}

interface ReleasePackageCliOptions {
  readonly changelogPath: string;
  readonly channel: string;
  readonly checkoutDir: string;
  readonly help: boolean;
  readonly outputDir: string;
  readonly releaseNotesPath: string | undefined;
  readonly repository: string | undefined;
  readonly runAttempt: string;
  readonly runId: string;
  readonly sourceSha: string | undefined;
  readonly targets: string | undefined;
  readonly version: string | undefined;
}

function requireValue(argv: readonly string[], index: number): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error('expected a value after option');
  }
  return value;
}

export function parseReleasePackageArguments(
  argv: readonly string[],
): ReleasePackageCliOptions {
  const options: {
    changelogPath: string;
    channel: string;
    checkoutDir: string;
    help: boolean;
    outputDir: string;
    releaseNotesPath: string | undefined;
    repository: string | undefined;
    runAttempt: string;
    runId: string;
    sourceSha: string | undefined;
    targets: string | undefined;
    version: string | undefined;
  } = {
    changelogPath: 'CHANGELOG.md',
    channel: 'stable',
    checkoutDir: '.',
    help: false,
    outputDir: 'release-artifacts',
    releaseNotesPath: undefined,
    repository: undefined,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? '1',
    runId: process.env.GITHUB_RUN_ID ?? '0',
    sourceSha: undefined,
    targets: undefined,
    version: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--version') {
      index += 1;
      options.version = requireValue(argv, index);
    } else if (arg === '--source-sha') {
      index += 1;
      options.sourceSha = requireValue(argv, index);
    } else if (arg === '--repository') {
      index += 1;
      options.repository = requireValue(argv, index);
    } else if (arg === '--channel') {
      index += 1;
      options.channel = requireValue(argv, index);
    } else if (arg === '--output-dir') {
      index += 1;
      options.outputDir = requireValue(argv, index);
    } else if (arg === '--checkout-dir') {
      index += 1;
      options.checkoutDir = requireValue(argv, index);
    } else if (arg === '--release-notes') {
      index += 1;
      options.releaseNotesPath = requireValue(argv, index);
    } else if (arg === '--changelog') {
      index += 1;
      options.changelogPath = requireValue(argv, index);
    } else if (arg === '--targets') {
      index += 1;
      options.targets = requireValue(argv, index);
    } else if (arg === '--run-id') {
      index += 1;
      options.runId = requireValue(argv, index);
    } else if (arg === '--run-attempt') {
      index += 1;
      options.runAttempt = requireValue(argv, index);
    } else if (arg === 'package') {
      continue;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/release-package.ts package [options]

Prepares the exact release artifact set in an isolated output directory: one
npm tarball, one native archive per target, a SHA256SUMS.txt over the
deliverables, and a validated release-manifest.json. Nothing is published.

Options:
  --version <ver>         Release version to package (required)
  --source-sha <sha>      Full 40 character commit SHA being released (required)
  --repository <slug>     owner/repo recorded in the manifest
                          (default: GITHUB_REPOSITORY)
  --channel <stable|dev>  Release channel (default: stable)
  --output-dir <dir>      Empty directory that receives the artifacts
                          (default: release-artifacts)
  --checkout-dir <dir>    Source checkout to package (default: .)
  --release-notes <path>  Release notes file copied into the artifact set
  --changelog <path>      Changelog that ships with the release
                          (default: CHANGELOG.md)
  --targets <list>        Comma separated native targets
                          (default: ${RELEASE_MANIFEST_TARGETS.join(', ')})
  --run-id <id>           CI run id recorded in the manifest
  --run-attempt <n>       CI run attempt recorded in the manifest
  --help, -h              Print this help

Exit codes:
  0  the artifact set was produced and validated
  1  a packaging or validation check failed
`);
}

async function main(): Promise<number> {
  let options: ReleasePackageCliOptions;
  try {
    options = parseReleasePackageArguments(Bun.argv.slice(2));
  } catch (error: unknown) {
    console.error(`release-package: ${describeError(error)}`);
    return 1;
  }
  if (options.help) {
    printUsage();
    return 0;
  }

  const repository = options.repository ?? process.env.GITHUB_REPOSITORY;
  if (options.version === undefined || options.sourceSha === undefined) {
    console.error('release-package: --version and --source-sha are required');
    return 1;
  }
  if (options.releaseNotesPath === undefined) {
    console.error('release-package: --release-notes is required');
    return 1;
  }
  if (repository === undefined || repository.length === 0) {
    console.error('release-package: a repository slug is required');
    return 1;
  }
  if (!isReleaseChannel(options.channel)) {
    console.error(
      `release-package: unknown channel "${options.channel}"; expected dev or stable`,
    );
    return 1;
  }

  try {
    const result = await packageRelease({
      changelogPath: options.changelogPath,
      channel: options.channel,
      checkoutDir: options.checkoutDir,
      outputDir: options.outputDir,
      releaseNotesPath: options.releaseNotesPath,
      repository,
      runAttempt: options.runAttempt,
      runId: options.runId,
      sourceSha: options.sourceSha,
      ...(options.targets === undefined
        ? {}
        : {targets: parseTargetNames(options.targets)}),
      version: options.version,
    });
    console.log(
      JSON.stringify(
        {
          checksums: result.checksumsPath,
          files: result.manifest.files.map((file) => ({
            kind: file.kind,
            byteLength: file.byteLength,
            sha256: file.sha256,
            relativePath: file.relativePath,
          })),
          manifest: result.manifestPath,
          npmTarball: result.npmTarball.relativePath,
          targets: result.manifest.targets,
          version: result.manifest.version,
        },
        undefined,
        2,
      ),
    );
    return 0;
  } catch (error: unknown) {
    console.error(`::error::${describeError(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
