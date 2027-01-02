import {createHash} from 'node:crypto';
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, test} from 'bun:test';

import {type CommandRunner} from './promote-release';
import {RELEASE_MANIFEST_TARGETS, sha256Hex} from './release-manifest';
import {
  CHECKSUMS_FILE_NAME,
  COMPAT_ALIAS_FILE_NAME,
  NATIVE_TARGETS,
  NPM_PACKAGE_NAME,
  RELEASE_MANIFEST_FILE_NAME,
  RELEASE_NOTES_FILE_NAME,
  assembleReleaseManifest,
  describeArtifact,
  writeChecksumsFile,
} from './release-package';
import {
  channelForRef,
  compareSemver,
  expectedReleaseArtifactNames,
  formatPublishSummary,
  parseMode,
  parsePublishArguments,
  publishOrRecoverRelease,
  verifyReleaseArtifacts,
  type PublishOutcome,
  type PublishRequest,
} from './release-publish';

/**
 * Publication is exercised end to end against a disposable local repository
 * whose `origin` is a bare directory on disk. `gh` and `npm` are stubs that read
 * and write a JSON state file, so no test reaches the network, a registry, or
 * GitHub, and every failure is injected at the command boundary.
 */

const GH_STUB = String.raw`#!/usr/bin/env bun
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';

const statePath = (process.env.FAKE_STATE_DIR || '.') + '/gh.json';
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : {releases: {}, pullRequests: [], calls: [], nextPr: 1, nextAssetId: 1};
const args = process.argv.slice(2);
state.calls.push(['gh'].concat(args));

function save() {
  writeFileSync(statePath, JSON.stringify(state));
}

function fail(message) {
  process.stderr.write(message + '\n');
  save();
  process.exit(1);
}

function ok(text) {
  if (text !== undefined) {
    process.stdout.write(text);
  }
  save();
  process.exit(0);
}

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (args[0] === 'release' && args[1] === 'view') {
  const release = state.releases[args[2]];
  if (release === undefined) {
    fail('release not found');
  }
  ok(
    JSON.stringify({
      assets: release.assets.map(function (asset) {
        return {
          digest: asset.digest,
          id: asset.id,
          name: asset.name,
          size: asset.size,
          state: asset.state,
        };
      }),
      isDraft: release.isDraft,
      isPrerelease: release.isPrerelease,
      targetCommitish: release.targetCommitish,
    }),
  );
}

if (args[0] === 'release' && args[1] === 'create') {
  const tag = args[2];
  if (state.releases[tag] !== undefined) {
    fail('release already exists');
  }
  state.releases[tag] = {
    assets: [],
    isDraft: args.indexOf('--draft') !== -1,
    isPrerelease: args.indexOf('--prerelease') !== -1,
    targetCommitish: flag('--target') || '',
  };
  ok('https://example.test/releases/' + tag);
}

if (args[0] === 'release' && args[1] === 'upload') {
  const release = state.releases[args[2]];
  if (release === undefined) {
    fail('release not found');
  }
  for (const path of args.slice(3)) {
    const bytes = readFileSync(path);
    const name = basename(path);
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const existing = release.assets.find(function (asset) {
      return asset.name === name;
    });
    if (existing !== undefined && existing.digest !== digest) {
      fail('asset ' + name + ' already exists with different bytes');
    }
    if (existing === undefined) {
      const id = state.nextAssetId || 1;
      state.nextAssetId = id + 1;
      release.assets.push({
        content: bytes.toString('base64'),
        digest: digest,
        id: id,
        name: name,
        size: bytes.byteLength,
        state: 'uploaded',
      });
    }
  }
  ok('');
}

if (args[0] === 'release' && args[1] === 'download') {
  const tag = args[2];
  const release = state.releases[tag];
  if (release === undefined) {
    fail('release not found');
  }
  const pattern = flag('--pattern');
  const dir = flag('--dir');
  const asset = release.assets.find(function (entry) {
    return entry.name === pattern;
  });
  if (asset === undefined) {
    fail('asset ' + pattern + ' not found');
  }
  if (typeof asset.content !== 'string') {
    fail('asset ' + asset.name + ' has no downloadable content');
  }
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, asset.name), Buffer.from(asset.content, 'base64'));
  ok('');
}

if (args[0] === 'api') {
  const methodIndex = args.indexOf('--method');
  const method = methodIndex === -1 ? 'GET' : args[methodIndex + 1] || 'GET';
  const path = args.find(function (arg) {
    return arg.indexOf('repos/') === 0;
  });
  if (path === undefined) {
    fail('unsupported gh api invocation: ' + args.join(' '));
  }
  const match = /^repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/.exec(path);
  if (match === null) {
    fail('unsupported gh api path: ' + path);
  }
  const id = Number(match[1]);
  let owner;
  let found;
  for (const tag of Object.keys(state.releases)) {
    const release = state.releases[tag];
    if (release === undefined || found !== undefined) {
      continue;
    }
    const asset = release.assets.find(function (entry) {
      return entry.id === id;
    });
    if (asset !== undefined) {
      owner = release;
      found = asset;
    }
  }
  if (found === undefined || owner === undefined) {
    fail('asset ' + id + ' not found');
  }
  if (method === 'DELETE') {
    owner.assets = owner.assets.filter(function (entry) {
      return entry.id !== id;
    });
    ok('');
  }
  ok(
    JSON.stringify({
      digest: found.digest === undefined ? null : found.digest,
      id: found.id,
      name: found.name,
      size: found.size,
      state: found.state === undefined ? 'uploaded' : found.state,
    }),
  );
}

if (args[0] === 'release' && args[1] === 'edit') {
  const release = state.releases[args[2]];
  if (release === undefined) {
    fail('release not found');
  }
  if (args.indexOf('--draft=false') !== -1) {
    release.isDraft = false;
  }
  ok('');
}

if (args[0] === 'pr' && args[1] === 'list') {
  const head = flag('--head');
  const base = flag('--base');
  const found = state.pullRequests.filter(function (pull) {
    return pull.head === head && pull.base === base;
  });
  ok(JSON.stringify(found.map(function (pull) { return {number: pull.number}; })));
}

if (args[0] === 'pr' && args[1] === 'create') {
  const head = flag('--head');
  const base = flag('--base');
  const duplicate = state.pullRequests.find(function (pull) {
    return pull.head === head && pull.base === base;
  });
  if (duplicate !== undefined) {
    fail('a pull request already exists for ' + head);
  }
  const number = state.nextPr;
  state.nextPr = number + 1;
  state.pullRequests.push({base: base, head: head, number: number});
  ok('https://example.test/pull/' + number);
}

fail('unsupported gh invocation: ' + args.join(' '));
`;

const NPM_STUB = String.raw`#!/usr/bin/env bun
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {basename} from 'node:path';

const statePath = (process.env.FAKE_STATE_DIR || '.') + '/npm.json';
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : {published: {}, distTags: {}, calls: []};
const args = process.argv.slice(2);
state.calls.push(['npm'].concat(args));

function save() {
  writeFileSync(statePath, JSON.stringify(state));
}

function fail(message) {
  process.stderr.write(message + '\n');
  save();
  process.exit(1);
}

function ok(text) {
  if (text !== undefined) {
    process.stdout.write(text);
  }
  save();
  process.exit(0);
}

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (args[0] === 'dist-tag' && args[1] === 'ls') {
  const lines = Object.keys(state.distTags).map(function (tag) {
    return tag + ': ' + state.distTags[tag];
  });
  ok(lines.length === 0 ? '' : lines.join('\n'));
}

if (args[0] === 'view') {
  const spec = args[1] || '';
  if (spec === 'agent-exporter') {
    ok(JSON.stringify(state.distTags));
  }
  const version = spec.slice(spec.indexOf('@') + 1);
  const entry = state.published[version];
  if (entry === undefined) {
    fail("npm error code E404\nnpm error 404  '" + spec + "' is not in this registry.");
  }
  if (args[2] === 'dist.integrity') {
    ok(JSON.stringify(entry.integrity));
  }
  fail('unsupported npm view: ' + args.join(' '));
}

if (args[0] === 'publish') {
  const tarball = args[1] || '';
  const bytes = readFileSync(tarball);
  const name = basename(tarball);
  const version = name.slice('agent-exporter-'.length, name.length - '.tgz'.length);
  if (state.published[version] !== undefined) {
    fail('npm error code E403\nnpm error You cannot publish over the previously published version');
  }
  const tag = flag('--tag') || 'latest';
  state.published[version] = {
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  };
  state.distTags[tag] = version;
  ok('');
}

fail('unsupported npm invocation: ' + args.join(' '));
`;

const REPOSITORY = 'ihatenodejs/agent-exporter';
const RELEASE_RUN_ID = '424242';
const RELEASE_NOTES = [
  '## [1.2.3](https://example.test/compare) (2026-02-01)',
  '',
  '### Features',
  '',
  '* add a fixture feature',
].join('\n');

const temporaryDirectories: string[] = [];

async function expectRejection(
  call: () => Promise<unknown>,
  expected: string,
): Promise<void> {
  let message = 'the call did not reject';
  try {
    await call();
  } catch (error: unknown) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain(expected);
}

interface FakeAsset {
  readonly content?: string;
  readonly digest?: string;
  readonly id?: number;
  readonly name: string;
  readonly size: number;
  readonly state?: string;
}

interface FakeRelease {
  readonly assets: readonly FakeAsset[];
  readonly isDraft: boolean;
  readonly isPrerelease: boolean;
  readonly targetCommitish: string;
}

interface FakeGhState {
  readonly calls: readonly (readonly string[])[];
  readonly pullRequests: readonly {
    base: string;
    head: string;
    number: number;
  }[];
  readonly releases: Record<string, FakeRelease | undefined>;
}

interface FakeNpmState {
  readonly calls: readonly (readonly string[])[];
  readonly distTags: Record<string, string>;
  readonly published: Record<string, {integrity: string} | undefined>;
}

interface ScenarioOptions {
  readonly channel: 'stable' | 'dev';
  readonly manifestMutation?: (manifest: Record<string, unknown>) => void;
  readonly version?: string;
}

interface Scenario {
  readonly artifacts: string;
  readonly branch: string;
  readonly channel: 'stable' | 'dev';
  readonly directory: string;
  readonly failure: {
    clear(): void;
    failNext(predicate: (command: readonly string[]) => boolean): void;
  };
  readonly manifestHash: string;
  readonly request: PublishRequest;
  readonly run: CommandRunner;
  readonly sourceSha: string;
  readonly stateDirectory: string;
  readonly version: string;
  readonly work: string;
  branchTip(): string;
  git(args: readonly string[]): string;
  gh(): Promise<FakeGhState>;
  npm(): Promise<FakeNpmState>;
  retry(overrides?: Partial<PublishRequest>): PublishRequest;
}

function baseEnvironment(directory: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return {
    ...environment,
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_CONFIG_GLOBAL: join(directory, 'gitconfig'),
    GIT_CONFIG_SYSTEM: join(directory, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
}

function spawn(
  command: readonly string[],
  cwd: string,
  environment: Record<string, string>,
): {code: number; stderr: string; stdout: string} {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: environment,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode ?? 1,
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
  };
}

async function createScenario(options: ScenarioOptions): Promise<Scenario> {
  const version =
    options.version ?? (options.channel === 'dev' ? '1.2.3-dev.1' : '1.2.3');
  const channel = options.channel;
  const branch = channel === 'stable' ? 'release/main' : 'release/dev';
  const directory = await mkdtemp(join(tmpdir(), 'agent-exporter-publish-'));
  temporaryDirectories.push(directory);

  const environment = baseEnvironment(directory);
  const origin = join(directory, 'origin.git');
  const work = join(directory, 'work');
  const artifacts = join(directory, 'artifacts');
  const stateDirectory = join(directory, 'state');
  const binDirectory = join(directory, 'bin');

  const git = (args: readonly string[], cwd: string = work): string => {
    const result = spawn(['git', ...args], cwd, environment);
    if (result.code !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return result.stdout;
  };

  spawn(['git', 'init', '--bare', '--quiet', origin], directory, environment);
  spawn(['git', 'init', '--quiet', '-b', 'dev', work], directory, environment);
  await writeFile(
    join(work, 'package.json'),
    `${JSON.stringify({name: NPM_PACKAGE_NAME, type: 'module', version: '1.0.4'}, undefined, 2)}\n`,
    'utf8',
  );
  await writeFile(join(work, 'README.md'), '# fixture\n', 'utf8');
  git(['add', '--all']);
  git(['commit', '--quiet', '--message', 'feat: initial fixture']);
  git(['remote', 'add', 'origin', origin]);
  git(['push', '--quiet', 'origin', 'dev']);
  git(['checkout', '--quiet', '-b', branch]);
  await writeFile(join(work, 'release-marker.txt'), `${branch}\n`, 'utf8');
  git(['add', '--all']);
  git(['commit', '--quiet', '--message', 'feat: prepare the release']);
  git(['push', '--quiet', 'origin', branch]);
  const sourceSha = git(['rev-parse', 'HEAD']).trim();

  await mkdir(artifacts, {recursive: true});
  const tarballName = `${NPM_PACKAGE_NAME}-${version}.tgz`;
  await writeFile(
    join(artifacts, tarballName),
    `synthetic tarball for ${version}\n`,
    'utf8',
  );
  for (const target of NATIVE_TARGETS) {
    await writeFile(
      join(artifacts, target.archiveName),
      `synthetic archive for ${target.target}\n`,
      'utf8',
    );
  }
  await writeFile(
    join(artifacts, COMPAT_ALIAS_FILE_NAME),
    'synthetic linux binary\n',
    'utf8',
  );
  await writeFile(
    join(artifacts, RELEASE_NOTES_FILE_NAME),
    `${RELEASE_NOTES}\n`,
    'utf8',
  );

  const changelogPath = join(directory, 'changelog.md');
  await writeFile(changelogPath, `${RELEASE_NOTES}\n`, 'utf8');

  const inputs = [
    {kind: 'npm-tarball' as const, relativePath: tarballName},
    ...NATIVE_TARGETS.map((target) => ({
      kind: 'native-archive' as const,
      relativePath: target.archiveName,
    })),
    {
      kind: 'compat-alias' as const,
      relativePath: COMPAT_ALIAS_FILE_NAME,
    },
    {kind: 'release-notes' as const, relativePath: RELEASE_NOTES_FILE_NAME},
  ];
  const described = [];
  for (const input of inputs) {
    described.push(await describeArtifact(artifacts, input));
  }
  const checksums = await writeChecksumsFile({
    directory: artifacts,
    entries: described.map((file) => ({
      relativePath: file.relativePath,
      sha256: file.sha256,
    })),
  });
  const checksumArtifact = await describeArtifact(artifacts, {
    kind: 'checksums',
    relativePath: checksums.relativePath,
  });
  const assembly = await assembleReleaseManifest({
    artifacts: [...described, checksumArtifact].map((file) => ({
      kind: file.kind,
      relativePath: file.relativePath,
    })),
    changelogPath,
    channel,
    directory: artifacts,
    packageJsonPath: join(work, 'package.json'),
    releaseNotesPath: join(artifacts, RELEASE_NOTES_FILE_NAME),
    repository: REPOSITORY,
    runAttempt: '1',
    runId: RELEASE_RUN_ID,
    sourceSha,
    targets: [...RELEASE_MANIFEST_TARGETS],
    toolchain: {bun: '1.4.5', node: '24.18.1', npm: '11.6.0'},
    version,
  });
  if (!assembly.ok || assembly.manifest === undefined) {
    throw new Error(
      `fixture manifest is invalid: ${assembly.errors.join('; ')}`,
    );
  }
  const manifestRecord = JSON.parse(
    JSON.stringify(assembly.manifest),
  ) as Record<string, unknown>;
  options.manifestMutation?.(manifestRecord);
  await writeFile(
    join(artifacts, RELEASE_MANIFEST_FILE_NAME),
    `${JSON.stringify(manifestRecord, undefined, 2)}\n`,
    'utf8',
  );
  const manifestBytes = await readFile(
    join(artifacts, RELEASE_MANIFEST_FILE_NAME),
  );

  await mkdir(binDirectory, {recursive: true});
  await mkdir(stateDirectory, {recursive: true});
  for (const [name, contents] of [
    ['gh', GH_STUB],
    ['npm', NPM_STUB],
  ] as const) {
    const path = join(binDirectory, name);
    await writeFile(path, contents, 'utf8');
    await chmod(path, 0o755);
  }

  const stubEnvironment: Record<string, string> = {
    ...environment,
    FAKE_STATE_DIR: stateDirectory,
    PATH: `${binDirectory}:${process.env.PATH ?? ''}`,
  };

  let pending: ((command: readonly string[]) => boolean) | undefined;
  const run: CommandRunner = (command, cwd) => {
    const injected = pending;
    if (injected?.(command) === true) {
      pending = undefined;
      return {code: 1, stderr: 'injected failure', stdout: ''};
    }
    return spawn(command, cwd, stubEnvironment);
  };

  const request: PublishRequest = {
    artifactDirectory: artifacts,
    branchRef: `refs/heads/${branch}`,
    gateResult: 'success',
    mode: 'candidate',
    releaseEnabled: true,
    repository: REPOSITORY,
    repositoryPath: work,
    sourceSha,
  };

  const branchTip = (): string => {
    const line = git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])
      .split('\n')
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0);
    return line?.split('\t')[0] ?? '';
  };

  const readState = async <T>(name: string): Promise<T> => {
    const raw = await readFile(join(stateDirectory, name), 'utf8');
    return JSON.parse(raw) as T;
  };

  const manifestHash = sha256Hex(manifestBytes);

  return {
    artifacts,
    branch,
    channel,
    branchTip,
    directory,
    failure: {
      clear: () => {
        pending = undefined;
      },
      failNext: (predicate) => {
        pending = predicate;
      },
    },
    gh: async () => await readState<FakeGhState>('gh.json'),
    git: (args) => git(args),
    manifestHash,
    npm: async () => await readState<FakeNpmState>('npm.json'),
    request,
    retry: (overrides) => ({
      ...request,
      manifestHash,
      mode: 'retry',
      originalRunId: RELEASE_RUN_ID,
      sourceSha: branchTip(),
      ...overrides,
    }),
    run,
    sourceSha,
    stateDirectory,
    version,
    work,
  };
}

function isTagCreation(command: readonly string[]): boolean {
  return (
    command[0] === 'git' &&
    command.includes('tag') &&
    command.includes('--annotate')
  );
}

function isNpmPublish(command: readonly string[]): boolean {
  return command[0] === 'npm' && command[1] === 'publish';
}

function isFinalization(command: readonly string[]): boolean {
  return (
    command[0] === 'gh' &&
    command[1] === 'release' &&
    command[2] === 'edit' &&
    command.includes('--draft=false')
  );
}

function isMetadataPush(
  branch: string,
): (command: readonly string[]) => boolean {
  return (command) =>
    command[0] === 'git' &&
    command[1] === 'push' &&
    command.includes(`HEAD:refs/heads/${branch}`);
}

async function publishedIntegrity(
  directory: string,
  version: string,
): Promise<string> {
  const bytes = await readFile(
    join(directory, `agent-exporter-${version}.tgz`),
  );
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function countCalls(
  calls: readonly (readonly string[])[],
  tool: string,
  verb: string,
  noun?: string,
): number {
  return calls.filter(
    (call) =>
      call[0] === tool &&
      call[1] === verb &&
      (noun === undefined || call[2] === noun),
  ).length;
}

interface MutableAsset {
  content?: string;
  digest?: string;
  id?: number;
  name: string;
  size: number;
  state?: string;
}

interface MutableGhState {
  readonly releases: Record<
    string,
    | {assets: MutableAsset[]; isDraft: boolean; isPrerelease: boolean}
    | undefined
  >;
}

function channelNoteRef(scenario: Scenario): string {
  return `refs/notes/semantic-release-v${scenario.version}`;
}

function pushChannelNote(
  scenario: Scenario,
  payload: string,
  revision: string = scenario.sourceSha,
): void {
  scenario.git([
    'notes',
    '--ref',
    `semantic-release-v${scenario.version}`,
    'add',
    '-f',
    '-m',
    payload,
    revision,
  ]);
  scenario.git(['push', 'origin', channelNoteRef(scenario)]);
}

async function mutateGhState(
  scenario: Scenario,
  mutate: (state: MutableGhState) => void,
): Promise<void> {
  const path = join(scenario.stateDirectory, 'gh.json');
  const state = JSON.parse(await readFile(path, 'utf8')) as MutableGhState;
  mutate(state);
  await writeFile(path, JSON.stringify(state), 'utf8');
}

async function expectNoRemoteState(scenario: Scenario): Promise<void> {
  const ghState = await readFile(
    join(scenario.stateDirectory, 'gh.json'),
  ).catch(() => undefined);
  const npmState = await readFile(
    join(scenario.stateDirectory, 'npm.json'),
  ).catch(() => undefined);
  expect(ghState).toBeUndefined();
  expect(npmState).toBeUndefined();
  expect(scenario.git(['ls-remote', '--tags', 'origin'])).not.toContain(
    `refs/tags/v${scenario.version}`,
  );
}

function releaseForScenario(
  state: MutableGhState,
  scenario: Scenario,
): {assets: MutableAsset[]; isDraft: boolean; isPrerelease: boolean} {
  const release = state.releases[`v${scenario.version}`];
  if (release === undefined) {
    throw new Error('fixture release is missing');
  }
  return release;
}

afterAll(async () => {
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

describe('release publication', () => {
  test('a failure before the tag is resumed safely by a rerun', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isTagCreation);

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'create tag',
    );

    expect(scenario.git(['ls-remote', '--tags', 'origin'])).not.toContain(
      `refs/tags/v${scenario.version}`,
    );

    const outcome = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });
    expect(outcome.skipped).toBe(false);
    expect(outcome.version).toBe(scenario.version);
    expect(scenario.git(['ls-remote', '--tags', 'origin'])).toContain(
      `refs/tags/v${scenario.version}`,
    );
    const gh = await scenario.gh();
    expect(gh.releases[`v${scenario.version}`]?.isDraft).toBe(false);
    const npm = await scenario.npm();
    expect(npm.distTags.latest).toBe(scenario.version);
    expect(gh.pullRequests).toHaveLength(1);
  });

  test('records and pushes the semantic-release channel note for dev releases', async () => {
    const scenario = await createScenario({channel: 'dev'});

    const first = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });
    expect(first.skipped).toBe(false);
    expect(first.actions).toContain(`note:recorded v${scenario.version}`);
    expect(
      scenario.git([
        'ls-remote',
        'origin',
        `refs/notes/semantic-release-v${scenario.version}`,
      ]),
    ).toContain(`refs/notes/semantic-release-v${scenario.version}`);
    expect(
      scenario
        .git([
          'notes',
          '--ref',
          `semantic-release-v${scenario.version}`,
          'show',
          scenario.sourceSha,
        ])
        .trim(),
    ).toBe('{"channels":["dev"]}');

    const second = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(second.skipped).toBe(true);
    expect(second.actions).toContain(`note:verified v${scenario.version}`);
  });

  test('a failure after the tag resumes from the tag without a second version', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isNpmPublish);

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'npm publish',
    );

    const before = await scenario.gh();
    expect(before.releases[`v${scenario.version}`]?.isDraft).toBe(true);
    expect(
      before.releases[`v${scenario.version}`]?.assets.map((asset) => asset.name)
        .length,
    ).toBeGreaterThan(0);

    const outcome = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(outcome.version).toBe(scenario.version);
    expect(outcome.actions).toContain(
      `tag:verified v${scenario.version}@${scenario.sourceSha}`,
    );

    const gh = await scenario.gh();
    expect(countCalls(gh.calls, 'gh', 'release', 'create')).toBe(1);
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(1);
    expect(npm.published[scenario.version]?.integrity).toBe(
      await publishedIntegrity(scenario.artifacts, scenario.version),
    );
  });

  test('a failure after npm resumes by verifying the registry and finalizing GitHub', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isFinalization);

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'publish release',
    );

    const npmBefore = await scenario.npm();
    expect(npmBefore.distTags.latest).toBe(scenario.version);
    const ghBefore = await scenario.gh();
    expect(ghBefore.releases[`v${scenario.version}`]?.isDraft).toBe(true);

    const outcome = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(outcome.actions).toContain(
      `npm:verified ${NPM_PACKAGE_NAME}@${scenario.version} (latest)`,
    );
    expect(outcome.actions).toContain(`release:published v${scenario.version}`);

    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(1);
    const gh = await scenario.gh();
    expect(gh.releases[`v${scenario.version}`]?.isDraft).toBe(false);
  });

  test('a failure after finalization syncs metadata only', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isMetadataPush(scenario.branch));

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'could not push release/main',
    );

    const ghBefore = await scenario.gh();
    expect(ghBefore.releases[`v${scenario.version}`]?.isDraft).toBe(false);

    const outcome = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(outcome.actions).toContain(`release:verified v${scenario.version}`);
    expect(
      outcome.actions.some((action) => action.startsWith('metadata:recorded')),
    ).toBe(true);
    expect(outcome.pullRequest).toBe(1);

    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(1);
    const gh = await scenario.gh();
    expect(countCalls(gh.calls, 'gh', 'release', 'create')).toBe(1);

    const packageJson = JSON.parse(
      scenario.git(['show', `${scenario.branchTip()}:package.json`]),
    ) as {version?: string};
    expect(packageJson.version).toBe(scenario.version);
    expect(
      scenario.git(['show', `${scenario.branchTip()}:CHANGELOG.md`]),
    ).toContain(RELEASE_NOTES.split('\n')[0]);
  });

  test('the metadata commit stays verifiable for the backmerge pull request', async () => {
    const scenario = await createScenario({channel: 'stable'});

    await publishOrRecoverRelease(scenario.request, {run: scenario.run});

    const subject = scenario
      .git(['log', '-1', '--format=%s', scenario.branchTip()])
      .trim();
    expect(subject).toBe(`chore(release): sync v${scenario.version} metadata`);
    expect(subject).not.toMatch(/\[(?:skip ci|ci skip|no ci|skip actions)\]/i);
  });

  test('a complete release is a no-op on retry', async () => {
    const scenario = await createScenario({channel: 'stable'});
    const first = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });
    expect(first.skipped).toBe(false);
    const npmAfterFirst = await scenario.npm();
    const ghAfterFirst = await scenario.gh();

    const second = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(second.skipped).toBe(true);
    expect(second.pullRequest).toBe(first.pullRequest);

    const npm = await scenario.npm();
    const gh = await scenario.gh();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(
      countCalls(npmAfterFirst.calls, 'npm', 'publish'),
    );
    expect(countCalls(gh.calls, 'gh', 'release', 'create')).toBe(
      countCalls(ghAfterFirst.calls, 'gh', 'release', 'create'),
    );
    expect(gh.pullRequests).toHaveLength(ghAfterFirst.pullRequests.length);
  });

  test('a different published integrity hard-stops', async () => {
    const scenario = await createScenario({channel: 'stable'});
    await writeFile(
      join(scenario.stateDirectory, 'npm.json'),
      JSON.stringify({
        calls: [],
        distTags: {latest: scenario.version},
        published: {[scenario.version]: {integrity: 'sha512-different-bytes'}},
      }),
      'utf8',
    );

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'published bytes are never replaced',
    );

    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(0);
  });

  test('a moved release branch hard-stops', async () => {
    const scenario = await createScenario({channel: 'stable'});
    await writeFile(join(scenario.work, 'later.txt'), 'later\n', 'utf8');
    scenario.git(['add', '--all']);
    scenario.git(['commit', '--quiet', '--message', 'feat: later work']);
    scenario.git(['push', '--quiet', 'origin', scenario.branch]);

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'is at',
    );
  });

  test('a dist-tag on the wrong channel hard-stops', async () => {
    const scenario = await createScenario({channel: 'dev'});
    await writeFile(
      join(scenario.stateDirectory, 'npm.json'),
      JSON.stringify({
        calls: [],
        distTags: {latest: scenario.version},
        published: {
          [scenario.version]: {
            integrity: await publishedIntegrity(
              scenario.artifacts,
              scenario.version,
            ),
          },
        },
      }),
      'utf8',
    );

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'dist-tag',
    );
  });

  test('a tampered artifact hard-stops before any remote write', async () => {
    const scenario = await createScenario({channel: 'stable'});
    await writeFile(
      join(scenario.artifacts, `agent-exporter-${scenario.version}.tgz`),
      'tampered bytes\n',
      'utf8',
    );

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'release manifest failed validation',
    );

    expect(scenario.git(['ls-remote', '--tags', 'origin'])).not.toContain(
      `refs/tags/v${scenario.version}`,
    );
  });

  test('an incomplete retry, a wrong ref, a disabled switch, and a failed gate hard-stop', async () => {
    const scenario = await createScenario({channel: 'stable'});

    await expectRejection(
      () =>
        publishOrRecoverRelease(
          {...scenario.retry(), originalRunId: undefined},
          {run: scenario.run},
        ),
      'original_run_id',
    );

    await expectRejection(
      () =>
        publishOrRecoverRelease(
          {...scenario.request, branchRef: 'refs/heads/main'},
          {run: scenario.run},
        ),
      'is not a release branch',
    );

    await expectRejection(
      () =>
        publishOrRecoverRelease(
          {...scenario.request, releaseEnabled: false},
          {run: scenario.run},
        ),
      'RELEASE_ENABLED',
    );

    await expectRejection(
      () =>
        publishOrRecoverRelease(
          {...scenario.request, gateResult: 'failure'},
          {run: scenario.run},
        ),
      'release gate',
    );

    await expectRejection(
      () =>
        publishOrRecoverRelease(
          {...scenario.retry(), manifestHash: 'a'.repeat(64)},
          {run: scenario.run},
        ),
      'hashes to',
    );
  });

  test('a dev release publishes a prerelease on the dev dist-tag', async () => {
    const scenario = await createScenario({channel: 'dev'});
    const outcome = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });

    expect(outcome.channel).toBe('dev');
    const npm = await scenario.npm();
    expect(npm.distTags.dev).toBe(scenario.version);
    expect(npm.distTags.latest).toBeUndefined();
    const gh = await scenario.gh();
    expect(gh.releases[`v${scenario.version}`]?.isPrerelease).toBe(true);
    expect(
      gh.calls.some(
        (call) =>
          call[0] === 'gh' &&
          call[1] === 'release' &&
          call[2] === 'edit' &&
          call.includes('--latest=false'),
      ),
    ).toBe(true);
  });

  test('the verify entry point validates without writing', async () => {
    const scenario = await createScenario({channel: 'stable'});
    const verified = await verifyReleaseArtifacts(scenario.request);
    expect(verified.version).toBe(scenario.version);
    expect(verified.tag).toBe(`v${scenario.version}`);
    expect(verified.files).toContain(RELEASE_MANIFEST_FILE_NAME);
    expect(verified.files).toContain(CHECKSUMS_FILE_NAME);

    expect(scenario.git(['ls-remote', '--tags', 'origin'])).not.toContain(
      `refs/tags/v${scenario.version}`,
    );
    const npmState = await readFile(
      join(scenario.stateDirectory, 'npm.json'),
    ).catch(() => undefined);
    expect(npmState).toBeUndefined();
  });

  test('a manifest omitting the checksum entry fails before any remote read or write', async () => {
    const scenario = await createScenario({
      channel: 'stable',
      manifestMutation: (manifest) => {
        const files = manifest.files as Record<string, unknown>[];
        manifest.files = files.filter((file) => file.kind !== 'checksums');
      },
    });

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      CHECKSUMS_FILE_NAME,
    );
    await expectNoRemoteState(scenario);
  });

  test('a manifest omitting a target archive fails before any remote read or write', async () => {
    const scenario = await createScenario({
      channel: 'stable',
      manifestMutation: (manifest) => {
        const files = manifest.files as Record<string, unknown>[];
        manifest.files = files.filter(
          (file) => file.relativePath !== 'agent-exporter-windows-x64.zip',
        );
      },
    });

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'agent-exporter-windows-x64.zip',
    );
    await expectNoRemoteState(scenario);
  });

  test('a manifest listing an extra artifact fails before any remote read or write', async () => {
    const scenario = await createScenario({
      channel: 'stable',
      manifestMutation: (manifest) => {
        const files = manifest.files as Record<string, unknown>[];
        files.push({
          relativePath: 'extra.txt',
          byteLength: 1,
          sha256: 'a'.repeat(64),
          kind: 'checksums',
        });
        manifest.files = files;
      },
    });

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'extra.txt',
    );
    await expectNoRemoteState(scenario);
  });

  test('reads dist-tags without requiring a latest tag', async () => {
    const scenario = await createScenario({channel: 'dev'});
    await writeFile(
      join(scenario.stateDirectory, 'npm.json'),
      JSON.stringify({
        calls: [],
        distTags: {dev: scenario.version},
        published: {
          [scenario.version]: {
            integrity: await publishedIntegrity(
              scenario.artifacts,
              scenario.version,
            ),
          },
        },
      }),
      'utf8',
    );

    const outcome = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });
    expect(outcome.actions).toContain(
      `npm:verified ${NPM_PACKAGE_NAME}@${scenario.version} (dev)`,
    );
    const npm = await scenario.npm();
    expect(
      npm.calls.some(
        (call) =>
          call[0] === 'npm' && call[1] === 'dist-tag' && call[2] === 'ls',
      ),
    ).toBe(true);
    expect(npm.distTags.latest).toBeUndefined();
  });

  test('refuses to move the latest dist-tag backwards', async () => {
    const scenario = await createScenario({
      channel: 'stable',
      version: '1.5.0',
    });
    await writeFile(
      join(scenario.stateDirectory, 'npm.json'),
      JSON.stringify({
        calls: [],
        distTags: {latest: '2.0.0'},
        published: {},
      }),
      'utf8',
    );

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'refusing to publish 1.5.0',
    );
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(0);
  });

  test('refuses to move the dev dist-tag backwards across prereleases', async () => {
    const scenario = await createScenario({
      channel: 'dev',
      version: '1.1.0-dev.4',
    });
    await writeFile(
      join(scenario.stateDirectory, 'npm.json'),
      JSON.stringify({
        calls: [],
        distTags: {dev: '1.1.0-dev.5'},
        published: {},
      }),
      'utf8',
    );

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'refusing to publish 1.1.0-dev.4',
    );
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(0);
  });

  test('rejects an existing dev version that is also the latest tag', async () => {
    const scenario = await createScenario({channel: 'dev'});
    await writeFile(
      join(scenario.stateDirectory, 'npm.json'),
      JSON.stringify({
        calls: [],
        distTags: {dev: scenario.version, latest: scenario.version},
        published: {
          [scenario.version]: {
            integrity: await publishedIntegrity(
              scenario.artifacts,
              scenario.version,
            ),
          },
        },
      }),
      'utf8',
    );

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'dist-tag "latest"',
    );
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(0);
  });

  test('a metadata-only successor branch is accepted on retry', async () => {
    const scenario = await createScenario({channel: 'stable'});
    await publishOrRecoverRelease(scenario.request, {run: scenario.run});
    const tip = scenario.branchTip();
    expect(tip).not.toBe(scenario.sourceSha);

    const outcome = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(outcome.skipped).toBe(true);
    expect(outcome.actions).toContain('metadata:verified');
  });

  test('rejects a metadata successor that changes package.json beyond the version', async () => {
    const scenario = await createScenario({channel: 'stable'});
    await publishOrRecoverRelease(scenario.request, {run: scenario.run});
    const packagePath = join(scenario.work, 'package.json');
    const packageRecord = JSON.parse(
      await readFile(packagePath, 'utf8'),
    ) as Record<string, unknown>;
    await writeFile(
      packagePath,
      `${JSON.stringify(
        {...packageRecord, bin: {[NPM_PACKAGE_NAME]: 'src/cli.ts'}},
        undefined,
        2,
      )}\n`,
      'utf8',
    );
    scenario.git(['add', '--all']);
    scenario.git([
      'commit',
      '--quiet',
      '--message',
      'fix: repair the bin path',
    ]);
    scenario.git([
      'push',
      '--quiet',
      'origin',
      `HEAD:refs/heads/${scenario.branch}`,
    ]);

    await expectRejection(
      () => publishOrRecoverRelease(scenario.retry(), {run: scenario.run}),
      'not release metadata',
    );
  });

  test('rejects a metadata successor whose changelog omits the release notes', async () => {
    const scenario = await createScenario({channel: 'stable'});
    await publishOrRecoverRelease(scenario.request, {run: scenario.run});
    await writeFile(
      join(scenario.work, 'CHANGELOG.md'),
      '# Changelog\n\nunrelated history\n',
      'utf8',
    );
    scenario.git(['add', '--all']);
    scenario.git([
      'commit',
      '--quiet',
      '--message',
      'docs: rewrite the changelog',
    ]);
    scenario.git([
      'push',
      '--quiet',
      'origin',
      `HEAD:refs/heads/${scenario.branch}`,
    ]);

    await expectRejection(
      () => publishOrRecoverRelease(scenario.retry(), {run: scenario.run}),
      'not release metadata',
    );
  });

  test('verifies an existing channel note with the expected channel', async () => {
    const scenario = await createScenario({channel: 'stable'});
    pushChannelNote(scenario, '{"channels":["latest"]}');

    const outcome = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });
    expect(outcome.actions).toContain(`note:verified v${scenario.version}`);
    expect(
      scenario.git(['ls-remote', 'origin', channelNoteRef(scenario)]),
    ).toContain(channelNoteRef(scenario));
  });

  test('rejects an existing channel note for a different channel', async () => {
    const scenario = await createScenario({channel: 'stable'});
    pushChannelNote(scenario, '{"channels":["dev"]}');

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'expected latest',
    );
  });

  test('rejects an existing channel note that is not valid JSON', async () => {
    const scenario = await createScenario({channel: 'stable'});
    pushChannelNote(scenario, 'not-json');

    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'not valid JSON',
    );
  });

  test('records the channel note when the existing notes ref lacks this tag', async () => {
    const scenario = await createScenario({channel: 'dev'});
    const otherCommit = scenario.git(['rev-parse', 'HEAD~1']).trim();
    pushChannelNote(scenario, '{"channels":["dev"]}', otherCommit);

    const outcome = await publishOrRecoverRelease(scenario.request, {
      run: scenario.run,
    });
    expect(outcome.actions).toContain(`note:recorded v${scenario.version}`);
    expect(
      scenario
        .git([
          'notes',
          '--ref',
          `semantic-release-v${scenario.version}`,
          'show',
          scenario.sourceSha,
        ])
        .trim(),
    ).toBe('{"channels":["dev"]}');
  });

  test('verifies digest-less existing assets by downloading their bytes', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isNpmPublish);
    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'npm publish',
    );
    await mutateGhState(scenario, (state) => {
      const release = releaseForScenario(state, scenario);
      for (const asset of release.assets) {
        delete asset.digest;
      }
    });

    const outcome = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(outcome.skipped).toBe(false);
    const gh = await scenario.gh();
    expect(countCalls(gh.calls, 'gh', 'release', 'download')).toBe(
      expectedReleaseArtifactNames(scenario.version).length + 1,
    );
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(1);
  });

  test('rejects a digest-less existing asset whose bytes differ', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isNpmPublish);
    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'npm publish',
    );
    await mutateGhState(scenario, (state) => {
      const release = releaseForScenario(state, scenario);
      const targetName = `${NPM_PACKAGE_NAME}-${scenario.version}.tgz`;
      const targetAsset = release.assets.find(
        (asset) => asset.name === targetName,
      );
      if (targetAsset === undefined) {
        throw new Error('fixture tarball asset is missing');
      }
      for (const asset of release.assets) {
        delete asset.digest;
      }
      const original = Buffer.from(targetAsset.content ?? '', 'base64');
      const modified = Buffer.from(original);
      modified[0] = modified[0] ^ 0x01;
      targetAsset.content = modified.toString('base64');
    });

    await expectRejection(
      () => publishOrRecoverRelease(scenario.retry(), {run: scenario.run}),
      'downloaded bytes hash to',
    );
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(0);
  });

  test('removes a zero-byte starter placeholder and uploads again', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isNpmPublish);
    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'npm publish',
    );
    const targetName = `${NPM_PACKAGE_NAME}-${scenario.version}.tgz`;
    await mutateGhState(scenario, (state) => {
      const release = releaseForScenario(state, scenario);
      release.assets = release.assets.map((asset) =>
        asset.name === targetName
          ? {id: asset.id, name: asset.name, size: 0, state: 'starter'}
          : asset,
      );
    });

    const outcome = await publishOrRecoverRelease(scenario.retry(), {
      run: scenario.run,
    });
    expect(outcome.actions).toContain(
      `release:placeholder-removed ${targetName}`,
    );
    expect(outcome.actions).toContain('release:assets 1 uploaded');
    const gh = await scenario.gh();
    expect(
      gh.calls.some(
        (call) =>
          call[0] === 'gh' && call[1] === 'api' && call.includes('DELETE'),
      ),
    ).toBe(true);
    const release = gh.releases[`v${scenario.version}`];
    const repaired = release?.assets.find((asset) => asset.name === targetName);
    expect(repaired?.size ?? 0).toBeGreaterThan(0);
    expect(repaired?.digest).toBeDefined();
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(1);
  });

  test('never removes a non-empty starter asset', async () => {
    const scenario = await createScenario({channel: 'stable'});
    scenario.failure.failNext(isNpmPublish);
    await expectRejection(
      () => publishOrRecoverRelease(scenario.request, {run: scenario.run}),
      'npm publish',
    );
    const targetName = `${NPM_PACKAGE_NAME}-${scenario.version}.tgz`;
    await mutateGhState(scenario, (state) => {
      const release = releaseForScenario(state, scenario);
      for (const asset of release.assets) {
        if (asset.name === targetName) {
          asset.state = 'starter';
          delete asset.digest;
        }
      }
    });

    await expectRejection(
      () => publishOrRecoverRelease(scenario.retry(), {run: scenario.run}),
      'non-empty starter state',
    );
    const gh = await scenario.gh();
    expect(
      gh.calls.some(
        (call) =>
          call[0] === 'gh' && call[1] === 'api' && call.includes('DELETE'),
      ),
    ).toBe(false);
    const npm = await scenario.npm();
    expect(countCalls(npm.calls, 'npm', 'publish')).toBe(0);
  });
});

describe('release workflow trigger', () => {
  test('ignores a metadata-only push to a release branch', async () => {
    const raw = await readFile(
      join(import.meta.dir, '..', '.github', 'workflows', 'release.yml'),
      'utf8',
    );
    const workflow = Bun.YAML.parse(raw) as Record<string, unknown>;
    const triggers = (workflow.on ?? workflow.true) as Record<string, unknown>;
    const push = triggers.push as {
      branches?: string[];
      'paths-ignore'?: string[];
    };
    expect(push.branches).toEqual(['release/main', 'release/dev']);
    expect(push['paths-ignore']).toEqual(['CHANGELOG.md', 'package.json']);
  });
});

describe('release publication helpers', () => {
  test('channelForRef maps only the release branches', () => {
    expect(channelForRef('refs/heads/release/main')).toBe('stable');
    expect(channelForRef('refs/heads/release/dev')).toBe('dev');
    expect(channelForRef('refs/heads/main')).toBeUndefined();
    expect(channelForRef('refs/heads/dev')).toBeUndefined();
    expect(channelForRef('refs/tags/v1.2.3')).toBeUndefined();
  });

  test('parseMode accepts only the two documented modes', () => {
    expect(parseMode('candidate')).toBe('candidate');
    expect(parseMode('retry')).toBe('retry');
    expect(parseMode('rerun')).toBeUndefined();
  });

  test('parsePublishArguments rejects unknown flags', () => {
    expect(
      parsePublishArguments([
        'verify',
        '--artifact-dir',
        'out',
        '--ref',
        'refs/heads/release/dev',
      ]),
    ).toMatchObject({
      artifactDirectory: 'out',
      ref: 'refs/heads/release/dev',
      verb: 'verify',
    });
    expect(() => parsePublishArguments(['--nope'])).toThrow(/unknown argument/);
  });

  test('compareSemver orders release and prerelease versions', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1);
    expect(compareSemver('1.10.0', '1.2.0')).toBe(1);
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
    expect(compareSemver('1.0.0-dev.2', '1.0.0-dev.10')).toBe(-1);
    expect(compareSemver('1.0.0-dev.2', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(() => compareSemver('not-semver', '1.0.0')).toThrow(/semver/);
  });

  test('expectedReleaseArtifactNames returns the canonical artifact set', () => {
    const names = expectedReleaseArtifactNames('1.2.3');
    expect(names).toHaveLength(NATIVE_TARGETS.length + 4);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain(`${NPM_PACKAGE_NAME}-1.2.3.tgz`);
    for (const target of NATIVE_TARGETS) {
      expect(names).toContain(target.archiveName);
    }
    expect(names).toContain(COMPAT_ALIAS_FILE_NAME);
    expect(names).toContain(RELEASE_NOTES_FILE_NAME);
    expect(names).toContain(CHECKSUMS_FILE_NAME);
  });

  test('formatPublishSummary reports the outcome and the steps', () => {
    const outcome: PublishOutcome = {
      actions: ['tag:created v1.2.3@abc', 'npm:published agent-exporter@1.2.3'],
      channel: 'stable',
      npmIntegrity: 'sha512-x',
      pullRequest: 4,
      skipped: false,
      sourceSha: 'a'.repeat(40),
      tag: 'v1.2.3',
      version: '1.2.3',
    };
    const summary = formatPublishSummary(outcome);
    expect(summary).toContain('### Release publication');
    expect(summary).toContain('- Backmerge pull request: #4');
    expect(summary).toContain('| `tag:created` | tag:created v1.2.3@abc |');
  });
});
