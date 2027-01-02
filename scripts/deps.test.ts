import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterAll, describe, expect, test} from 'bun:test';

import {
  HELD_DEPENDENCIES,
  baseVersion,
  checkDependencies,
  classifyUpdate,
  compareVersions,
  hasActionableUpdates,
  parseDepsArguments,
  parseManifest,
  planUpdateCommands,
  readManifest,
  summarizeStatuses,
} from './deps';

const repositoryRoot = resolve(import.meta.dir, '..');
const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterAll(async () => {
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

const fixtureManifest = `${JSON.stringify(
  {
    name: 'fixture',
    version: '1.0.0',
    dependencies: {
      alpha: '^1.2.3',
      beta: '~2.0.0',
      gamma: '3.0.0',
    },
    devDependencies: {
      delta: '^0.5.0',
    },
  },
  null,
  2,
)}\n`;

async function createDependencyFixture(): Promise<string> {
  const directory = await createTemporaryDirectory('agent-exporter-deps-');
  await writeFile(join(directory, 'package.json'), fixtureManifest, 'utf8');
  return directory;
}

function stubFetcher(
  versions: Readonly<Record<string, string | undefined>>,
): (name: string) => Promise<string | undefined> {
  return (name) => Promise.resolve(versions[name]);
}

describe('manifest parsing', () => {
  test('reads both dependency sections', () => {
    const manifest = parseManifest(fixtureManifest);
    expect(manifest?.name).toBe('fixture');
    expect(manifest?.dependencies.alpha).toBe('^1.2.3');
    expect(manifest?.devDependencies.delta).toBe('^0.5.0');
  });

  test('tolerates missing sections and rejects invalid JSON', () => {
    const minimal = parseManifest('{"name":"minimal"}');
    expect(minimal?.dependencies).toEqual({});
    expect(minimal?.devDependencies).toEqual({});
    expect(parseManifest('{invalid}')).toBeUndefined();
    expect(parseManifest('[]')).toBeUndefined();
  });

  test('reads a manifest from disk', async () => {
    const directory = await createDependencyFixture();
    const manifest = await readManifest(directory);
    expect(manifest?.name).toBe('fixture');
    expect(await readManifest(join(directory, 'missing'))).toBeUndefined();
  });
});

describe('version comparison', () => {
  test('extracts the declared base version', () => {
    expect(baseVersion('^1.2.3')).toBe('1.2.3');
    expect(baseVersion('~2.0.0')).toBe('2.0.0');
    expect(baseVersion('3.4.5')).toBe('3.4.5');
    expect(baseVersion('>=4.0.0')).toBe('4.0.0');
    expect(baseVersion('latest')).toBeUndefined();
  });

  test('orders versions', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.2.3', '1.10.0')).toBe(-1);
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
    expect(() => compareVersions('nope', '1.0.0')).toThrow();
  });

  test('classifies update kinds', () => {
    expect(classifyUpdate('^1.2.3', '1.2.3')).toBe('current');
    expect(classifyUpdate('^1.2.3', '1.2.4')).toBe('patch');
    expect(classifyUpdate('^1.2.3', '1.3.0')).toBe('minor');
    expect(classifyUpdate('^1.2.3', '2.0.0')).toBe('major');
    expect(classifyUpdate('^1.2.3', '1.2.2')).toBe('current');
    expect(classifyUpdate('workspace:*', '1.0.0')).toBe('unknown');
  });
});

describe('checkDependencies', () => {
  test('classifies each dependency against the registry', async () => {
    const manifest = parseManifest(fixtureManifest);
    if (manifest === undefined) {
      throw new Error('fixture manifest must parse');
    }
    const statuses = await checkDependencies({
      manifest,
      fetchLatest: stubFetcher({
        alpha: '1.3.0',
        beta: '2.0.1',
        gamma: '3.0.0',
        delta: '1.0.0',
      }),
    });
    const byName = new Map(statuses.map((status) => [status.name, status]));
    expect(byName.get('alpha')?.kind).toBe('minor');
    expect(byName.get('beta')?.kind).toBe('patch');
    expect(byName.get('gamma')?.kind).toBe('current');
    expect(byName.get('delta')?.kind).toBe('major');
    expect(byName.get('delta')?.section).toBe('devDependencies');
    expect(statuses.map((status) => status.name)).toEqual([
      'alpha',
      'beta',
      'delta',
      'gamma',
    ]);
  });

  test('marks held dependencies and keeps their reason', async () => {
    const manifest = parseManifest(fixtureManifest);
    if (manifest === undefined) {
      throw new Error('fixture manifest must parse');
    }
    const statuses = await checkDependencies({
      manifest,
      fetchLatest: stubFetcher({alpha: '2.0.0'}),
      holds: {alpha: 'waiting for the upstream API'},
    });
    const alpha = statuses.find((status) => status.name === 'alpha');
    expect(alpha?.kind).toBe('held');
    expect(alpha?.holdReason).toBe('waiting for the upstream API');
    expect(alpha?.latest).toBe('2.0.0');
  });

  test('reports unavailable versions as unknown', async () => {
    const manifest = parseManifest(fixtureManifest);
    if (manifest === undefined) {
      throw new Error('fixture manifest must parse');
    }
    const statuses = await checkDependencies({
      manifest,
      fetchLatest: stubFetcher({}),
      registryReachable: false,
    });
    expect(statuses.every((status) => status.kind === 'unknown')).toBe(true);
  });

  test('survives a failing fetcher', async () => {
    const manifest = parseManifest(fixtureManifest);
    if (manifest === undefined) {
      throw new Error('fixture manifest must parse');
    }
    const statuses = await checkDependencies({
      manifest,
      fetchLatest: () => Promise.reject(new Error('registry down')),
    });
    expect(statuses.every((status) => status.kind === 'unknown')).toBe(true);
  });

  test('does not modify the manifest on disk', async () => {
    const directory = await createDependencyFixture();
    const manifest = await readManifest(directory);
    if (manifest === undefined) {
      throw new Error('fixture manifest must parse');
    }
    await checkDependencies({
      manifest,
      fetchLatest: stubFetcher({alpha: '9.9.9'}),
    });
    expect(await readFile(join(directory, 'package.json'), 'utf8')).toBe(
      fixtureManifest,
    );
  });
});

describe('status summaries', () => {
  test('splits statuses and flags actionable updates', async () => {
    const manifest = parseManifest(fixtureManifest);
    if (manifest === undefined) {
      throw new Error('fixture manifest must parse');
    }
    const statuses = await checkDependencies({
      manifest,
      fetchLatest: stubFetcher({
        alpha: '1.9.0',
        beta: '2.0.0',
        delta: '0.5.0',
        gamma: '3.0.0',
      }),
      holds: {gamma: 'pinned for compatibility'},
    });
    const summary = summarizeStatuses(statuses);
    expect(summary.updates.map((status) => status.name)).toEqual(['alpha']);
    expect(summary.held.map((status) => status.name)).toEqual(['gamma']);
    expect(summary.current.map((status) => status.name)).toEqual([
      'beta',
      'delta',
    ]);
    expect(summary.unknown).toEqual([]);
    expect(hasActionableUpdates(summary)).toBe(true);
  });

  test('has no actionable updates when everything is current', () => {
    const summary = summarizeStatuses([
      {
        name: 'alpha',
        section: 'dependencies',
        declared: '^1.2.3',
        latest: '1.2.3',
        kind: 'current',
        holdReason: undefined,
      },
    ]);
    expect(hasActionableUpdates(summary)).toBe(false);
  });
});

describe('update planning', () => {
  test('plans compatible updates and the audit', () => {
    const plan = planUpdateCommands({
      mode: 'compatible',
      declaredNames: ['alpha'],
      audit: true,
    });
    expect(plan.commands).toEqual([
      ['bun', 'update', 'alpha'],
      ['bun', 'run', 'audit'],
    ]);
    expect(plan.skipped).toEqual([]);
  });

  test('returns no commands when only held packages are selected', () => {
    const plan = planUpdateCommands({
      mode: 'latest',
      only: ['gamma'],
      holds: {gamma: 'waiting on upstream'},
      audit: true,
    });
    expect(plan.commands).toEqual([]);
    expect(plan.skipped).toEqual([
      {name: 'gamma', reason: 'waiting on upstream'},
    ]);
  });

  test('returns no commands when every declared package is held', () => {
    const plan = planUpdateCommands({
      mode: 'compatible',
      declaredNames: ['alpha', 'gamma'],
      holds: {
        alpha: 'waiting on upstream',
        gamma: 'waiting on upstream',
      },
      audit: true,
    });
    expect(plan.commands).toEqual([]);
    expect(plan.skipped.map((entry) => entry.name)).toEqual(['alpha', 'gamma']);
  });

  test('plans latest updates for selected packages', () => {
    const plan = planUpdateCommands({
      mode: 'latest',
      only: ['alpha', 'beta'],
      audit: false,
    });
    expect(plan.commands).toEqual([
      ['bun', 'update', '--latest', 'alpha', 'beta'],
    ]);
  });

  test('expands the full dependency set while excluding holds', () => {
    const plan = planUpdateCommands({
      mode: 'latest',
      declaredNames: ['alpha', 'beta', 'gamma'],
      holds: {gamma: 'waiting on upstream'},
      audit: false,
    });
    expect(plan.commands).toEqual([
      ['bun', 'update', '--latest', 'alpha', 'beta'],
    ]);
    expect(plan.skipped.map((entry) => entry.name)).toEqual(['gamma']);
  });

  test('skips held packages and records the reason', () => {
    const plan = planUpdateCommands({
      mode: 'latest',
      only: ['alpha', 'gamma'],
      holds: {gamma: 'waiting on upstream'},
      audit: true,
    });
    expect(plan.commands).toEqual([
      ['bun', 'update', '--latest', 'alpha'],
      ['bun', 'run', 'audit'],
    ]);
    expect(plan.skipped).toEqual([
      {name: 'gamma', reason: 'waiting on upstream'},
    ]);
  });

  test('documents a reason for every hold', () => {
    for (const [name, reason] of Object.entries(HELD_DEPENDENCIES)) {
      expect(name.length).toBeGreaterThan(0);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
    expect(Object.keys(HELD_DEPENDENCIES)).toContain('typescript');
  });

  test('mirrors every hold as a dependabot ignore entry', async () => {
    const raw = await readFile(
      join(repositoryRoot, '.github', 'dependabot.yml'),
      'utf8',
    );
    const parsed = Bun.YAML.parse(raw);
    expect(parsed).toBeDefined();
    const ignored = new Set<string>();
    const updates = (parsed as {updates?: unknown}).updates;
    if (Array.isArray(updates)) {
      for (const update of updates) {
        const ignore = (update as {ignore?: unknown}).ignore;
        if (!Array.isArray(ignore)) {
          continue;
        }
        for (const entry of ignore) {
          const name = (entry as {'dependency-name'?: unknown})[
            'dependency-name'
          ];
          if (typeof name === 'string') {
            ignored.add(name);
          }
        }
      }
    }
    for (const name of Object.keys(HELD_DEPENDENCIES)) {
      expect(ignored.has(name)).toBe(true);
    }
  });

  test('uses the bun ecosystem with major updates left ungrouped', async () => {
    const raw = await readFile(
      join(repositoryRoot, '.github', 'dependabot.yml'),
      'utf8',
    );
    const parsed = Bun.YAML.parse(raw) as {
      updates?: {
        'package-ecosystem'?: string;
        groups?: Record<
          string,
          {'applies-to'?: string; 'update-types'?: unknown}
        >;
      }[];
    };
    const updates = parsed.updates ?? [];
    const ecosystems = updates.map((update) => update['package-ecosystem']);
    expect(ecosystems).not.toContain('npm');
    const bun = updates.find((update) => update['package-ecosystem'] === 'bun');
    const actions = updates.find(
      (update) => update['package-ecosystem'] === 'github-actions',
    );
    expect(bun).toBeDefined();
    expect(actions).toBeDefined();
    const bunGroups = Object.values(bun?.groups ?? {});
    expect(bunGroups.length).toBeGreaterThan(0);
    for (const group of bunGroups) {
      expect(group['applies-to']).toBe('version-updates');
      expect(group['update-types']).toEqual(['minor', 'patch']);
    }
    const actionGroups = Object.values(actions?.groups ?? {});
    expect(actionGroups.length).toBeGreaterThan(0);
    for (const group of actionGroups) {
      expect(group['applies-to']).toBe('version-updates');
      expect(group['update-types']).toEqual(['minor', 'patch']);
    }
  });
});

describe('cli arguments', () => {
  test('defaults to check against the repository root', () => {
    const options = parseDepsArguments([], repositoryRoot);
    expect(options.command).toBe('check');
    expect(options.rootDir).toBe(repositoryRoot);
    expect(options.audit).toBe(true);
  });

  test('parses the update command and flags', () => {
    const options = parseDepsArguments(
      ['update', '--latest', '--dry-run', '--no-audit', '--only', 'alpha,beta'],
      repositoryRoot,
    );
    expect(options.command).toBe('update');
    expect(options.latest).toBe(true);
    expect(options.dryRun).toBe(true);
    expect(options.audit).toBe(false);
    expect(options.only).toEqual(['alpha', 'beta']);
  });

  test('parses check flags and rooted paths', () => {
    const options = parseDepsArguments(
      ['check', '--json', '--offline', '--root=/tmp/example'],
      repositoryRoot,
    );
    expect(options.json).toBe(true);
    expect(options.offline).toBe(true);
    expect(options.rootDir).toBe('/tmp/example');
  });

  test('rejects unknown commands and options', () => {
    expect(() => parseDepsArguments(['install'], repositoryRoot)).toThrow();
    expect(() =>
      parseDepsArguments(['check', '--nope'], repositoryRoot),
    ).toThrow();
  });
});

describe('cli behaviour', () => {
  function runDeps(
    args: readonly string[],
    cwd: string,
  ): {code: number; stdout: string; stderr: string} {
    const result = Bun.spawnSync(
      ['bun', join(repositoryRoot, 'scripts', 'deps.ts'), ...args],
      {cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'},
    );
    return {
      code: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  }

  test('check reports offline versions and leaves the fixture untouched', async () => {
    const directory = await createDependencyFixture();
    const result = runDeps(
      ['check', '--offline', '--root', directory],
      directory,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('unknown');
    expect(await readFile(join(directory, 'package.json'), 'utf8')).toBe(
      fixtureManifest,
    );
    expect(await readManifest(directory)).toBeDefined();
    expect(result.stderr).toBe('');
  });

  test('update --dry-run only prints commands', async () => {
    const directory = await createDependencyFixture();
    const result = runDeps(
      ['update', '--dry-run', '--root', directory, '--only', 'alpha'],
      directory,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('would run: bun update alpha');
    expect(result.stdout).toContain('would run: bun run audit');
    expect(await readFile(join(directory, 'package.json'), 'utf8')).toBe(
      fixtureManifest,
    );
  });

  test('update reports no eligible packages when every target is held', async () => {
    const heldManifest = `${JSON.stringify(
      {
        name: 'held-fixture',
        version: '1.0.0',
        dependencies: {typescript: '^5.0.0'},
      },
      null,
      2,
    )}\n`;
    for (const extraArgs of [['--dry-run'], []]) {
      const directory = await createTemporaryDirectory('agent-exporter-deps-');
      await writeFile(join(directory, 'package.json'), heldManifest, 'utf8');
      const result = runDeps(
        ['update', '--root', directory, '--only', 'typescript', ...extraArgs],
        directory,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('[deps] holding typescript:');
      expect(result.stdout).toContain('[deps] no eligible packages to update');
      expect(result.stdout).not.toContain('would run:');
      expect(await readFile(join(directory, 'package.json'), 'utf8')).toBe(
        heldManifest,
      );
    }
  });

  test('update rejects packages that are not declared', async () => {
    const directory = await createDependencyFixture();
    const result = runDeps(
      [
        'update',
        '--dry-run',
        '--root',
        directory,
        '--only',
        'not-a-dependency',
      ],
      directory,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not declared');
  });

  test('check fails when the manifest is missing', async () => {
    const directory = await createTemporaryDirectory('agent-exporter-deps-');
    const result = runDeps(
      ['check', '--offline', '--root', directory],
      directory,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('cannot read package.json');
  });
});
