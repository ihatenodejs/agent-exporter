import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import {homedir, tmpdir} from 'os';
import {join} from 'path';
import {fileURLToPath} from 'url';

import {describe, expect, it} from 'bun:test';

const cliPath = fileURLToPath(new URL('../cli.ts', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly files: readonly string[];
}

const manifest = JSON.parse(
  readFileSync(join(repositoryRoot, 'package.json'), 'utf8'),
) as PackageManifest;

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly env: Record<string, string>;
  readonly hadDefaultDatabase: boolean;
}

const currentEnvironment = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
};

/**
 * Creates a throwaway HOME, XDG layout, and working directory so no CLI
 * invocation can read or write the developer's real database or harness state.
 */
const createSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'agent-exporter-cli-'));
  const home = join(root, 'home');
  mkdirSync(home, {recursive: true});

  return {
    root,
    home,
    hadDefaultDatabase: existsSync(join(homedir(), '.agent-exporter.db')),
    env: {
      ...currentEnvironment(),
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      PI_CONFIG_DIR: join(home, '.omp'),
      CODEX_HOME: join(home, '.codex'),
      PATH: '',
      VIBE_HOME: '',
      T3_USERDATA_DIR: '',
      T3CODE_HOME: '',
      ANTIGRAVITY_APP_DATA_DIR: '',
      ANTIGRAVITY_DATA_DIR: '',
      GEMINI_HOME: '',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
  };
};

interface CCUsageExportShape {
  readonly totals: {readonly inputTokens: number; readonly totalCost: number};
}

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
}

const runCli = async (
  sandbox: Sandbox,
  ...args: string[]
): Promise<CliResult> => {
  const child = Bun.spawn([process.execPath, cliPath, ...args], {
    cwd: sandbox.root,
    env: sandbox.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return {exitCode, stdout, stderr, output: stdout + stderr};
};

const withSandbox = async <T>(
  run: (sandbox: Sandbox) => Promise<T>,
): Promise<T> => {
  const sandbox = createSandbox();
  try {
    return await run(sandbox);
  } finally {
    rmSync(sandbox.root, {force: true, recursive: true});
  }
};

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z\d_-]{10,}/,
  /ghp_[A-Za-z\d]{10,}/,
  /Bearer\s+[A-Za-z\d._-]{10,}/,
  /(?:ANTHROPIC|OPENAI|AWS_SECRET|AWS_ACCESS)_[A-Z_]*=./,
  new RegExp('-----BEGIN [A-Z ]*PRIVATE ' + 'KEY-----'),
];

const expectNoSensitiveOutput = (result: CliResult, sandbox: Sandbox): void => {
  for (const pattern of SECRET_PATTERNS) {
    expect(result.output).not.toMatch(pattern);
  }
  expect(result.output).not.toContain(join(homedir(), '.agent-exporter.db'));
  expect(result.output).not.toContain('apiKey');
  expect(result.output).not.toContain('api_key');
  expect(existsSync(join(homedir(), '.agent-exporter.db'))).toBe(
    sandbox.hadDefaultDatabase,
  );
};

const writeIngestFixture = (sandbox: Sandbox): string => {
  const path = join(sandbox.root, 'cc.json');
  writeFileSync(
    path,
    JSON.stringify({
      daily: [
        {
          date: '2024-04-01',
          inputTokens: 1000,
          outputTokens: 500,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 1500,
          totalCost: 1.25,
          modelsUsed: ['claude-sonnet-4-5'],
          modelBreakdowns: [
            {
              modelName: 'claude-sonnet-4-5',
              inputTokens: 1000,
              outputTokens: 500,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
              cost: 1.25,
            },
          ],
        },
      ],
      totals: {
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalCost: 1.25,
        totalTokens: 1500,
      },
    }),
    'utf8',
  );
  return path;
};

describe('CLI help and version', () => {
  it('reports the package version', async () => {
    await withSandbox(async (sandbox) => {
      const result = await runCli(sandbox, '--version');

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(manifest.version);
      expectNoSensitiveOutput(result, sandbox);
    });
  });

  it('documents every supported flag for each command', async () => {
    const expectations: readonly (readonly [string, readonly string[]])[] = [
      ['sync', ['-p, --provider <provider>', '--recalculate-costs']],
      [
        'export',
        [
          '-s, --start <date>',
          '-e, --end <date>',
          '-p, --period <period>',
          '-o, --output <path>',
        ],
      ],
      [
        'json',
        ['-s, --start <date>', '-e, --end <date>', '-o, --output <path>'],
      ],
      ['ingest', ['<file>']],
      ['harness', ['[name] [state]', 'Supported harnesses']],
      [
        'daily',
        [
          '--use-raw-labels',
          '--show-hidden',
          '-p, --provider',
          '--project <project>',
        ],
      ],
      [
        'range',
        ['-s, --start <date>', '-e, --end <date>', '--project <project>'],
      ],
      ['live', ['--use-raw-labels', '-p, --provider', '--project <project>']],
    ];

    await withSandbox(async (sandbox) => {
      for (const [command, fragments] of expectations) {
        const result = await runCli(sandbox, command, '--help');

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(`Usage: ${manifest.name} ${command}`);
        for (const fragment of fragments) {
          expect(result.output).toContain(fragment);
        }
        expectNoSensitiveOutput(result, sandbox);
      }
    });
  });
});

describe('CLI exit statuses', () => {
  it('rejects unknown providers and export formats', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'status.db');

      const provider = await runCli(
        sandbox,
        'sync',
        '--provider',
        'not-a-provider',
        '--db',
        databasePath,
      );
      expect(provider.exitCode).toBe(1);
      expect(provider.stderr).toContain('Invalid provider: not-a-provider');

      const format = await runCli(
        sandbox,
        'export',
        'csv',
        '--db',
        databasePath,
      );
      expect(format.exitCode).toBe(1);
      expect(format.stderr).toContain('Unknown export format: csv');

      expectNoSensitiveOutput(provider, sandbox);
      expectNoSensitiveOutput(format, sandbox);
    });
  });

  it('rejects invalid harness names and states', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'harness.db');

      const name = await runCli(
        sandbox,
        'harness',
        'retired-harness',
        'enable',
        '--db',
        databasePath,
      );
      expect(name.exitCode).toBe(1);
      expect(name.stderr).toContain('Invalid harness: retired-harness');

      const state = await runCli(
        sandbox,
        'harness',
        'opencode',
        'toggle',
        '--db',
        databasePath,
      );
      expect(state.exitCode).toBe(1);
      expect(state.stderr).toContain('Invalid harness state: toggle');

      expectNoSensitiveOutput(name, sandbox);
      expectNoSensitiveOutput(state, sandbox);
    });
  });

  it('enables and disables a harness with a zero exit status', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'harness.db');

      const enabled = await runCli(
        sandbox,
        'harness',
        'opencode',
        'enable',
        '--db',
        databasePath,
      );
      expect(enabled.exitCode).toBe(0);
      expect(enabled.stdout).toContain('Harness "opencode" enabled.');

      const disabled = await runCli(
        sandbox,
        'harness',
        'opencode',
        'disable',
        '--db',
        databasePath,
      );
      expect(disabled.exitCode).toBe(0);
      expect(disabled.stdout).toContain('Harness "opencode" disabled.');

      expectNoSensitiveOutput(enabled, sandbox);
      expectNoSensitiveOutput(disabled, sandbox);
    });
  });

  it('fails missing and malformed ingest inputs', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'ingest.db');

      const missing = await runCli(
        sandbox,
        'ingest',
        join(sandbox.root, 'absent.json'),
        '--db',
        databasePath,
      );
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain('Ingest failed');

      const malformedPath = join(sandbox.root, 'broken.json');
      writeFileSync(malformedPath, '{"daily": "not-an-array"}', 'utf8');
      const malformed = await runCli(
        sandbox,
        'ingest',
        malformedPath,
        '--db',
        databasePath,
      );
      expect(malformed.exitCode).toBe(1);
      expect(malformed.stderr).toContain('Invalid cc.json file');

      const notJsonPath = join(sandbox.root, 'not-json.json');
      writeFileSync(notJsonPath, 'not json at all', 'utf8');
      const notJson = await runCli(
        sandbox,
        'ingest',
        notJsonPath,
        '--db',
        databasePath,
      );
      expect(notJson.exitCode).toBe(1);

      expectNoSensitiveOutput(missing, sandbox);
      expectNoSensitiveOutput(malformed, sandbox);
      expectNoSensitiveOutput(notJson, sandbox);
    });
  });

  it('rejects missing required range bounds and unknown commands', async () => {
    await withSandbox(async (sandbox) => {
      const range = await runCli(sandbox, 'range');
      expect(range.exitCode).toBe(1);
      expect(range.stderr).toContain("required option '-s, --start <date>'");

      const unknown = await runCli(sandbox, 'not-a-command');
      expect(unknown.exitCode).toBe(1);

      expectNoSensitiveOutput(range, sandbox);
      expectNoSensitiveOutput(unknown, sandbox);
    });
  });

  it('blocks a disabled harness with a non-zero exit status', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'disabled.db');

      const result = await runCli(
        sandbox,
        'sync',
        '--provider',
        'codex',
        '--db',
        databasePath,
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Harness "codex" is disabled.');
      expectNoSensitiveOutput(result, sandbox);
    });
  });
});

describe('CLI isolation and privacy', () => {
  it('keeps the default database inside the isolated home directory', async () => {
    await withSandbox(async (sandbox) => {
      const beforeRealHome = existsSync(join(homedir(), '.agent-exporter.db'));

      const result = await runCli(sandbox, 'harness', 'ccusage', 'enable');

      expect(result.exitCode).toBe(0);
      expect(existsSync(join(sandbox.home, '.agent-exporter.db'))).toBe(true);
      expect(existsSync(join(homedir(), '.agent-exporter.db'))).toBe(
        beforeRealHome,
      );
      expect(readdirSync(sandbox.root)).toEqual(['home']);
    });
  });

  it('clears real harness environment overrides inside the sandbox', async () => {
    await withSandbox(async (sandbox) => {
      const clearedVariables = [
        'VIBE_HOME',
        'T3_USERDATA_DIR',
        'T3CODE_HOME',
        'ANTIGRAVITY_APP_DATA_DIR',
        'ANTIGRAVITY_DATA_DIR',
        'GEMINI_HOME',
      ];
      for (const variable of clearedVariables) {
        expect(sandbox.env[variable]).toBe('');
      }
      expect(sandbox.env.PATH).toBe('');

      const result = await runCli(sandbox, 'harness', '--help');
      expect(result.exitCode).toBe(0);
      expectNoSensitiveOutput(result, sandbox);
    });
  });

  it('exports and re-exports deterministic JSON without leaking paths or secrets', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'export.db');
      const ingest = await runCli(
        sandbox,
        'ingest',
        writeIngestFixture(sandbox),
        '--db',
        databasePath,
      );
      expect(ingest.exitCode).toBe(0);
      expect(ingest.stdout).toContain('Ingested 1 usage entries');

      const firstOutput = join(sandbox.root, 'first.json');
      const secondOutput = join(sandbox.root, 'second.json');
      const first = await runCli(
        sandbox,
        'export',
        'ccusage',
        '--db',
        databasePath,
        '--output',
        firstOutput,
      );
      const second = await runCli(
        sandbox,
        'export',
        'ccusage',
        '--db',
        databasePath,
        '--output',
        secondOutput,
      );

      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      expect(readFileSync(firstOutput, 'utf8')).toBe(
        readFileSync(secondOutput, 'utf8'),
      );
      const exported = JSON.parse(
        readFileSync(firstOutput, 'utf8'),
      ) as CCUsageExportShape;
      expect(exported.totals.inputTokens).toBe(1000);
      expect(exported.totals.totalCost).toBe(1.25);

      const grouped = await runCli(sandbox, 'json', '--db', databasePath);
      expect(grouped.exitCode).toBe(0);
      const groupedPayload = JSON.parse(grouped.stdout) as Record<
        string,
        {totals: {totalCost: number}}
      >;
      expect(Object.keys(groupedPayload)).toEqual(['anthropic']);
      expect(groupedPayload.anthropic.totals.totalCost).toBe(1.25);

      expectNoSensitiveOutput(ingest, sandbox);
      expectNoSensitiveOutput(first, sandbox);
      expectNoSensitiveOutput(second, sandbox);
      expectNoSensitiveOutput(grouped, sandbox);
    });
  });

  it('syncs without contacting any provider or account when every harness is disabled', async () => {
    await withSandbox(async (sandbox) => {
      const databasePath = join(sandbox.root, 'sync.db');

      const result = await runCli(
        sandbox,
        'sync',
        '--provider',
        'all',
        '--db',
        databasePath,
      );

      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('Syncing data from all...');
      expect(result.output).not.toContain('Syncing oh-my-pi...');
      expectNoSensitiveOutput(result, sandbox);
      expect(readdirSync(sandbox.root)).toContain('sync.db');
    });
  });
});
