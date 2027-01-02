import {existsSync, readFileSync} from 'fs';
import {join} from 'path';
import {fileURLToPath} from 'url';

import {describe, expect, it} from 'bun:test';

import {
  findForbiddenPackagePaths,
  isForbiddenPackagePath,
} from '../../scripts/package-privacy';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly files: readonly string[];
}

interface PackFile {
  readonly path: string;
}

interface PackResult {
  readonly files?: readonly PackFile[];
}

const manifest = JSON.parse(
  readFileSync(join(repositoryRoot, 'package.json'), 'utf8'),
) as PackageManifest;

const forbiddenPathPatterns: readonly RegExp[] = [
  /(?:^|\/)__tests__\//,
  /(?:^|\/)__fixtures__\//,
  /\.test\.[cm]?[jt]sx?$/,
  /^dist\//,
  /(?:^|\/)node_modules\//,
  /\.(?:tgz|log)$/,
  /(?:^|\/)\.env(?:\.|$)/,
  /(?:^|\/)\.DS_Store$/,
];

const npmCommand = (): string | null =>
  process.platform === 'win32' ? Bun.which('npm.cmd') : Bun.which('npm');

const packDryRun = async (): Promise<readonly string[]> => {
  const npm = npmCommand();
  if (npm === null) {
    throw new Error('npm is not available on PATH');
  }

  const child = Bun.spawn([npm, 'pack', '--dry-run', '--json'], {
    cwd: repositoryRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  if (exitCode !== 0) {
    throw new Error(`npm pack failed with exit code ${exitCode}: ${stderr}`);
  }

  const payload = JSON.parse(stdout) as PackResult[];
  const result = payload[0] as PackResult | undefined;
  if (!result?.files) {
    throw new Error('npm pack --dry-run returned no file list');
  }

  return result.files.map((file) => file.path);
};

describe('shared package privacy rules', () => {
  it('rejects a synthetic sqlite fixture and sidecars from package contents', () => {
    const paths = [
      'src/usage.sqlite',
      'src/usage.sqlite3',
      'src/usage.db-wal',
      'src/usage.SQLITE3-SHM',
      'src/cli.ts',
    ];
    expect(findForbiddenPackagePaths(paths)).toEqual([
      'src/usage.sqlite',
      'src/usage.sqlite3',
      'src/usage.db-wal',
      'src/usage.SQLITE3-SHM',
    ]);
    expect(isForbiddenPackagePath('src/cli.ts')).toBe(false);
  });
});

describe('package manifest privacy rules', () => {
  it('negates test and fixture directories from the published file list', () => {
    const negations = manifest.files.filter((entry) => entry.startsWith('!'));

    expect(manifest.files).toContain('src');
    expect(negations.some((entry) => entry.includes('__tests__'))).toBe(true);
    expect(negations.some((entry) => entry.includes('__fixtures__'))).toBe(
      true,
    );
    expect(negations.some((entry) => entry.startsWith('!src/**/*.test.'))).toBe(
      true,
    );
  });
});

describe.skipIf(npmCommand() === null)('packed tarball contents', () => {
  it('excludes tests, fixtures, build output, and database files', async () => {
    const tarballPath = join(
      repositoryRoot,
      `${manifest.name}-${manifest.version}.tgz`,
    );
    const tarballExistedBefore = existsSync(tarballPath);

    const paths = await packDryRun();

    expect(paths.length).toBeGreaterThan(0);
    expect(paths).toContain('src/cli.ts');
    expect(paths).toContain('package.json');
    expect(paths).toContain('README.md');

    for (const path of paths) {
      expect(isForbiddenPackagePath(path)).toBe(false);
      for (const pattern of forbiddenPathPatterns) {
        expect(path).not.toMatch(pattern);
      }
    }

    expect(paths.some((path) => path.endsWith('.sql'))).toBe(false);
    expect(existsSync(tarballPath)).toBe(tarballExistedBefore);
  });

  it('ships only runtime source, not test support files', async () => {
    const paths = await packDryRun();

    const unexpected = paths.filter(
      (path) =>
        path.includes('__tests__') ||
        path.includes('__fixtures__') ||
        path.includes('database-test-utils') ||
        path.startsWith('scripts/'),
    );

    expect(unexpected).toEqual([]);
    const unexpectedExtensions = paths.filter(
      (path) => !/\.(?:ts|tsx|json|md)$/.test(path) && path !== 'LICENSE',
    );

    expect(unexpectedExtensions).toEqual([]);
  });
});
