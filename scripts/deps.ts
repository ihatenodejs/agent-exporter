import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';

/**
 * Dependency policy entry point.
 *
 * `bun run deps:check` is read-only: it compares declared versions against the
 * npm registry and exits non-zero when actionable updates exist. `bun run
 * deps:update` is the explicit mutation path; it refreshes the lockfile and
 * re-runs the audit. Neither command touches `package.json` or `bun.lock`
 * unless you run the update command, so checks are safe in hooks and CI.
 */

export type DependencySection = 'dependencies' | 'devDependencies';

export type UpdateKind =
  'current' | 'patch' | 'minor' | 'major' | 'held' | 'unknown';

export interface Manifest {
  raw: string;
  name: string | undefined;
  version: string | undefined;
  dependencies: Readonly<Record<string, string>>;
  devDependencies: Readonly<Record<string, string>>;
}

export interface DependencyStatus {
  name: string;
  section: DependencySection;
  declared: string;
  latest: string | undefined;
  kind: UpdateKind;
  holdReason: string | undefined;
}

/**
 * Dependencies that must stay on their declared line until a human lifts the
 * hold. Mirror every entry here in `.github/dependabot.yml` under `ignore` so
 * automated pull requests do not fight the policy.
 */
export const HELD_DEPENDENCIES: Readonly<Record<string, string>> = {
  typescript:
    'TypeScript 7 is a breaking toolchain migration; upgrade deliberately',
};

const REGISTRY_BASE = 'https://registry.npmjs.org';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const record = asRecord(value);
  if (record === undefined) {
    return false;
  }
  return Object.values(record).every((entry) => typeof entry === 'string');
}

export function parseManifest(raw: string): Manifest | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const record = asRecord(payload);
  if (record === undefined) {
    return undefined;
  }
  const name = record.name;
  const version = record.version;
  return {
    raw,
    name: typeof name === 'string' ? name : undefined,
    version: typeof version === 'string' ? version : undefined,
    dependencies: isStringRecord(record.dependencies)
      ? record.dependencies
      : {},
    devDependencies: isStringRecord(record.devDependencies)
      ? record.devDependencies
      : {},
  };
}

export async function readManifest(
  rootDir: string,
): Promise<Manifest | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(rootDir, 'package.json'), 'utf8');
  } catch {
    return undefined;
  }
  return parseManifest(raw);
}

export function parseVersionTriplet(
  value: string,
): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (match === null) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function baseVersion(declared: string): string | undefined {
  const match = /(\d+\.\d+\.\d+)/.exec(
    declared.replace(/^(?:[\^~<>=\s]+)/, ''),
  );
  if (match === null) {
    return undefined;
  }
  return match[1];
}

function compareTriplets(
  left: [number, number, number],
  right: [number, number, number],
): number {
  const [leftMajor, leftMinor, leftPatch] = left;
  const [rightMajor, rightMinor, rightPatch] = right;
  if (leftMajor !== rightMajor) {
    return leftMajor < rightMajor ? -1 : 1;
  }
  if (leftMinor !== rightMinor) {
    return leftMinor < rightMinor ? -1 : 1;
  }
  if (leftPatch !== rightPatch) {
    return leftPatch < rightPatch ? -1 : 1;
  }
  return 0;
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersionTriplet(left);
  const b = parseVersionTriplet(right);
  if (a === undefined || b === undefined) {
    throw new Error(`Cannot compare versions "${left}" and "${right}"`);
  }
  return compareTriplets(a, b);
}

export function classifyUpdate(declared: string, latest: string): UpdateKind {
  const declaredVersion = baseVersion(declared);
  const latestVersion = parseVersionTriplet(latest);
  if (declaredVersion === undefined || latestVersion === undefined) {
    return 'unknown';
  }
  const declaredTriplet = parseVersionTriplet(declaredVersion);
  if (declaredTriplet === undefined) {
    return 'unknown';
  }
  const ordering = compareTriplets(declaredTriplet, latestVersion);
  if (ordering >= 0) {
    return 'current';
  }
  if (declaredTriplet[0] !== latestVersion[0]) {
    return 'major';
  }
  if (declaredTriplet[1] !== latestVersion[1]) {
    return 'minor';
  }
  return 'patch';
}

export type LatestVersionFetcher = (
  name: string,
) => Promise<string | undefined>;

export async function fetchLatestFromRegistry(
  name: string,
  registryBase: string = REGISTRY_BASE,
): Promise<string | undefined> {
  const response = await fetch(
    `${registryBase}/${encodeURIComponent(name)}/latest`,
    {headers: {accept: 'application/json'}},
  );
  if (!response.ok) {
    return undefined;
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return undefined;
  }
  const record = asRecord(payload);
  const version = record?.version;
  return typeof version === 'string' ? version : undefined;
}

export interface CheckOptions {
  manifest: Manifest;
  fetchLatest: LatestVersionFetcher;
  holds?: Readonly<Record<string, string | undefined>>;
  registryReachable?: boolean;
}

function manifestEntries(
  manifest: Manifest,
): {name: string; section: DependencySection; declared: string}[] {
  const entries: {
    name: string;
    section: DependencySection;
    declared: string;
  }[] = [];
  for (const [name, declared] of Object.entries(manifest.dependencies)) {
    entries.push({name, section: 'dependencies', declared});
  }
  for (const [name, declared] of Object.entries(manifest.devDependencies)) {
    entries.push({name, section: 'devDependencies', declared});
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

export async function checkDependencies(
  options: CheckOptions,
): Promise<DependencyStatus[]> {
  const holds = options.holds ?? {};
  const entries = manifestEntries(options.manifest);
  const latestByName = new Map<string, string | undefined>();

  await Promise.all(
    entries.map(async (entry) => {
      if (latestByName.has(entry.name)) {
        return;
      }
      if (options.registryReachable === false) {
        latestByName.set(entry.name, undefined);
        return;
      }
      try {
        latestByName.set(entry.name, await options.fetchLatest(entry.name));
      } catch {
        latestByName.set(entry.name, undefined);
      }
    }),
  );

  return entries.map((entry) => {
    const holdReason = holds[entry.name];
    const latest = latestByName.get(entry.name);
    if (holdReason !== undefined) {
      return {
        name: entry.name,
        section: entry.section,
        declared: entry.declared,
        latest,
        kind: 'held',
        holdReason,
      };
    }
    if (latest === undefined) {
      return {
        name: entry.name,
        section: entry.section,
        declared: entry.declared,
        latest,
        kind: 'unknown',
        holdReason,
      };
    }
    return {
      name: entry.name,
      section: entry.section,
      declared: entry.declared,
      latest,
      kind: classifyUpdate(entry.declared, latest),
      holdReason,
    };
  });
}

export interface StatusSummary {
  updates: DependencyStatus[];
  held: DependencyStatus[];
  current: DependencyStatus[];
  unknown: DependencyStatus[];
}

export function summarizeStatuses(
  statuses: readonly DependencyStatus[],
): StatusSummary {
  const summary: StatusSummary = {
    updates: [],
    held: [],
    current: [],
    unknown: [],
  };
  for (const status of statuses) {
    if (status.kind === 'held') {
      summary.held.push(status);
    } else if (status.kind === 'current') {
      summary.current.push(status);
    } else if (status.kind === 'unknown') {
      summary.unknown.push(status);
    } else {
      summary.updates.push(status);
    }
  }
  return summary;
}

export function hasActionableUpdates(summary: StatusSummary): boolean {
  return summary.updates.length > 0;
}

export interface UpdatePlanOptions {
  mode: 'compatible' | 'latest';
  only?: readonly string[];
  declaredNames?: readonly string[];
  holds?: Readonly<Record<string, string | undefined>>;
  audit: boolean;
}

export interface UpdatePlan {
  commands: string[][];
  skipped: {name: string; reason: string}[];
}

export function planUpdateCommands(options: UpdatePlanOptions): UpdatePlan {
  const holds = options.holds ?? {};
  const explicit = options.only ?? [];
  // Without an explicit selection every declared package is targeted, so held
  // packages are excluded from the update instead of being swept up by a bare
  // `bun update`.
  const requested =
    explicit.length > 0 ? explicit : (options.declaredNames ?? []);
  const skipped: {name: string; reason: string}[] = [];
  const targets: string[] = [];

  for (const name of requested) {
    const holdReason = holds[name];
    if (holdReason !== undefined) {
      skipped.push({name, reason: holdReason});
      continue;
    }
    targets.push(name);
  }

  // Never fall back to a bare `bun update`: an empty target set means there is
  // nothing eligible to change.
  if (targets.length === 0) {
    return {commands: [], skipped};
  }

  const updateCommand = ['bun', 'update'];
  if (options.mode === 'latest') {
    updateCommand.push('--latest');
  }
  updateCommand.push(...targets);

  const commands: string[][] = [updateCommand];
  if (options.audit) {
    commands.push(['bun', 'run', 'audit']);
  }
  return {commands, skipped};
}

export interface UpdateCliOptions {
  command: 'check' | 'update';
  rootDir: string;
  json: boolean;
  offline: boolean;
  latest: boolean;
  dryRun: boolean;
  audit: boolean;
  only: string[];
  help: boolean;
}

function requireValue(argv: readonly string[], index: number): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error('expected a value after option');
  }
  return value;
}

export function parseDepsArguments(
  argv: readonly string[],
  defaultRoot: string,
): UpdateCliOptions {
  const options: UpdateCliOptions = {
    command: 'check',
    rootDir: defaultRoot,
    json: false,
    offline: false,
    latest: false,
    dryRun: false,
    audit: true,
    only: [],
    help: false,
  };

  let index = 0;
  const first = argv.at(0);
  if (first !== undefined && !first.startsWith('-')) {
    if (first !== 'check' && first !== 'update') {
      throw new Error(`unknown command "${first}" (expected check or update)`);
    }
    options.command = first;
    index = 1;
  }

  for (; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--offline') {
      options.offline = true;
    } else if (arg === '--latest') {
      options.latest = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--no-audit') {
      options.audit = false;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--root') {
      index += 1;
      options.rootDir = resolve(requireValue(argv, index));
    } else if (arg.startsWith('--root=')) {
      options.rootDir = resolve(arg.slice('--root='.length));
    } else if (arg === '--only') {
      index += 1;
      options.only.push(...requireValue(argv, index).split(','));
    } else if (arg.startsWith('--only=')) {
      options.only.push(...arg.slice('--only='.length).split(','));
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  options.only = options.only
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return options;
}

function formatStatus(status: DependencyStatus): string {
  const latest = status.latest ?? 'unavailable';
  const suffix =
    status.kind === 'held'
      ? ` held: ${status.holdReason ?? 'no reason recorded'}`
      : '';
  return `${status.kind.padEnd(7)} ${status.name} ${status.declared} -> ${latest}${suffix}`;
}

function printReport(
  statuses: readonly DependencyStatus[],
  asJson: boolean,
): void {
  const summary = summarizeStatuses(statuses);
  if (asJson) {
    console.log(JSON.stringify({summary, statuses}, null, 2));
    return;
  }
  for (const status of statuses) {
    console.log(formatStatus(status));
  }
  console.log('');
  console.log(
    `dependencies: ${summary.current.length} current, ${summary.updates.length} outdated, ${summary.held.length} held, ${summary.unknown.length} unknown`,
  );
}

async function runCommand(
  command: readonly string[],
  cwd: string,
): Promise<number> {
  console.log(`[deps] $ ${command.join(' ')}`);
  const child = Bun.spawn([...command], {
    cwd,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return await child.exited;
}

async function runCheck(options: UpdateCliOptions): Promise<number> {
  const manifest = await readManifest(options.rootDir);
  if (manifest === undefined) {
    console.error(`deps: cannot read package.json in ${options.rootDir}`);
    return 1;
  }
  const statuses = await checkDependencies({
    manifest,
    holds: HELD_DEPENDENCIES,
    registryReachable: !options.offline,
    fetchLatest: async (name) => await fetchLatestFromRegistry(name),
  });
  const summary = summarizeStatuses(statuses);
  printReport(statuses, options.json);
  return hasActionableUpdates(summary) ? 2 : 0;
}

async function runUpdate(options: UpdateCliOptions): Promise<number> {
  const manifest = await readManifest(options.rootDir);
  if (manifest === undefined) {
    console.error(`deps: cannot read package.json in ${options.rootDir}`);
    return 1;
  }

  const available = new Set([
    ...Object.keys(manifest.dependencies),
    ...Object.keys(manifest.devDependencies),
  ]);
  const unknown = options.only.filter((name) => !available.has(name));
  if (unknown.length > 0) {
    console.error(`deps: not declared in package.json: ${unknown.join(', ')}`);
    return 1;
  }

  const plan = planUpdateCommands({
    mode: options.latest ? 'latest' : 'compatible',
    only: options.only,
    declaredNames: [...available],
    holds: HELD_DEPENDENCIES,
    audit: options.audit,
  });
  for (const entry of plan.skipped) {
    console.log(`[deps] holding ${entry.name}: ${entry.reason}`);
  }

  if (plan.commands.length === 0) {
    console.log('[deps] no eligible packages to update');
    return 0;
  }

  if (options.dryRun) {
    for (const command of plan.commands) {
      console.log(`[deps] would run: ${command.join(' ')}`);
    }
    return 0;
  }

  for (const command of plan.commands) {
    const exitCode = await runCommand(command, options.rootDir);
    if (exitCode !== 0) {
      console.error(`deps: command failed (${exitCode}): ${command.join(' ')}`);
      return 1;
    }
  }
  return 0;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/deps.ts [command] [options]

Commands:
  check    Read-only freshness report against the npm registry (default)
  update   Explicit update: refresh dependencies, lockfile, and audit

Options:
  --json        Machine readable output (check)
  --offline     Skip registry access and report versions as unknown (check)
  --latest      Allow breaking updates (update)
  --only <list> Comma separated package names
  --dry-run     Print the commands without running them (update)
  --no-audit    Skip the post-update audit (update)
  --root <dir>  Repository root (default: this checkout)
  --help, -h    Print this help

Exit codes:
  0  no actionable updates, or update completed
  1  error
  2  actionable updates available (check)

Intentional holds live in HELD_DEPENDENCIES inside this script and must be
mirrored in .github/dependabot.yml.`);
}

async function main(): Promise<number> {
  let options: UpdateCliOptions;
  try {
    options = parseDepsArguments(
      Bun.argv.slice(2),
      resolve(import.meta.dir, '..'),
    );
  } catch (error: unknown) {
    console.error(
      `deps: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  if (options.help) {
    printUsage();
    return 0;
  }
  if (options.command === 'check') {
    return await runCheck(options);
  }
  return await runUpdate(options);
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
