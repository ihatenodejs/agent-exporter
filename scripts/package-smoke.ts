import {existsSync} from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';

const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

const bunDir = dirname(process.execPath);
const envPath = process.env.PATH ?? '';
const pathSeparator = isWindows ? ';' : ':';
const augmentedPath = envPath.split(pathSeparator).includes(bunDir)
  ? envPath
  : `${bunDir}${pathSeparator}${envPath}`;

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface PackEntry {
  filename: string;
  files?: {path: string}[];
}

interface InstalledPackage {
  name: string;
  version: string;
  main?: string;
  bin?: Record<string, string>;
}

interface SmokeOptions {
  expectedVersion: string | undefined;
  help: boolean;
  tarballPath: string | undefined;
}

interface IsolatedState {
  /** Environment for CLI invocations; keeps HOME, caches, and temp state disposable. */
  env: Record<string, string>;
}

/**
 * Path segments that must never ship inside the npm package: test harnesses,
 * fixtures, repository-only tooling, and planning documents.
 */
const FORBIDDEN_SEGMENTS: readonly string[] = [
  '__tests__',
  '__fixtures__',
  'release-tooling',
  'plans',
];

async function runCommand(
  cmd: string[],
  options: {cwd?: string; env?: Record<string, string | undefined>} = {},
): Promise<CommandResult> {
  const first = cmd[0];
  if (!first) {
    throw new Error('Command array must not be empty');
  }

  let executable = first;
  let args = cmd.slice(1);
  let windowsVerbatimArguments = false;

  if (
    isWindows &&
    (executable.endsWith('.cmd') ||
      executable.endsWith('.bat') ||
      executable === 'npm' ||
      executable === 'npm.cmd')
  ) {
    executable = process.env.COMSPEC ?? 'cmd.exe';
    const quoteCmdArg = (arg: string): string =>
      /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
    // Do not quote bare command names such as `npm.cmd`. cmd only resolves
    // `%~dp0` to the script's directory when the name is passed unquoted;
    // quoting it makes npm look for its own files in the current directory.
    const quotedCommand = [
      quoteCmdArg(first),
      ...cmd.slice(1).map(quoteCmdArg),
    ].join(' ');
    args = ['/d', '/s', '/c', `"${quotedCommand}"`];
    windowsVerbatimArguments = true;
  }

  const child = Bun.spawn([executable, ...args], {
    cwd: options.cwd,
    env: {
      ...process.env,
      PATH: augmentedPath,
      ...options.env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
    windowsVerbatimArguments,
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  return {exitCode, stdout, stderr};
}

function checkForbiddenEntries(files: readonly string[], source: string): void {
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (norm.startsWith('dist/') || norm === 'dist') {
      throw new Error(`Native dist artifact found in ${source}: ${norm}`);
    }
    if (norm.endsWith('.db')) {
      throw new Error(`Local database found in ${source}: ${norm}`);
    }
    if (/\.test\.[^/]+$/.test(norm)) {
      throw new Error(`Test file found in ${source}: ${norm}`);
    }
    for (const segment of norm.split('/')) {
      if (FORBIDDEN_SEGMENTS.includes(segment)) {
        throw new Error(`Repository-only path found in ${source}: ${norm}`);
      }
    }
  }
}

function requireValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error(`expected a value after ${flag}`);
  }
  return value;
}

/**
 * Parse smoke arguments. Without `--tarball` the script keeps the
 * checkout-packaging behaviour used by pull request verification; with
 * `--tarball` it installs exactly the supplied bytes and never repacks.
 */
function parseArguments(argv: readonly string[]): SmokeOptions {
  const options: SmokeOptions = {
    expectedVersion: undefined,
    help: false,
    tarballPath: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--tarball') {
      index += 1;
      options.tarballPath = requireValue(argv, index, '--tarball');
    } else if (arg === '--expected-version') {
      index += 1;
      options.expectedVersion = requireValue(argv, index, '--expected-version');
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/package-smoke.ts [options]

Packs the checkout (default) or installs a supplied tarball (--tarball) into a
throwaway consumer, then exercises the installed platform shim with isolated
HOME and temp state.

Options:
  --tarball <path>            Install exactly this tarball; never repack
  --expected-version <ver>    Fail unless the installed version matches
  --help, -h                  Print this help

Exit codes:
  0  every smoke check passed
  1  a packaging, install, or runtime check failed
`);
}

async function createIsolatedState(tempRoot: string): Promise<IsolatedState> {
  const home = join(tempRoot, 'home');
  const state = join(tempRoot, 'tmp');
  await mkdir(home, {recursive: true});
  await mkdir(state, {recursive: true});
  return {
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      TMPDIR: state,
      TEMP: state,
      TMP: state,
    },
  };
}

async function packCheckout(
  checkoutRoot: string,
  packDir: string,
): Promise<{packEntry: PackEntry; tarballPath: string}> {
  const packResult = await runCommand(
    [
      npmCmd,
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      packDir,
    ],
    {cwd: checkoutRoot},
  );
  if (packResult.exitCode !== 0) {
    throw new Error(
      `npm pack failed (${packResult.exitCode}):\n${packResult.stderr}`,
    );
  }

  const startIdx = packResult.stdout.indexOf('[');
  const endIdx = packResult.stdout.lastIndexOf(']');
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(
      `Failed to parse npm pack JSON output:\n${packResult.stdout}`,
    );
  }

  const packData = JSON.parse(
    packResult.stdout.slice(startIdx, endIdx + 1),
  ) as PackEntry[];
  const packEntry = packData.at(0);
  if (!packEntry?.filename) {
    throw new Error('npm pack returned empty package metadata array');
  }

  const tarballPath = join(packDir, packEntry.filename);
  if (!existsSync(tarballPath)) {
    throw new Error(`Packed tarball missing: ${tarballPath}`);
  }

  if (packEntry.files) {
    checkForbiddenEntries(
      packEntry.files.map((f) => f.path),
      'npm pack manifest',
    );
  }

  return {packEntry, tarballPath};
}

async function packCheckoutTarball(
  checkoutRoot: string,
  packDir: string,
): Promise<string> {
  const packed = await packCheckout(checkoutRoot, packDir);
  return packed.tarballPath;
}

async function installTarball(
  tarballPath: string,
  consumerDir: string,
): Promise<void> {
  await writeFile(
    join(consumerDir, 'package.json'),
    JSON.stringify({name: 'smoke-consumer', version: '1.0.0', private: true}),
    'utf8',
  );

  const installResult = await runCommand(
    [
      npmCmd,
      'install',
      '--prefix',
      consumerDir,
      '--no-save',
      '--ignore-scripts',
      tarballPath,
    ],
    {cwd: consumerDir},
  );
  if (installResult.exitCode !== 0) {
    throw new Error(
      `npm install failed (${installResult.exitCode}):\n${installResult.stderr}`,
    );
  }
}

async function verifyInstalledPackage(
  consumerDir: string,
): Promise<{installedPkg: InstalledPackage; pkgDir: string}> {
  const pkgDir = join(consumerDir, 'node_modules', 'agent-exporter');
  if (!existsSync(pkgDir)) {
    throw new Error(`Installed package missing: ${pkgDir}`);
  }

  const pkgLstat = await lstat(pkgDir);
  if (pkgLstat.isSymbolicLink()) {
    throw new Error(
      `Installed package must not be a symlink to checkout: ${pkgDir}`,
    );
  }

  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`Installed package.json missing: ${pkgJsonPath}`);
  }

  const pkgJsonRaw = await readFile(pkgJsonPath, 'utf8');
  const installedPkg = JSON.parse(pkgJsonRaw) as InstalledPackage;

  if (installedPkg.name !== 'agent-exporter') {
    throw new Error(`Unexpected package name: "${installedPkg.name}"`);
  }

  if (installedPkg.main !== undefined) {
    throw new Error(
      `Unexpected "main" field in package.json: "${installedPkg.main ?? ''}". CLI package should not expose library main.`,
    );
  }

  const binRelPath = installedPkg.bin?.['agent-exporter'];
  if (!binRelPath) {
    throw new Error('Missing bin["agent-exporter"] in package.json');
  }

  // Validate actual runtime entry is contained inside installed package without checkout fallback
  const binSourcePath = resolve(pkgDir, binRelPath);
  if (!existsSync(binSourcePath)) {
    throw new Error(`Runtime entry does not exist: ${binSourcePath}`);
  }

  const relToPkg = relative(pkgDir, binSourcePath);
  if (relToPkg.startsWith('..') || isAbsolute(relToPkg)) {
    throw new Error(
      `Runtime entry escapes package directory: ${binSourcePath}`,
    );
  }

  const binContent = await readFile(binSourcePath, 'utf8');
  if (!binContent.startsWith('#!/usr/bin/env bun')) {
    const firstLine = binContent.split('\n')[0] ?? '';
    throw new Error(
      `Expected "#!/usr/bin/env bun" shebang, got "${firstLine}"`,
    );
  }

  if (existsSync(join(pkgDir, 'dist'))) {
    throw new Error(
      'Native dist directory must not be packaged in npm package',
    );
  }

  const installedFiles = await readdir(pkgDir, {recursive: true});
  checkForbiddenEntries(installedFiles, 'installed package');

  return {installedPkg, pkgDir};
}

async function exerciseInstalledShim(
  consumerDir: string,
  isolated: IsolatedState,
  installedPkg: InstalledPackage,
): Promise<void> {
  const binDir = join(consumerDir, 'node_modules', '.bin');
  const binShim = join(
    binDir,
    isWindows ? 'agent-exporter.cmd' : 'agent-exporter',
  );
  if (!existsSync(binShim)) {
    throw new Error(`Installed platform bin shim not found at: ${binShim}`);
  }

  const run = async (args: readonly string[]): Promise<CommandResult> =>
    await runCommand([binShim, ...args], {
      cwd: consumerDir,
      env: isolated.env,
    });

  const versionRes = await run(['--version']);
  if (versionRes.exitCode !== 0) {
    throw new Error(
      `--version failed (${versionRes.exitCode}):\n${versionRes.stderr}`,
    );
  }
  const versionOutput = versionRes.stdout.trim();
  if (versionOutput !== installedPkg.version) {
    throw new Error(
      `Version mismatch: expected "${installedPkg.version}", got "${versionOutput}"`,
    );
  }

  const helpRes = await run(['--help']);
  if (helpRes.exitCode !== 0) {
    throw new Error(`--help failed (${helpRes.exitCode}):\n${helpRes.stderr}`);
  }
  if (!helpRes.stdout.includes('json') || !helpRes.stdout.includes('export')) {
    throw new Error(
      `--help output missing expected commands:\n${helpRes.stdout}`,
    );
  }

  const jsonRes = await run(['json', '--db', ':memory:']);
  if (jsonRes.exitCode !== 0) {
    throw new Error(
      `json --db :memory: failed (${jsonRes.exitCode}):\n${jsonRes.stderr}`,
    );
  }

  const parsedOutput = JSON.parse(jsonRes.stdout.trim()) as unknown;
  if (
    typeof parsedOutput !== 'object' ||
    parsedOutput === null ||
    Array.isArray(parsedOutput) ||
    Object.keys(parsedOutput).length !== 0
  ) {
    throw new Error(
      `json --db :memory: expected empty object {}, got: ${JSON.stringify(parsedOutput)}`,
    );
  }
}

async function resolveSuppliedTarball(tarballPath: string): Promise<string> {
  const resolved = resolve(tarballPath);
  if (!existsSync(resolved)) {
    throw new Error(`Supplied tarball does not exist: ${resolved}`);
  }
  const tarballStat = await stat(resolved);
  if (!tarballStat.isFile()) {
    throw new Error(`Supplied tarball is not a file: ${resolved}`);
  }
  return resolved;
}

async function main(): Promise<void> {
  const options = parseArguments(Bun.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  const checkoutRoot = process.cwd();
  const suppliedTarball = options.tarballPath;
  if (suppliedTarball === undefined) {
    console.log(`[smoke] Packaging checkout from: ${checkoutRoot}`);
  } else {
    console.log(
      `[smoke] Using supplied tarball (no repack): ${suppliedTarball}`,
    );
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'agent-exporter-smoke-'));
  console.log(`[smoke] Disposable workspace: ${tempRoot}`);

  try {
    const packDir = join(tempRoot, 'pack');
    const consumerDir = join(tempRoot, 'consumer');
    await mkdir(packDir, {recursive: true});
    await mkdir(consumerDir, {recursive: true});
    const isolated = await createIsolatedState(tempRoot);

    // 1. Take the tarball as given: pack the checkout only when none was supplied.
    const tarballPath =
      suppliedTarball === undefined
        ? await packCheckoutTarball(checkoutRoot, packDir)
        : await resolveSuppliedTarball(suppliedTarball);

    // 2. Install the exact tarball into an isolated consumer
    await installTarball(tarballPath, consumerDir);

    // 3. Validate installed package layout and manifest
    const {installedPkg} = await verifyInstalledPackage(consumerDir);

    if (
      options.expectedVersion !== undefined &&
      installedPkg.version !== options.expectedVersion
    ) {
      throw new Error(
        `Installed version "${installedPkg.version}" does not match expected version "${options.expectedVersion}"`,
      );
    }

    // 4. Invoke the installed platform bin shim with isolated HOME and temp state
    await exerciseInstalledShim(consumerDir, isolated, installedPkg);

    console.log('[smoke] All package smoke checks passed.');
  } finally {
    console.log(`[smoke] Cleaning up disposable workspace: ${tempRoot}`);
    await rm(tempRoot, {recursive: true, force: true});
  }
}

try {
  await main();
} catch (err: unknown) {
  console.error('[smoke] Smoke verification failed:');
  console.error(err);
  process.exit(1);
}
