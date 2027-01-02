import {mkdirSync, mkdtempSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import {describe, expect, it} from 'bun:test';

import {DatabaseManager} from '../database/manager';
import {initializeDatabase} from '../database/schema';
import {
  createTemporaryDatabasePath,
  removeTemporaryDatabasePath,
} from './database-test-utils';

const runCli = async (
  ...arguments_: string[]
): Promise<{exitCode: number; stderr: string; stdout: string}> => {
  const child = Bun.spawn(['bun', 'run', 'src/cli.ts', ...arguments_], {
    cwd: process.cwd(),
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return {exitCode, stderr, stdout};
};

const buildNoHarnessEnvironment = (
  inheritedOverrides: Record<string, string> = {},
): NodeJS.ProcessEnv => ({
  ...process.env,
  ...inheritedOverrides,
  PATH: '',
  HOME: '/nonexistent',
  USERPROFILE: '/nonexistent',
  HOMEDRIVE: '/nonexistent',
  HOMEPATH: '/nonexistent',
  XDG_CONFIG_HOME: '/nonexistent',
  XDG_DATA_HOME: '/nonexistent',
  XDG_CACHE_HOME: '/nonexistent',
  APPDATA: '/nonexistent',
  LOCALAPPDATA: '/nonexistent',
  PI_CONFIG_DIR: '',
  PI_CODING_AGENT_DIR: '/nonexistent',
  OMP_PROFILE: '',
  PI_PROFILE: '',
  VIBE_HOME: '',
  T3_USERDATA_DIR: '',
  T3CODE_HOME: '',
  ANTIGRAVITY_APP_DATA_DIR: '',
  ANTIGRAVITY_DATA_DIR: '',
  GEMINI_HOME: '',
  CODEX_HOME: '',
});

const runCliWithEnvironment = async (
  env: NodeJS.ProcessEnv,
  ...arguments_: string[]
): Promise<{exitCode: number; stderr: string; stdout: string}> => {
  const child = Bun.spawn([process.execPath, 'src/cli.ts', ...arguments_], {
    cwd: process.cwd(),
    env,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {exitCode, stderr, stdout};
};

const runCliWithoutHarnesses = (
  ...arguments_: string[]
): Promise<{exitCode: number; stderr: string; stdout: string}> =>
  runCliWithEnvironment(buildNoHarnessEnvironment(), ...arguments_);

const runCliWithoutHarnessesWithInheritedEnv = (
  inheritedOverrides: Record<string, string>,
  ...arguments_: string[]
): Promise<{exitCode: number; stderr: string; stdout: string}> =>
  runCliWithEnvironment(
    buildNoHarnessEnvironment(inheritedOverrides),
    ...arguments_,
  );

describe('harness CLI command', () => {
  it('shows harness guidance when invoked without arguments or with help', async () => {
    const bare = await runCli('harness');
    const help = await runCli('harness', '--help');

    expect(bare.exitCode).toBe(0);
    expect(help.exitCode).toBe(0);
    expect(bare.stderr).toBe('');
    expect(help.stderr).toBe('');
    expect(bare.stdout).toBe(help.stdout);
    expect(bare.stdout).toContain('Supported harnesses (disabled by default):');
    expect(bare.stdout).toContain('  opencode');
    expect(bare.stdout).toContain('  antigravity');
    expect(bare.stdout).toContain('  ccusage');
    expect(bare.stdout).toContain('  codex');
    expect(bare.stdout).toContain('  oh-my-pi');
    expect(bare.stdout).toContain('  mistral-vibe');
    expect(bare.stdout).toContain(
      'Harness state is stored in the selected database.',
    );
  });

  it('skips disabled harnesses when syncing all providers', async () => {
    const databasePath = await createTemporaryDatabasePath();
    try {
      const sync = await runCliWithoutHarnesses(
        'sync',
        '--provider',
        'all',
        '--db',
        databasePath,
      );

      expect(sync.exitCode).toBe(0);
      expect(sync.stdout).toContain('Syncing data from all...');
      for (const name of [
        'opencode',
        'antigravity',
        'ccusage',
        'codex',
        'oh-my-pi',
        'mistral-vibe',
      ]) {
        expect(sync.stdout).not.toContain(`Syncing ${name}...`);
      }
      expect(sync.stderr).toBe('');
    } finally {
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('persists state and blocks disabled harnesses before sync', async () => {
    const databasePath = await createTemporaryDatabasePath();
    try {
      const enabled = await runCli(
        'harness',
        'ccusage',
        'enable',
        '--db',
        databasePath,
      );

      expect(enabled.exitCode).toBe(0);
      expect(enabled.stdout.trim()).toBe('Harness "ccusage" enabled.');

      const database = initializeDatabase(databasePath);
      const manager = new DatabaseManager(database);
      expect(manager.isHarnessEnabled('ccusage')).toBe(true);
      database.close();

      const disabled = await runCli(
        'harness',
        'ccusage',
        'disable',
        '--db',
        databasePath,
      );
      expect(disabled.exitCode).toBe(0);
      expect(disabled.stdout.trim()).toBe('Harness "ccusage" disabled.');

      const sync = await runCliWithoutHarnesses(
        'sync',
        '--provider',
        'ccusage',
        '--db',
        databasePath,
      );
      const remediation = `Harness "ccusage" is disabled. Enable it with: agent-exporter harness ccusage enable --db ${databasePath}`;

      expect(sync.exitCode).not.toBe(0);
      expect(sync.stderr.trim()).toBe(remediation);
      expect(sync.stdout).not.toContain('Syncing ccusage...');
    } finally {
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('ignores an inherited VIBE_HOME override without harness warnings', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const vibeHome = mkdtempSync(join(tmpdir(), 'agent-exporter-vibe-home-'));
    try {
      mkdirSync(join(vibeHome, 'logs', 'session', 'unified'), {
        recursive: true,
      });
      const sync = await runCliWithoutHarnessesWithInheritedEnv(
        {VIBE_HOME: vibeHome},
        'sync',
        '--provider',
        'all',
        '--db',
        databasePath,
      );

      expect(sync.exitCode).toBe(0);
      expect(sync.stdout).toContain('Syncing data from all...');
      expect(sync.stderr).toBe('');
    } finally {
      rmSync(vibeHome, {recursive: true, force: true});
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('ignores inherited Windows home overrides without harness warnings', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const inheritedHome = mkdtempSync(
      join(tmpdir(), 'agent-exporter-windows-home-'),
    );
    try {
      mkdirSync(join(inheritedHome, '.vibe', 'logs', 'session', 'unified'), {
        recursive: true,
      });
      mkdirSync(
        join(inheritedHome, '.gemini', 'antigravity', 'conversations'),
        {
          recursive: true,
        },
      );
      const sync = await runCliWithoutHarnessesWithInheritedEnv(
        {
          USERPROFILE: inheritedHome,
          HOMEDRIVE: '',
          HOMEPATH: inheritedHome,
        },
        'sync',
        '--provider',
        'all',
        '--db',
        databasePath,
      );

      expect(sync.exitCode).toBe(0);
      expect(sync.stdout).toContain('Syncing data from all...');
      expect(sync.stderr).toBe('');
    } finally {
      rmSync(inheritedHome, {recursive: true, force: true});
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('rejects retired harnesses', async () => {
    const databasePath = await createTemporaryDatabasePath();
    try {
      for (const retiredName of ['gemini', 'qwen']) {
        const retired = await runCli(
          'harness',
          retiredName,
          'enable',
          '--db',
          databasePath,
        );

        expect(retired.exitCode).not.toBe(0);
        expect(retired.stderr.trim()).toBe(
          `Invalid harness: ${retiredName}. Expected one of: opencode, antigravity, ccusage, codex, oh-my-pi, mistral-vibe.`,
        );
      }
    } finally {
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('rejects invalid harness names and states', async () => {
    const databasePath = await createTemporaryDatabasePath();
    try {
      const invalidName = await runCli(
        'harness',
        'invalid',
        'enable',
        '--db',
        databasePath,
      );
      const invalidState = await runCli(
        'harness',
        'ccusage',
        'invalid',
        '--db',
        databasePath,
      );

      expect(invalidName.exitCode).not.toBe(0);
      expect(invalidName.stderr.trim()).toBe(
        'Invalid harness: invalid. Expected one of: opencode, antigravity, ccusage, codex, oh-my-pi, mistral-vibe.',
      );
      expect(invalidState.exitCode).not.toBe(0);
      expect(invalidState.stderr.trim()).toBe(
        'Invalid harness state: invalid. Expected "enable" or "disable".',
      );
    } finally {
      await removeTemporaryDatabasePath(databasePath);
    }
  });
});
