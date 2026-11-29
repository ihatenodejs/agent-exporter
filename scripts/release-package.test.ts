import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

import {
  sha256Hex,
  validateReleaseManifest,
  type ReleaseManifest,
} from './release-manifest';
import {
  CHECKSUMS_FILE_NAME,
  NATIVE_TARGETS,
  assembleReleaseManifest,
  buildNativeArchive,
  defaultCommandRunner,
  extractReleaseArchive,
  findForbiddenPackagePaths,
  findMissingPackageFiles,
  hostNativeTarget,
  nativeTargetForName,
  packageRelease,
  parseReleasePackageArguments,
  parseTargetNames,
  prepareNpmTarball,
  readToolchain,
  smokeNativeBinary,
  verifyChecksumsFile,
  writeChecksumsFile,
  type ArtifactInput,
  type NativeArchive,
  type PreparedTarball,
} from './release-package';

const repositoryRoot = resolve(import.meta.dir, '..');
const temporaryDirectories: string[] = [];

/** Deliberately different from the checkout version: a repack would be caught. */
const PACKAGED_VERSION = '0.0.0-smoke.1';
const SOURCE_SHA = '0123456789abcdef0123456789abcdef01234567';
const TOOLCHAIN = {bun: '1.4.5', node: '24.18.1', npm: '11.20.0'};
const HOST_TARGET = hostNativeTarget();

const BASE_ARTIFACTS: readonly ArtifactInput[] = [
  {kind: 'npm-tarball', relativePath: 'agent-exporter-9.9.9.tgz'},
  {kind: 'native-archive', relativePath: 'agent-exporter-darwin-arm64.tar.gz'},
  {kind: 'compat-alias', relativePath: 'agent-exporter'},
  {kind: 'release-notes', relativePath: 'RELEASE_NOTES.md'},
];

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function createWorkspace(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function run(command: readonly string[], cwd: string): CommandResult {
  const result = Bun.spawnSync([...command], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function runPackageSmoke(args: readonly string[]): CommandResult {
  return run(
    [process.execPath, 'run', 'scripts/package-smoke.ts', ...args],
    repositoryRoot,
  );
}

async function readCheckoutVersion(): Promise<string> {
  const raw = await readFile(join(repositoryRoot, 'package.json'), 'utf8');
  const parsed = JSON.parse(raw) as {version?: string};
  if (parsed.version === undefined) {
    throw new Error('checkout package.json has no version');
  }
  return parsed.version;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the promise to reject');
}

async function sha256File(path: string): Promise<string> {
  return sha256Hex(await readFile(path));
}

async function seedArtifacts(directory: string): Promise<void> {
  await mkdir(directory, {recursive: true});
  await writeFile(
    join(directory, 'agent-exporter-9.9.9.tgz'),
    'synthetic tarball bytes\n',
  );
  await writeFile(
    join(directory, 'agent-exporter-darwin-arm64.tar.gz'),
    'synthetic archive bytes\n',
  );
  await writeFile(join(directory, 'agent-exporter'), 'synthetic alias bytes\n');
  await writeFile(join(directory, 'RELEASE_NOTES.md'), '# 9.9.9\n');
}

async function writeSeedChecksums(directory: string): Promise<string> {
  const entries = [];
  for (const artifact of BASE_ARTIFACTS) {
    entries.push({
      relativePath: artifact.relativePath,
      sha256: await sha256File(join(directory, artifact.relativePath)),
    });
  }
  const written = await writeChecksumsFile({directory, entries});
  return written.path;
}

async function assembleSeedManifest(
  directory: string,
  changelogPath: string,
  extraArtifacts: readonly ArtifactInput[] = [],
): Promise<{
  errors: readonly string[];
  manifest: ReleaseManifest | undefined;
  ok: boolean;
}> {
  return await assembleReleaseManifest({
    artifacts: [
      ...BASE_ARTIFACTS,
      {kind: 'checksums', relativePath: CHECKSUMS_FILE_NAME},
      ...extraArtifacts,
    ],
    changelogPath,
    channel: 'stable',
    directory,
    packageJsonPath: join(repositoryRoot, 'package.json'),
    releaseNotesPath: join(directory, 'RELEASE_NOTES.md'),
    repository: 'ihatenodejs/agent-exporter',
    runAttempt: '1',
    runId: '1234567890',
    sourceSha: SOURCE_SHA,
    targets: ['darwin-arm64'],
    toolchain: TOOLCHAIN,
    version: '9.9.9',
  });
}

afterAll(async () => {
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

describe('npm source package', () => {
  let workspace = '';
  let prepared: PreparedTarball | undefined;

  beforeAll(async () => {
    workspace = await createWorkspace('agent-exporter-release-');
    prepared = await prepareNpmTarball({
      checkoutDir: repositoryRoot,
      outputDir: join(workspace, 'release'),
      version: PACKAGED_VERSION,
    });
  }, 300_000);

  test('packs exactly one tarball and leaves the checkout version alone', async () => {
    const tarball = prepared;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const checkoutVersion = await readCheckoutVersion();
    expect(checkoutVersion).not.toBe(PACKAGED_VERSION);

    expect(tarball.relativePath).toBe(`agent-exporter-${PACKAGED_VERSION}.tgz`);
    expect(tarball.packageVersion).toBe(PACKAGED_VERSION);
    expect(tarball.byteLength).toBeGreaterThan(0);
    expect(tarball.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(tarball.sriSha512.startsWith('sha512-')).toBe(true);
    expect(findForbiddenPackagePaths(tarball.files)).toEqual([]);
    expect(findMissingPackageFiles(tarball.files)).toEqual([]);
  }, 300_000);

  test('smoke installs the supplied tarball without repacking it', async () => {
    const tarball = prepared;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const digestBefore = await sha256File(tarball.tarballPath);
    const checkoutVersion = await readCheckoutVersion();

    const result = runPackageSmoke([
      '--tarball',
      tarball.tarballPath,
      '--expected-version',
      PACKAGED_VERSION,
    ]);

    expect(result.stderr).not.toContain('Smoke verification failed');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Using supplied tarball (no repack)');
    expect(result.stdout).toContain('All package smoke checks passed');

    expect(await sha256File(tarball.tarballPath)).toBe(digestBefore);
    expect(await readCheckoutVersion()).toBe(checkoutVersion);
  }, 300_000);

  test('smoke rejects a version that does not match the tarball', () => {
    const tarball = prepared;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const result = runPackageSmoke([
      '--tarball',
      tarball.tarballPath,
      '--expected-version',
      '9.9.9',
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('does not match expected version');
  }, 300_000);

  test('smoke rejects a tampered tarball', async () => {
    const tarball = prepared;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const tamperedPath = join(workspace, 'tampered.tgz');
    const contents = await readFile(tarball.tarballPath);
    contents[Math.floor(contents.byteLength / 2)] = 0x00;
    await writeFile(tamperedPath, contents);

    const result = runPackageSmoke([
      '--tarball',
      tamperedPath,
      '--expected-version',
      PACKAGED_VERSION,
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Smoke verification failed');
  }, 300_000);

  test('smoke documents its flags and rejects unknown ones', () => {
    const help = runPackageSmoke(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('--tarball <path>');
    expect(help.stdout).toContain('--expected-version <ver>');

    const unknown = runPackageSmoke(['--nope']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain('unknown argument: --nope');
  });
});

describe('native matrix', () => {
  let workspace = '';
  let archive: NativeArchive | undefined;

  beforeAll(async () => {
    workspace = await createWorkspace('agent-exporter-native-');
    if (HOST_TARGET !== undefined) {
      archive = await buildNativeArchive({
        checkoutDir: repositoryRoot,
        outputDir: join(workspace, 'release'),
        target: HOST_TARGET,
      });
    }
  }, 300_000);

  test('covers the documented targets and rejects unknown ones', () => {
    expect(NATIVE_TARGETS.map((target) => target.target)).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-x64',
      'linux-arm64',
      'windows-x64',
    ]);
    expect(nativeTargetForName('linux-x64')?.archiveName).toBe(
      'agent-exporter-linux-x64.tar.gz',
    );
    expect(nativeTargetForName('windows-x64')?.archiveName).toBe(
      'agent-exporter-windows-x64.zip',
    );
    expect(nativeTargetForName('windows-x64')?.binaryName).toBe(
      'agent-exporter.exe',
    );
    expect(nativeTargetForName('solaris-sparc')).toBeUndefined();
    expect(parseTargetNames('linux-x64,linux-arm64')).toEqual([
      'linux-x64',
      'linux-arm64',
    ]);
    expect(() => parseTargetNames('solaris-sparc')).toThrow(
      /unknown native target/,
    );
  });

  test.skipIf(HOST_TARGET === undefined)(
    'archives, extracts and executes the host binary',
    async () => {
      const host = HOST_TARGET;
      const hostArchive = archive;
      if (host === undefined || hostArchive === undefined) {
        throw new Error('buildNativeArchive did not run');
      }
      expect(hostArchive.relativePath).toBe(host.archiveName);
      expect(hostArchive.target).toBe(host.target);
      expect(hostArchive.byteLength).toBeGreaterThan(0);
      expect(hostArchive.sha256).toMatch(/^[0-9a-f]{64}$/);

      const extraction = await extractReleaseArchive({
        archivePath: hostArchive.archivePath,
        destinationDir: join(workspace, 'extracted'),
      });
      expect(extraction.binaryName).toBe(host.binaryName);
      expect(extraction.entries).toContain(host.binaryName);

      const expectedVersion = await readCheckoutVersion();
      const smoke = await smokeNativeBinary({
        binaryPath: extraction.binaryPath,
        expectedVersion,
      });
      expect(smoke.version).toBe(expectedVersion);
    },
    300_000,
  );

  test.skipIf(HOST_TARGET === undefined)(
    'rejects a tampered native archive',
    async () => {
      const hostArchive = archive;
      if (hostArchive === undefined) {
        throw new Error('buildNativeArchive did not run');
      }
      const truncatedPath = join(workspace, 'truncated.tar.gz');
      const contents = await readFile(hostArchive.archivePath);
      await writeFile(truncatedPath, contents);
      await truncate(truncatedPath, Math.floor(contents.byteLength / 4));

      const error = await rejection(
        extractReleaseArchive({
          archivePath: truncatedPath,
          destinationDir: join(workspace, 'truncated'),
        }),
      );
      expect(error.message).toContain('tar extraction failed');
    },
    300_000,
  );
});

describe('checksums and manifest', () => {
  test('generates and verifies SHA256SUMS.txt over the deliverables', async () => {
    const workspace = await createWorkspace('agent-exporter-checksums-');
    const directory = join(workspace, 'artifacts');
    await seedArtifacts(directory);
    const checksumsPath = await writeSeedChecksums(directory);

    const contents = await readFile(checksumsPath, 'utf8');
    const lines = contents.split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(BASE_ARTIFACTS.length);
    expect(contents).not.toContain(CHECKSUMS_FILE_NAME);

    const verified = await verifyChecksumsFile({
      directory,
      expectedPaths: BASE_ARTIFACTS.map((artifact) => artifact.relativePath),
    });
    expect(verified.errors).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(verified.entries).toHaveLength(BASE_ARTIFACTS.length);
  });

  test('rejects a tampered artifact and a checksum file that lists itself', async () => {
    const workspace = await createWorkspace('agent-exporter-tamper-');
    const directory = join(workspace, 'artifacts');
    await seedArtifacts(directory);
    const checksumsPath = await writeSeedChecksums(directory);

    await writeFile(
      join(directory, 'agent-exporter-9.9.9.tgz'),
      'tampered tarball bytes\n',
    );
    const tampered = await verifyChecksumsFile({directory});
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.join('\n')).toContain(
      'agent-exporter-9.9.9.tgz has sha256',
    );

    const selfListError = await rejection(
      writeChecksumsFile({
        directory,
        entries: [{relativePath: CHECKSUMS_FILE_NAME, sha256: 'a'.repeat(64)}],
      }),
    );
    expect(selfListError.message).toMatch(/must not list itself/);

    await writeFile(
      checksumsPath,
      `${'a'.repeat(64)}  ${CHECKSUMS_FILE_NAME}\n`,
    );
    const selfReference = await verifyChecksumsFile({directory});
    expect(selfReference.ok).toBe(false);
    expect(selfReference.errors.join('\n')).toContain('must not list itself');
  });

  test('reports missing entries and a missing checksum file', async () => {
    const workspace = await createWorkspace('agent-exporter-checksum-list-');
    const directory = join(workspace, 'artifacts');
    await seedArtifacts(directory);
    await writeSeedChecksums(directory);

    const missingEntry = await verifyChecksumsFile({
      directory,
      expectedPaths: [
        ...BASE_ARTIFACTS.map((artifact) => artifact.relativePath),
        'agent-exporter-windows-x64.zip',
      ],
    });
    expect(missingEntry.ok).toBe(false);
    expect(missingEntry.errors.join('\n')).toContain('is missing entries');

    const missingFile = await verifyChecksumsFile({
      directory: join(workspace, 'absent'),
    });
    expect(missingFile.ok).toBe(false);
    expect(missingFile.errors.join('\n')).toContain('is missing');
  });

  test('assembles a manifest that validates against the artifacts on disk', async () => {
    const workspace = await createWorkspace('agent-exporter-manifest-');
    const directory = join(workspace, 'artifacts');
    const changelogPath = join(workspace, 'CHANGELOG.md');
    await seedArtifacts(directory);
    await writeFile(changelogPath, '# Changelog\n');
    await writeSeedChecksums(directory);

    const assembly = await assembleSeedManifest(directory, changelogPath);
    expect(assembly.errors).toEqual([]);
    expect(assembly.ok).toBe(true);
    expect(assembly.manifest?.schemaVersion).toBe(1);
    expect(assembly.manifest?.files).toHaveLength(BASE_ARTIFACTS.length + 1);
    expect(assembly.manifest?.targets).toEqual(['darwin-arm64']);

    const tarballFile = assembly.manifest?.files.find(
      (file) => file.kind === 'npm-tarball',
    );
    expect(tarballFile?.relativePath).toBe('agent-exporter-9.9.9.tgz');
    expect(tarballFile?.sriSha512?.startsWith('sha512-')).toBe(true);

    const validation = await validateReleaseManifest(assembly.manifest, {
      directory,
      expectedSourceSha: SOURCE_SHA,
      expectedVersion: '9.9.9',
    });
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
  });

  test('packageRelease embeds the planned version into compiled native binaries', async () => {
    const target = hostNativeTarget();
    if (target === undefined) {
      return;
    }

    const workspace = await createWorkspace('agent-exporter-pkg-version-');
    const outputDir = join(workspace, 'out');
    const notesPath = join(workspace, 'RELEASE_NOTES.md');
    const changelogPath = join(workspace, 'CHANGELOG.md');
    await writeFile(notesPath, '## Release\n\n- test\n', 'utf8');
    await writeFile(changelogPath, '# Changelog\n', 'utf8');

    const plannedVersion = '1.0.5-test.1';
    const result = await packageRelease({
      changelogPath,
      channel: 'dev',
      checkoutDir: repositoryRoot,
      outputDir,
      releaseNotesPath: notesPath,
      repository: 'ihatenodejs/agent-exporter',
      runAttempt: '1',
      runId: '12345',
      sourceSha: SOURCE_SHA,
      targets: [target.target],
      toolchain: {bun: '1.4.5', node: '24.18.1', npm: '11.16.0'},
      version: plannedVersion,
    });

    const extractDir = join(workspace, 'extracted');
    const extracted = await extractReleaseArchive({
      archivePath: result.nativeArchives[0].archivePath,
      destinationDir: extractDir,
    });
    const smoked = await smokeNativeBinary({
      binaryPath: extracted.binaryPath,
      expectedVersion: plannedVersion,
    });
    expect(smoked.version).toBe(plannedVersion);
  }, 30_000);

  test('rejects a tampered artifact, a version mismatch and an unknown file', async () => {
    const workspace = await createWorkspace('agent-exporter-manifest-bad-');
    const directory = join(workspace, 'artifacts');
    const changelogPath = join(workspace, 'CHANGELOG.md');
    await seedArtifacts(directory);
    await writeFile(changelogPath, '# Changelog\n');
    await writeSeedChecksums(directory);

    const assembly = await assembleSeedManifest(directory, changelogPath);
    const manifest = assembly.manifest;
    if (manifest === undefined) {
      throw new Error('manifest assembly failed');
    }

    await writeFile(
      join(directory, 'agent-exporter-darwin-arm64.tar.gz'),
      'rewritten archive bytes\n',
    );
    const tampered = await validateReleaseManifest(manifest, {
      directory,
      expectedVersion: '9.9.9',
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.join('\n')).toContain(
      'agent-exporter-darwin-arm64.tar.gz',
    );

    const versionMismatch = await validateReleaseManifest(manifest, {
      expectedVersion: '9.9.8',
    });
    expect(versionMismatch.ok).toBe(false);
    expect(versionMismatch.errors.join('\n')).toContain('expected "9.9.8"');

    const unknownFile = await assembleSeedManifest(directory, changelogPath, [
      {kind: 'native-archive', relativePath: 'agent-exporter-windows-x64.zip'},
    ]);
    expect(unknownFile.ok).toBe(false);
    expect(unknownFile.errors.join('\n')).toContain('could not be described');
  });
});

describe('packaging entry points', () => {
  test('reads the toolchain versions', async () => {
    const toolchain = await readToolchain(defaultCommandRunner, repositoryRoot);
    expect(toolchain.bun).toMatch(/^\d+\.\d+\.\d+/);
    expect(toolchain.node).toMatch(/^\d+\.\d+\.\d+/);
    expect(toolchain.npm).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('parses CLI arguments and rejects unknown ones', () => {
    const parsed = parseReleasePackageArguments([
      'package',
      '--version',
      '9.9.9',
      '--source-sha',
      SOURCE_SHA,
      '--targets',
      'linux-x64',
    ]);
    expect(parsed.version).toBe('9.9.9');
    expect(parsed.sourceSha).toBe(SOURCE_SHA);
    expect(parsed.targets).toBe('linux-x64');
    expect(parsed.channel).toBe('stable');
    expect(() => parseReleasePackageArguments(['--nope'])).toThrow(
      /unknown argument/,
    );
  });

  test('refuses a non-empty output directory', async () => {
    const workspace = await createWorkspace('agent-exporter-output-');
    const outputDir = join(workspace, 'release');
    await mkdir(outputDir, {recursive: true});
    await writeFile(join(outputDir, 'stale.txt'), 'stale\n');

    const error = await rejection(
      packageRelease({
        changelogPath: join(workspace, 'CHANGELOG.md'),
        channel: 'stable',
        checkoutDir: repositoryRoot,
        outputDir,
        releaseNotesPath: join(outputDir, 'RELEASE_NOTES.md'),
        repository: 'ihatenodejs/agent-exporter',
        runAttempt: '1',
        runId: '1',
        sourceSha: SOURCE_SHA,
        targets: [],
        version: '9.9.9',
      }),
    );
    expect(error.message).toMatch(/output directory must be empty/);
  });
});
