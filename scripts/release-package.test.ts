import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

import {
  sha256Hex,
  validateReleaseManifest,
  type ReleaseManifest,
} from './release-manifest';
import {
  CHECKSUMS_FILE_NAME,
  NATIVE_TARGETS,
  RELEASE_NOTES_FILE_NAME,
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
const OFFLINE_NPM_ENV: Readonly<Record<string, string>> = {
  npm_config_offline: 'true',
};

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

function run(
  command: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
): CommandResult {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: env === undefined ? process.env : {...process.env, ...env},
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

function runPackageSmoke(
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
): CommandResult {
  return run(
    [process.execPath, 'run', 'scripts/package-smoke.ts', ...args],
    repositoryRoot,
    env,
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

async function createCheckoutFixture(
  root: string,
  extraFiles: Readonly<Record<string, string>> = {},
): Promise<void> {
  await mkdir(join(root, 'src'), {recursive: true});
  await writeFile(join(root, 'LICENSE'), 'synthetic license text\n');
  await writeFile(join(root, 'README.md'), '# synthetic fixture\n');
  await writeFile(
    join(root, 'package.json'),
    `${JSON.stringify(
      {
        bin: {'agent-exporter': './src/cli.ts'},
        name: 'agent-exporter',
        type: 'module',
        version: '0.0.0',
      },
      undefined,
      2,
    )}\n`,
  );
  const cliPath = join(root, 'src', 'cli.ts');
  await writeFile(
    cliPath,
    [
      '#!/usr/bin/env bun',
      'const args = Bun.argv.slice(2);',
      "if (args.includes('--version')) {",
      `  console.log(${JSON.stringify(PACKAGED_VERSION)});`,
      "} else if (args.includes('--help')) {",
      "  console.log('Commands: json export');",
      '} else {',
      "  console.log('{}');",
      '}',
      '',
    ].join('\n'),
  );
  await chmod(cliPath, 0o755);
  for (const [relativePath, contents] of Object.entries(extraFiles)) {
    const target = join(root, relativePath);
    await mkdir(dirname(target), {recursive: true});
    await writeFile(target, contents);
  }
}

function listTarballEntries(
  tarballPath: string,
  cwd: string,
): readonly string[] {
  const result = run(['tar', '-tzf', tarballPath], cwd);
  if (result.code !== 0) {
    throw new Error(`tar listing failed: ${result.stderr}`);
  }
  return result.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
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
  extraArtifacts: readonly ArtifactInput[] = [],
): Promise<{
  errors: readonly string[];
  manifest: ReleaseManifest | undefined;
  ok: boolean;
}> {
  const releaseNotesPath = join(directory, 'RELEASE_NOTES.md');
  return await assembleReleaseManifest({
    artifacts: [
      ...BASE_ARTIFACTS,
      {kind: 'checksums', relativePath: CHECKSUMS_FILE_NAME},
      ...extraArtifacts,
    ],
    changelogPath: releaseNotesPath,
    channel: 'stable',
    directory,
    packageJsonPath: join(repositoryRoot, 'package.json'),
    releaseNotesPath,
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
  let smokeFixture: PreparedTarball | undefined;

  beforeAll(async () => {
    workspace = await createWorkspace('agent-exporter-release-');
    prepared = await prepareNpmTarball({
      checkoutDir: repositoryRoot,
      outputDir: join(workspace, 'release'),
      version: PACKAGED_VERSION,
    });
    // The default suite installs a dependency-free fixture tarball offline;
    // the registry-backed install of the real checkout stays covered by the
    // `package:smoke` CI job and `bun run audit:full`.
    const fixtureCheckout = join(workspace, 'smoke-checkout');
    await createCheckoutFixture(fixtureCheckout);
    smokeFixture = await prepareNpmTarball({
      checkoutDir: fixtureCheckout,
      outputDir: join(workspace, 'smoke-release'),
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

  test('rejects local databases and sidecars through the shared validator', () => {
    const forbidden = [
      'src/usage.db',
      'src/usage.sqlite',
      'src/usage.sqlite3',
      'src/usage.db-wal',
      'src/usage.db-shm',
      'src/usage.SQLITE',
      'src/usage.sqlite3-WAL',
      'src/cli.test.ts',
      '__tests__/fixture.ts',
      '__fixtures__/sample.json',
      'dist/agent-exporter',
      'plans/todo.md',
      'release-tooling/index.ts',
    ];
    expect(findForbiddenPackagePaths(forbidden)).toEqual(forbidden);
    expect(
      findForbiddenPackagePaths([
        'src/cli.ts',
        'src/core/database.ts',
        'package.json',
        'README.md',
      ]),
    ).toEqual([]);
  });

  test('keeps local databases and sidecars out of the staged tarball', async () => {
    const stageWorkspace = await createWorkspace('agent-exporter-db-stage-');
    const checkoutDir = join(stageWorkspace, 'checkout');
    const databaseFiles: Readonly<Record<string, string>> = {
      'src/usage.db': 'synthetic database bytes\n',
      'src/usage.sqlite': 'synthetic database bytes\n',
      'src/usage.sqlite3': 'synthetic database bytes\n',
      'src/usage.db-wal': 'synthetic sidecar bytes\n',
      'src/usage.db-shm': 'synthetic sidecar bytes\n',
      'src/usage.SQLITE3-WAL': 'synthetic sidecar bytes\n',
    };
    await createCheckoutFixture(checkoutDir, databaseFiles);
    const staged = await prepareNpmTarball({
      checkoutDir,
      outputDir: join(stageWorkspace, 'release'),
      version: PACKAGED_VERSION,
    });

    expect(staged.files).toContain('src/cli.ts');
    expect(findForbiddenPackagePaths(staged.files)).toEqual([]);
    expect(findMissingPackageFiles(staged.files)).toEqual([]);
    const tarballEntries = listTarballEntries(
      staged.tarballPath,
      stageWorkspace,
    );
    for (const databaseFile of Object.keys(databaseFiles)) {
      expect(staged.files).not.toContain(databaseFile);
      expect(tarballEntries).not.toContain(`package/${databaseFile}`);
    }
  });

  test('never overlays a stale stage when the same work root is reused', async () => {
    const stageWorkspace = await createWorkspace('agent-exporter-fresh-stage-');
    const checkoutDir = join(stageWorkspace, 'checkout');
    const workRoot = join(stageWorkspace, 'work');
    await mkdir(workRoot, {recursive: true});
    await createCheckoutFixture(checkoutDir, {
      'src/removed.ts': 'synthetic removed source bytes\n',
    });

    const first = await prepareNpmTarball({
      checkoutDir,
      outputDir: join(stageWorkspace, 'first'),
      version: PACKAGED_VERSION,
      workDir: workRoot,
    });
    expect(first.files).toContain('src/removed.ts');
    expect(await readdir(workRoot)).toEqual([]);

    await rm(join(checkoutDir, 'src', 'removed.ts'));
    const second = await prepareNpmTarball({
      checkoutDir,
      outputDir: join(stageWorkspace, 'second'),
      version: PACKAGED_VERSION,
      workDir: workRoot,
    });
    expect(second.files).not.toContain('src/removed.ts');
    expect(second.files).toContain('src/cli.ts');
    expect(second.packageVersion).toBe(PACKAGED_VERSION);
    expect(findForbiddenPackagePaths(second.files)).toEqual([]);
    expect(findMissingPackageFiles(second.files)).toEqual([]);
    expect(await readdir(workRoot)).toEqual([]);

    const tarballEntries = listTarballEntries(
      second.tarballPath,
      stageWorkspace,
    );
    expect(tarballEntries).not.toContain('package/src/removed.ts');
    expect(tarballEntries).toContain('package/src/cli.ts');
  });

  test('smoke installs the supplied tarball offline without repacking it', async () => {
    const tarball = smokeFixture;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const digestBefore = await sha256File(tarball.tarballPath);
    const checkoutVersion = await readCheckoutVersion();

    const result = runPackageSmoke(
      [
        '--tarball',
        tarball.tarballPath,
        '--expected-version',
        PACKAGED_VERSION,
      ],
      OFFLINE_NPM_ENV,
    );

    expect(result.stderr).not.toContain('Smoke verification failed');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Using supplied tarball (no repack)');
    expect(result.stdout).toContain('All package smoke checks passed');

    expect(await sha256File(tarball.tarballPath)).toBe(digestBefore);
    expect(await readCheckoutVersion()).toBe(checkoutVersion);
  }, 300_000);

  test('smoke rejects a version that does not match the tarball', () => {
    const tarball = smokeFixture;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const result = runPackageSmoke(
      ['--tarball', tarball.tarballPath, '--expected-version', '9.9.9'],
      OFFLINE_NPM_ENV,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('does not match expected version');
  }, 300_000);

  test('smoke rejects a tampered tarball', async () => {
    const tarball = smokeFixture;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const tamperedPath = join(workspace, 'tampered.tgz');
    const contents = await readFile(tarball.tarballPath);
    const middle = Math.floor(contents.byteLength / 2);
    const original = contents[middle];
    contents[middle] = original ^ 0x01;
    expect(contents[middle]).not.toBe(original);
    await writeFile(tamperedPath, contents);

    const result = runPackageSmoke(
      ['--tarball', tamperedPath, '--expected-version', PACKAGED_VERSION],
      OFFLINE_NPM_ENV,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Smoke verification failed');
  }, 300_000);

  test('smoke rejects a tarball containing a local database', async () => {
    const tarball = smokeFixture;
    if (tarball === undefined) {
      throw new Error('prepareNpmTarball did not run');
    }
    const badRoot = join(workspace, 'smoke-bad');
    await mkdir(badRoot, {recursive: true});
    const extracted = run(
      ['tar', '-xzf', tarball.tarballPath, '-C', badRoot],
      workspace,
    );
    expect(extracted.code).toBe(0);
    await writeFile(
      join(badRoot, 'package', 'src', 'usage.sqlite'),
      'synthetic database bytes\n',
    );
    const badTarballPath = join(workspace, 'smoke-bad.tgz');
    const repacked = run(
      ['tar', '-czf', badTarballPath, '-C', badRoot, 'package'],
      workspace,
    );
    expect(repacked.code).toBe(0);

    const result = runPackageSmoke(
      ['--tarball', badTarballPath, '--expected-version', PACKAGED_VERSION],
      OFFLINE_NPM_ENV,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(
      'Forbidden package path found in installed package',
    );
    expect(result.stderr).toContain('usage.sqlite');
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
    await seedArtifacts(directory);
    await writeSeedChecksums(directory);

    const assembly = await assembleSeedManifest(directory);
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
    const workDir = join(workspace, 'work');
    const notesPath = join(workspace, 'RELEASE_NOTES.md');
    await writeFile(notesPath, '## Release\n\n- test\n', 'utf8');

    const plannedVersion = '1.0.5-dev.1';
    const result = await packageRelease({
      changelogPath: notesPath,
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
      workDir,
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
    expect(await readdir(workDir)).toEqual([]);
  }, 30_000);

  test.skipIf(HOST_TARGET === undefined)(
    'packageRelease reruns cleanly with a reused workDir and fresh manifest',
    async () => {
      const host = HOST_TARGET;
      if (host === undefined) {
        throw new Error('host native target is unavailable');
      }
      const workspace = await createWorkspace('agent-exporter-pkg-rerun-');
      const checkoutDir = join(workspace, 'checkout');
      const workDir = join(workspace, 'work');
      const notesPath = join(workspace, 'RELEASE_NOTES.md');
      const version = '1.2.3';
      await mkdir(workDir, {recursive: true});
      await writeFile(notesPath, '## Release\n\n- test\n', 'utf8');
      await createCheckoutFixture(checkoutDir, {
        'src/removed.ts': 'synthetic removed source bytes\n',
      });

      const commonOptions = {
        changelogPath: notesPath,
        channel: 'stable' as const,
        checkoutDir,
        releaseNotesPath: notesPath,
        repository: 'ihatenodejs/agent-exporter',
        runAttempt: '1',
        runId: '12345',
        sourceSha: SOURCE_SHA,
        targets: [host.target],
        toolchain: TOOLCHAIN,
        version,
        workDir,
      };

      const firstOutputDir = join(workspace, 'first');
      const first = await packageRelease({
        ...commonOptions,
        outputDir: firstOutputDir,
      });
      expect(first.npmTarball.files).toContain('src/removed.ts');
      expect(
        listTarballEntries(first.npmTarball.tarballPath, workspace),
      ).toContain('package/src/removed.ts');
      expect(await readdir(workDir)).toEqual([]);

      await rm(join(checkoutDir, 'src', 'removed.ts'));

      const secondOutputDir = join(workspace, 'second');
      const second = await packageRelease({
        ...commonOptions,
        outputDir: secondOutputDir,
      });
      expect(second.npmTarball.files).not.toContain('src/removed.ts');
      expect(second.npmTarball.files).toContain('src/cli.ts');
      expect(second.npmTarball.packageVersion).toBe(version);
      expect(second.npmTarball.sha256).not.toBe(first.npmTarball.sha256);

      const secondEntries = listTarballEntries(
        second.npmTarball.tarballPath,
        workspace,
      );
      expect(secondEntries).not.toContain('package/src/removed.ts');
      expect(secondEntries).toContain('package/src/cli.ts');

      const manifest = JSON.parse(
        await readFile(second.manifestPath, 'utf8'),
      ) as ReleaseManifest;
      expect(manifest).toEqual(second.manifest);

      const expectedFiles = [
        second.npmTarball.relativePath,
        ...second.nativeArchives.map(
          (nativeArchive) => nativeArchive.relativePath,
        ),
        ...(second.compatAlias === undefined
          ? []
          : [second.compatAlias.relativePath]),
        RELEASE_NOTES_FILE_NAME,
        CHECKSUMS_FILE_NAME,
      ];
      expect(manifest.files.map((file) => file.relativePath)).toEqual(
        expectedFiles,
      );
      for (const file of manifest.files) {
        expect(file.sha256).toBe(
          await sha256File(join(secondOutputDir, file.relativePath)),
        );
      }

      const firstTarballFile = first.manifest.files.find(
        (file) => file.kind === 'npm-tarball',
      );
      expect(firstTarballFile?.sha256).toBe(first.npmTarball.sha256);

      const tarballFile = manifest.files.find(
        (file) => file.kind === 'npm-tarball',
      );
      expect(tarballFile).toEqual({
        byteLength: second.npmTarball.byteLength,
        kind: 'npm-tarball',
        relativePath: second.npmTarball.relativePath,
        sha256: second.npmTarball.sha256,
        sriSha512: second.npmTarball.sriSha512,
      });
      expect(tarballFile?.sha256).not.toBe(firstTarballFile?.sha256);

      expect(second.nativeArchives).toHaveLength(1);
      expect(second.nativeArchives[0].target).toBe(host.target);
      expect(manifest.targets).toEqual([host.target]);
      expect(
        manifest.files.some(
          (file) =>
            file.kind === 'native-archive' &&
            file.relativePath === second.nativeArchives[0].relativePath,
        ),
      ).toBe(true);
      expect(await sha256File(second.nativeArchives[0].archivePath)).toBe(
        second.nativeArchives[0].sha256,
      );

      const validation = await validateReleaseManifest(manifest, {
        directory: secondOutputDir,
        expectedChannel: 'stable',
        expectedFiles,
        expectedRepository: 'ihatenodejs/agent-exporter',
        expectedSourceSha: SOURCE_SHA,
        expectedTargets: [host.target],
        expectedVersion: version,
      });
      expect(validation.errors).toEqual([]);
      expect(validation.ok).toBe(true);
      expect(await readdir(workDir)).toEqual([]);
    },
    300_000,
  );

  test('rejects a tampered artifact, a version mismatch and an unknown file', async () => {
    const workspace = await createWorkspace('agent-exporter-manifest-bad-');
    const directory = join(workspace, 'artifacts');
    await seedArtifacts(directory);
    await writeSeedChecksums(directory);

    const assembly = await assembleSeedManifest(directory);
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

    const unknownFile = await assembleSeedManifest(directory, [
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
