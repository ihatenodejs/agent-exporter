import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import {afterEach, describe, expect, it, vi} from 'bun:test';
import dayjs from 'dayjs';

import {clearPricingCache, hydratePricingCache} from '../../core/pricing';
import {DatabaseManager} from '../../database/manager';
import {initializeDatabase} from '../../database/schema';
import {
  CCUsageAdapter,
  CCUsageExportSchema,
  convertCcUsageExportToMessages,
  convertCcUsageExportToUsageEntries,
} from '../ccusage';
import {CodexAdapter} from '../codex';
import {OhMyPiAdapter} from '../oh-my-pi';
import {OpenCodeAdapter} from '../opencode';

import type {UnifiedMessage} from '../../core/types';
import type {CCUsageExportData} from '../ccusage';

const fixtureRoot = join(import.meta.dir, '..', '__fixtures__');

const fixturePath = (...segments: string[]): string =>
  join(fixtureRoot, ...segments);

const readFixtureText = (...segments: string[]): string =>
  readFileSync(fixturePath(...segments), 'utf8');

const readFixtureJson = (...segments: string[]): CCUsageExportData =>
  CCUsageExportSchema.parse(
    JSON.parse(readFixtureText(...segments)) as unknown,
  );

const encoder = new TextEncoder();

const createStream = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });

/**
 * Replaces the ccusage CLI with an in-memory stub so contract tests never
 * touch a real harness installation or account.
 */
const stubCommandOutput = (stdout: string, exitCode = 0): void => {
  vi.spyOn(Bun, 'which').mockImplementation((command) =>
    command === 'bunx' ? 'bunx' : null,
  );
  vi.spyOn(Bun, 'spawn').mockImplementation(
    () =>
      ({
        stdout: createStream(stdout),
        stderr: createStream(exitCode === 0 ? '' : 'synthetic failure'),
        exited: Promise.resolve(exitCode),
      }) as unknown as ReturnType<typeof Bun.spawn>,
  );
};

interface CallCounter {
  readonly warnCalls: () => number;
  readonly errorCalls: () => number;
}

const expectRejection = async (
  operation: Promise<unknown>,
  pattern: RegExp,
): Promise<void> => {
  let message = '';
  try {
    await operation;
  } catch (error: unknown) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toMatch(pattern);
};

const silenceConsole = (): CallCounter => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const errorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => undefined);
  return {
    warnCalls: () => warnSpy.mock.calls.length,
    errorCalls: () => errorSpy.mock.calls.length,
  };
};

interface EnvOverrides {
  readonly set: Record<string, string>;
  readonly unset: string[];
}

const withEnvironment = async <T>(
  overrides: EnvOverrides,
  run: () => Promise<T>,
): Promise<T> => {
  const touched = [...Object.keys(overrides.set), ...overrides.unset];
  const previous = new Map<string, string | undefined>();
  for (const key of touched) {
    previous.set(key, process.env[key]);
  }

  try {
    for (const key of overrides.unset) {
      Reflect.deleteProperty(process.env, key);
    }
    for (const [key, value] of Object.entries(overrides.set)) {
      process.env[key] = value;
    }
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  }
};

const copyDirectory = (source: string, destination: string): void => {
  cpSync(source, destination, {recursive: true});
};

const writeSession = (directory: string, content: string): void => {
  mkdirSync(directory, {recursive: true});
  writeFileSync(join(directory, 'session-1.jsonl'), content, 'utf8');
};

afterEach(() => {
  vi.restoreAllMocks();
  clearPricingCache();
});

describe('Oh My Pi contract', () => {
  it('normalizes assistant entries with oh-my-pi harness and actual provider', async () => {
    const messages = await new OhMyPiAdapter(
      fixturePath('oh-my-pi', 'valid'),
    ).fetchMessages();

    expect(messages).toHaveLength(2);

    const [providedCost, zeroCost] = messages;
    expect(providedCost).toEqual({
      id: 'omp-synthetic-msg-1',
      sessionId: 'omp-synthetic-session-1',
      harness: 'oh-my-pi',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      inputTokens: 1200,
      outputTokens: 600,
      reasoningTokens: 0,
      cacheCreationTokens: 200,
      cacheReadTokens: 400,
      cost: 3.5,
      timestamp: 1_709_632_801_000,
      date: dayjs(1_709_632_801_000).format('YYYY-MM-DD'),
    });

    expect(zeroCost.id).toBe('omp-synthetic-msg-2');
    expect(zeroCost.model).toBe('unpriced-synthetic-model');
    expect(zeroCost.reasoningTokens).toBe(0);
    expect(zeroCost.cacheCreationTokens).toBe(0);
    expect(zeroCost.cacheReadTokens).toBe(0);
    expect(zeroCost.cost).toBe(0);
  });

  it('skips malformed lines, missing fields, and non-finite numerics while keeping valid entries', async () => {
    const counter = silenceConsole();

    const messages = await new OhMyPiAdapter(
      fixturePath('oh-my-pi', 'malformed'),
    ).fetchMessages();

    expect(messages).toHaveLength(1);
    const [message] = messages;
    expect(message.id).toBe('omp-synthetic-bad-1');
    expect(message.sessionId).toBe('omp-synthetic-session-2');
    expect(message.cost).toBe(0);
    expect(counter.warnCalls()).toBe(1);
  });

  it('drops assistant entries that have no session header', async () => {
    const counter = silenceConsole();

    const messages = await new OhMyPiAdapter(
      fixturePath('oh-my-pi', 'no-header'),
    ).fetchMessages();

    expect(messages).toEqual([]);
    expect(counter.warnCalls()).toBe(1);
  });

  it('keeps duplicate ids per line and lets SQLite dedupe by primary key', async () => {
    const messages = await new OhMyPiAdapter(
      fixturePath('oh-my-pi', 'duplicates'),
    ).fetchMessages();

    expect(messages).toHaveLength(2);
    expect(
      messages.every((message) => message.id === 'omp-synthetic-dup-1'),
    ).toBe(true);
    expect(messages[0].inputTokens).toBe(10);
    expect(messages[1].inputTokens).toBe(99);

    const directory = mkdtempSync(join(tmpdir(), 'agent-exporter-dedupe-'));
    try {
      const manager = new DatabaseManager(
        initializeDatabase(join(directory, 'dedupe.db')),
      );
      try {
        manager.insertMessages(messages);
        const stored = manager.getMessagesByDateRange(
          '0001-01-01',
          '9999-12-31',
        );
        expect(stored).toHaveLength(1);
        expect(stored[0].id).toBe('omp-synthetic-dup-1');
        expect(stored[0].inputTokens).toBe(99);
        expect(stored[0].cost).toBe(0.02);
      } finally {
        manager.close();
      }
    } finally {
      rmSync(directory, {force: true, recursive: true});
    }
  });

  it('reads only top-level JSONL session files and ignores nested artifacts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oh-my-pi-contract-'));
    try {
      const session = readFixtureText(
        'oh-my-pi',
        'valid',
        '-synthetic-project',
        'session-synthetic-1.jsonl',
      );
      writeSession(join(root, '-session-dir'), session);
      writeFileSync(join(root, 'stray.jsonl'), '{"type":"session","id":"x"}');
      writeSession(join(root, '-session-dir', 'artifact'), session);

      const messages = await new OhMyPiAdapter(root).fetchMessages();

      expect(messages.map((message) => message.id)).toEqual([
        'omp-synthetic-msg-1',
        'omp-synthetic-msg-2',
      ]);
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });

  const sessionFixture = (sessionId: string): string =>
    readFixtureText(
      'oh-my-pi',
      'valid',
      '-synthetic-project',
      'session-synthetic-1.jsonl',
    ).replaceAll('omp-synthetic-session-1', sessionId);

  const clearedProfile = ['OMP_PROFILE', 'PI_PROFILE'];

  it.skipIf(process.platform === 'win32')(
    'prefers the XDG data home over the configured agent directory',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'oh-my-pi-xdg-'));
      try {
        const xdg = join(root, 'xdg');
        const agent = join(root, 'agent');
        writeSession(
          join(xdg, 'omp', 'sessions', 'session-x'),
          sessionFixture('omp-xdg-session'),
        );
        writeSession(
          join(agent, 'sessions', 'session-y'),
          sessionFixture('omp-agent-session'),
        );

        const messages = await withEnvironment(
          {
            set: {XDG_DATA_HOME: xdg, PI_CODING_AGENT_DIR: agent},
            unset: clearedProfile,
          },
          async () => new OhMyPiAdapter().fetchMessages(),
        );

        expect(new Set(messages.map((message) => message.sessionId))).toEqual(
          new Set(['omp-xdg-session']),
        );
      } finally {
        rmSync(root, {force: true, recursive: true});
      }
    },
  );

  it('falls back to PI_CODING_AGENT_DIR when the XDG data root is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oh-my-pi-agent-'));
    try {
      const agent = join(root, 'agent');
      writeSession(
        join(agent, 'sessions', 'session-y'),
        sessionFixture('omp-agent-session'),
      );

      const messages = await withEnvironment(
        {
          set: {
            XDG_DATA_HOME: join(root, 'missing-xdg'),
            PI_CODING_AGENT_DIR: agent,
          },
          unset: clearedProfile,
        },
        async () => new OhMyPiAdapter().fetchMessages(),
      );

      expect(messages.map((message) => message.sessionId)).toEqual([
        'omp-agent-session',
        'omp-agent-session',
      ]);
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });

  it('returns no messages for an absent sessions root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oh-my-pi-absent-'));
    try {
      const messages = await new OhMyPiAdapter(
        join(root, 'absent', 'sessions'),
      ).fetchMessages();

      expect(messages).toEqual([]);
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });
});

describe('OpenCode contract', () => {
  const fetchSorted = async (): Promise<UnifiedMessage[]> => {
    const messages = await new OpenCodeAdapter(
      fixturePath('opencode', 'messages'),
    ).fetchMessages();
    return [...messages].sort((left, right) => left.id.localeCompare(right.id));
  };

  it('normalizes assistant messages, defaults, and skips other roles and payloads', async () => {
    const messages = await fetchSorted();

    expect(messages.map((message) => message.id)).toEqual([
      'msg_synthetic_assistant',
      'msg_synthetic_completed',
      'msg_synthetic_defaults',
    ]);

    const [assistant, completed, defaults] = messages;
    expect(assistant).toEqual({
      id: 'msg_synthetic_assistant',
      sessionId: 'ses_synthetic-1',
      harness: 'opencode',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      inputTokens: 50,
      outputTokens: 80,
      reasoningTokens: 12,
      cacheCreationTokens: 4,
      cacheReadTokens: 3,
      cost: 1.25,
      timestamp: 1_709_632_860_000,
      date: dayjs(1_709_632_860_000).format('YYYY-MM-DD'),
    });

    expect(completed.provider).toBe('openai');
    expect(completed.model).toBe('gpt-4o');
    expect(completed.timestamp).toBe(1_709_636_460_000);
    expect(completed.reasoningTokens).toBe(0);
    expect(completed.cacheCreationTokens).toBe(0);
    expect(completed.cacheReadTokens).toBe(0);

    expect(defaults.provider).toBe('opencode');
    expect(defaults.model).toBe('unknown');
    expect(defaults.reasoningTokens).toBe(0);
    expect(defaults.cost).toBe(0);
  });

  it('skips unreadable message files while keeping the rest of the session', async () => {
    const counter = silenceConsole();
    const sandbox = mkdtempSync(join(tmpdir(), 'opencode-contract-'));
    const root = join(sandbox, 'messages');
    try {
      copyDirectory(fixturePath('opencode', 'messages'), root);
      writeFileSync(
        join(root, 'ses_synthetic-1', 'msg_005-invalid.json'),
        '{"id":"synthetic","role":"assistant",',
        'utf8',
      );

      const messages = await new OpenCodeAdapter(root).fetchMessages();

      expect(messages.map((message) => message.id).sort()).toEqual([
        'msg_synthetic_assistant',
        'msg_synthetic_completed',
        'msg_synthetic_defaults',
      ]);
      expect(counter.warnCalls()).toBe(1);
    } finally {
      rmSync(sandbox, {force: true, recursive: true});
    }
  });

  it('prices messages without an explicit cost through the pricing cache', async () => {
    hydratePricingCache([
      {
        model: 'gpt-4o',
        inputPer1M: 2.5,
        outputPer1M: 10,
        cacheWritePer1M: 0,
        cacheReadPer1M: 0,
        updatedAt: 0,
      },
    ]);
    silenceConsole();

    const messages = await fetchSorted();
    const completed = messages.find(
      (message) => message.id === 'msg_synthetic_completed',
    );

    expect(completed?.cost).toBeCloseTo(0.0015, 12);
  });

  it('ignores directories that are not sessions and files that are not messages', async () => {
    silenceConsole();
    const messages = await fetchSorted();

    expect(
      messages.some(
        (message) => message.id === 'msg_synthetic_outside_session_dirs',
      ),
    ).toBe(false);
  });
});

describe('CCUsage contract', () => {
  it('flattens grouped sections deterministically with stable ids and provenance', () => {
    const messages = convertCcUsageExportToMessages(
      readFixtureJson('ccusage', 'daily-grouped.json'),
    );

    expect(messages).toHaveLength(4);
    expect(messages.map((message) => message.id)).toEqual([
      'ccusage-2024-03-05-claude-sonnet-4-5-0',
      'ccusage-grouped:["anthropic","2024-03-05","claude-haiku-4-5",0]',
      'ccusage-grouped:["openai","2024-03-06","gpt-4o",0]',
      'ccusage-grouped:["misc","2024-03-07","unknown-synthetic-model",0]',
    ]);
    expect(messages.map((message) => message.sessionId)).toEqual([
      'ccusage-session-2024-03-05',
      'ccusage-session-grouped:["anthropic","2024-03-05"]',
      'ccusage-session-grouped:["openai","2024-03-06"]',
      'ccusage-session-grouped:["misc","2024-03-07"]',
    ]);
    expect(messages.map((message) => message.provider)).toEqual([
      'anthropic',
      'anthropic',
      'openai',
      'misc',
    ]);
    expect(messages.map((message) => message.cost)).toEqual([2.5, 1.5, 0, 0.1]);
    expect(messages.map((message) => message.reasoningTokens)).toEqual([
      0, 0, 0, 0,
    ]);
    expect(
      messages.map((message) => dayjs(`${message.date} 12:00:00`).valueOf()),
    ).toEqual(messages.map((message) => message.timestamp));
  });

  it('keeps usage entries aligned with message normalization', () => {
    const data = readFixtureJson('ccusage', 'daily-grouped.json');

    const entries = convertCcUsageExportToUsageEntries(data);
    const messages = convertCcUsageExportToMessages(data);

    expect(entries).toHaveLength(messages.length);
    entries.forEach((entry, index) => {
      expect(entry.date).toBe(messages[index].date);
      expect(entry.provider).toBe(messages[index].provider);
      expect(entry.model).toBe(messages[index].model);
      expect(entry.inputTokens).toBe(messages[index].inputTokens);
      expect(entry.outputTokens).toBe(messages[index].outputTokens);
      expect(entry.cacheCreationTokens).toBe(
        messages[index].cacheCreationTokens,
      );
      expect(entry.cacheReadTokens).toBe(messages[index].cacheReadTokens);
      expect(entry.totalCost).toBe(messages[index].cost);
      expect(entry.entryCount).toBe(1);
    });
  });

  it('produces the same entries from the CLI adapter when the command is stubbed', async () => {
    stubCommandOutput(readFixtureText('ccusage', 'daily-grouped.json'));

    const entries = await new CCUsageAdapter().fetchUsageEntries();
    const expected = convertCcUsageExportToMessages(
      readFixtureJson('ccusage', 'daily-grouped.json'),
    );

    expect(entries.map((entry) => entry.model)).toEqual(
      expected.map((message) => message.model),
    );
    expect(entries.map((entry) => entry.totalCost)).toEqual(
      expected.map((message) => message.cost),
    );
  });

  it('rejects malformed payloads without leaking partial entries', async () => {
    const counter = silenceConsole();

    stubCommandOutput(readFixtureText('ccusage', 'malformed-types.json'));
    await expectRejection(
      new CCUsageAdapter().fetchUsageEntries(),
      /Failed to parse/,
    );

    stubCommandOutput(readFixtureText('ccusage', 'malformed-no-date.json'));
    await expectRejection(
      new CCUsageAdapter().fetchUsageEntries(),
      /Failed to parse/,
    );

    expect(counter.errorCalls()).toBeGreaterThanOrEqual(2);
  });
});

describe('Codex contract', () => {
  const fetchEntries = async (
    fixtureName: string,
  ): Promise<Awaited<ReturnType<CodexAdapter['fetchUsageEntries']>>> => {
    stubCommandOutput(readFixtureText('codex', fixtureName));
    return new CodexAdapter().fetchUsageEntries();
  };

  it('splits day-level cost proportionally and keeps provider, model, and reasoning semantics', async () => {
    const entries = await fetchEntries('daily.json');

    expect(entries).toHaveLength(3);
    const firstDay = entries.filter((entry) => entry.date === '2024-03-05');
    expect(firstDay.map((entry) => entry.provider)).toEqual(['codex', 'codex']);
    expect(firstDay.map((entry) => entry.model)).toEqual([
      'gpt-5.6-sol',
      'gpt-4o',
    ]);
    expect(firstDay.map((entry) => entry.totalCost)).toEqual([2.25, 2.25]);
    expect(firstDay[0]).toEqual({
      date: '2024-03-05',
      harness: 'codex',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      inputTokens: 600,
      outputTokens: 400,
      reasoningTokens: 50,
      cacheCreationTokens: 25,
      cacheReadTokens: 100,
      totalCost: 2.25,
      entryCount: 1,
    });

    const secondDay = entries.find((entry) => entry.date === '2024-03-06');
    expect(secondDay).toEqual({
      date: '2024-03-06',
      harness: 'codex',
      provider: 'codex',
      model: 'gpt-4o',
      inputTokens: 300,
      outputTokens: 100,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalCost: 0,
      entryCount: 1,
    });
  });

  it('normalizes non-ISO daily dates to YYYY-MM-DD', async () => {
    const entries = await fetchEntries('daily-datetime.json');

    expect(entries).toHaveLength(1);
    expect(entries[0].date).toBe('2024-03-05');
    expect(entries[0].totalCost).toBe(0.5);
  });

  it('rejects missing token and cost fields', async () => {
    silenceConsole();
    await expectRejection(
      fetchEntries('malformed-missing-cost.json'),
      /Failed to parse/,
    );
  });

  it('rejects unparsable dates instead of coercing them', async () => {
    silenceConsole();
    stubCommandOutput(
      JSON.stringify({
        daily: [
          {
            date: 'not-a-date',
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
            costUSD: 0,
            models: {gpt: {inputTokens: 1, outputTokens: 1, totalTokens: 2}},
          },
        ],
        totals: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          costUSD: 0,
        },
      }),
    );

    await expectRejection(
      new CodexAdapter().fetchUsageEntries(),
      /Invalid Codex date: not-a-date/,
    );
  });

  it('rejects non-zero exits before parsing output', async () => {
    silenceConsole();
    stubCommandOutput('{"daily":[],"totals":{}}', 2);

    await expectRejection(
      new CodexAdapter().fetchUsageEntries(),
      /failed with exit code 2/,
    );
  });
});

describe('provider contract fixture hygiene', () => {
  it('keeps every fixture free of credentials, home paths, and prompts', () => {
    const files = [
      fixturePath('ccusage', 'daily-grouped.json'),
      fixturePath('codex', 'daily.json'),
      fixturePath(
        'opencode',
        'messages',
        'ses_synthetic-1',
        'msg_001-assistant.json',
      ),
      fixturePath(
        'oh-my-pi',
        'valid',
        '-synthetic-project',
        'session-synthetic-1.jsonl',
      ),
    ];

    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/sk-[A-Za-z\d]{8,}/);
      expect(text).not.toMatch(/ghp_[A-Za-z\d]{8,}/);
      expect(text).not.toMatch(/Bearer\s+[A-Za-z\d._-]{8,}/);
      expect(text).not.toMatch(/\/Users\/|[A-Za-z]:\\\\Users/);
      expect(text).not.toMatch(/"(?:prompt|content)":/);
    }
  });
});
