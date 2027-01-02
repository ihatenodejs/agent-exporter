import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {pathToFileURL} from 'url';

import {Database} from 'bun:sqlite';
import {afterEach, describe, expect, it} from 'bun:test';

import {clearPricingCache, getModelPricing} from '../../core/pricing';
import {loadCachedPricing} from '../../core/pricing-sync';
import {DatabaseManager} from '../manager';
import {initializeDatabase} from '../schema';

const fixtureRoot = join(import.meta.dir, '..', '__fixtures__');
const schemaSql = readFileSync(join(fixtureRoot, 'v1.0.4-schema.sql'), 'utf8');
const seedSql = readFileSync(join(fixtureRoot, 'v1.0.4-seed.sql'), 'utf8');

const temporaryDirectories: string[] = [];

const createTemporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-exporter-migration-'));
  temporaryDirectories.push(directory);
  return directory;
};

/**
 * Builds a database exactly as agent-exporter v1.0.4 would have left it.
 */
const createLegacyDatabase = (databasePath: string): void => {
  const legacy = new Database(databasePath);
  try {
    legacy.run(schemaSql);
    legacy.run(seedSql);
  } finally {
    legacy.close();
  }
};

const readMessageColumns = (databasePath: string): string[] => {
  const connection = new Database(databasePath, {readonly: true});
  try {
    const rows = connection.prepare('PRAGMA table_info(messages)').all() as {
      name: string;
    }[];
    return rows.map((row) => row.name);
  } finally {
    connection.close();
  }
};

const readSchemaInventory = (databasePath: string): string[] => {
  const connection = new Database(databasePath, {readonly: true});
  try {
    const rows = connection
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'
         ORDER BY type, name`,
      )
      .all() as {type: string; name: string; sql: string | null}[];
    return rows.map((row) => `${row.type}:${row.name}:${row.sql ?? ''}`);
  } finally {
    connection.close();
  }
};

afterEach(() => {
  clearPricingCache();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe('v1.0.4 database compatibility', () => {
  it('preserves message history, harness settings, sync state, and cached pricing', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'legacy.db');
    createLegacyDatabase(databasePath);

    const manager = new DatabaseManager(initializeDatabase(databasePath));
    try {
      const history = manager.getMessagesByDateRange(
        '0001-01-01',
        '9999-12-31',
      );
      expect(history.map((message) => message.id)).toEqual([
        'legacy-msg-1',
        'legacy-msg-2',
      ]);
      expect(history[0]).toEqual({
        id: 'legacy-msg-1',
        sessionId: 'legacy-session-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        outputTokens: 500,
        reasoningTokens: 0,
        cacheCreationTokens: 250,
        cacheReadTokens: 100,
        cost: 0.125,
        timestamp: 1_709_632_801_000,
        date: '2024-03-05',
      });
      expect(history[0]).not.toHaveProperty('harness');
      expect(history[0]).not.toHaveProperty('project');
      expect(history[1].cost).toBe(0);
      expect(history[1].date).toBe('2024-03-06');
      expect(history[1]).not.toHaveProperty('project');

      expect(manager.getMessageDateBounds()).toEqual({
        earliest: '2024-03-05',
        latest: '2024-03-06',
      });
      expect(manager.getMessageDateBounds('openai')).toEqual({
        earliest: '2024-03-06',
        latest: '2024-03-06',
      });

      expect(manager.getSyncState('opencode')).toEqual({
        lastSyncTimestamp: 1_709_719_201_000,
        lastMessageId: 'legacy-msg-2',
      });
      expect(manager.getSyncState('ccusage')).toEqual({
        lastSyncTimestamp: 1_709_632_800_000,
        lastMessageId: null,
      });
      expect(manager.getSyncState('unknown')).toBeNull();

      expect(manager.isHarnessEnabled('opencode')).toBe(true);
      expect(manager.isHarnessEnabled('oh-my-pi')).toBe(true);
      expect(manager.isHarnessEnabled('codex')).toBe(false);
      expect(manager.isHarnessEnabled('ccusage')).toBe(false);
      expect(manager.isHarnessEnabled('not-a-harness')).toBe(false);

      expect(manager.getLastPricingSyncTimestamp()).toBe(1_709_632_800_000);
      const pricing = manager.getCachedModelPricing();
      expect(pricing).toHaveLength(2);
      const sonnet = pricing.find(
        (entry) => entry.model === 'claude-sonnet-4-5',
      );
      expect(sonnet).toEqual({
        model: 'claude-sonnet-4-5',
        inputPer1M: 3,
        outputPer1M: 15,
        cacheWritePer1M: 3.75,
        cacheReadPer1M: 0.3,
        providerName: 'anthropic',
        litellmModel: 'anthropic/claude-sonnet-4-5',
        updatedAt: 1_709_632_800_000,
      });

      loadCachedPricing(manager);
      expect(getModelPricing('gpt-4o')?.outputPer1M).toBe(10);

      expect([...manager.getUsedModels()].sort()).toEqual([
        'claude-sonnet-4-5',
        'gpt-4o',
      ]);
    } finally {
      manager.close();
    }
  });

  it('keeps v1.0.4 created_at timestamps and does not rewrite existing rows', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'legacy.db');
    createLegacyDatabase(databasePath);

    const manager = new DatabaseManager(initializeDatabase(databasePath));
    manager.close();

    const connection = new Database(databasePath, {readonly: true});
    try {
      const rows = connection
        .prepare('SELECT id, created_at FROM messages ORDER BY id')
        .all() as {id: string; created_at: number | null}[];
      expect(rows).toEqual([
        {id: 'legacy-msg-1', created_at: 1_709_632_800},
        {id: 'legacy-msg-2', created_at: 1_709_719_201},
      ]);
    } finally {
      connection.close();
    }
  });

  it('recalculates stored costs with upgraded pricing without losing rows', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'legacy.db');
    createLegacyDatabase(databasePath);

    const manager = new DatabaseManager(initializeDatabase(databasePath));
    try {
      loadCachedPricing(manager);

      const updated = manager.recalculateCosts(true);
      expect(updated).toBe(2);

      const history = manager.getMessagesByDateRange(
        '0001-01-01',
        '9999-12-31',
      );
      expect(history).toHaveLength(2);
      expect(history[0].cost).toBeCloseTo(0.0114675, 12);
      expect(history[1].cost).toBeCloseTo(0.003, 12);
    } finally {
      manager.close();
    }
  });

  it('applies additive columns once across repeated initialization of a v1.0.4 database', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'legacy.db');
    createLegacyDatabase(databasePath);

    for (let attempt = 0; attempt < 2; attempt++) {
      const manager = new DatabaseManager(initializeDatabase(databasePath));
      try {
        const columns = readMessageColumns(databasePath);
        expect(columns).toContain('harness');
        expect(columns).toContain('project');
        expect(
          manager
            .getMessagesByDateRange('0001-01-01', '9999-12-31')
            .map((message) => message.id),
        ).toEqual(['legacy-msg-1', 'legacy-msg-2']);
        expect(manager.getSyncState('opencode')).toEqual({
          lastSyncTimestamp: 1_709_719_201_000,
          lastMessageId: 'legacy-msg-2',
        });
        expect(manager.isHarnessEnabled('oh-my-pi')).toBe(true);
        expect(manager.getCachedModelPricing()).toHaveLength(2);
      } finally {
        manager.close();
      }
    }
  });

  it('serializes concurrent additive migration from two processes', async () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'race.db');
    createLegacyDatabase(databasePath);

    const schemaModuleUrl = pathToFileURL(
      join(import.meta.dir, '..', 'schema.ts'),
    ).href;
    const workerPath = join(directory, 'migration-worker.ts');
    writeFileSync(
      workerPath,
      `import {initializeDatabase} from ${JSON.stringify(schemaModuleUrl)};

process.stdout.write('ready\\n');
await Bun.stdin.text();
const db = initializeDatabase(process.argv[2]);
db.close();
`,
      'utf8',
    );

    const encoder = new TextEncoder();
    const releaseControllers: ReadableStreamDefaultController<Uint8Array>[] =
      [];
    const createGate = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          releaseControllers.push(controller);
        },
      });
    let gatesReleased = false;

    const children = [createGate(), createGate()].map((stdin) =>
      Bun.spawn([process.execPath, workerPath, databasePath], {
        stdin,
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );

    try {
      const readyMessages = await Promise.all(
        children.map(async (child) => {
          const reader = child.stdout.getReader();
          const decoder = new TextDecoder();
          let output = '';
          while (!output.includes('ready')) {
            const {done, value} = await reader.read();
            if (done) {
              break;
            }
            output += decoder.decode(value, {stream: true});
          }
          reader.releaseLock();
          return output;
        }),
      );
      expect(readyMessages).toEqual(['ready\n', 'ready\n']);

      for (const controller of releaseControllers) {
        controller.enqueue(encoder.encode('go\n'));
        controller.close();
      }
      gatesReleased = true;

      const exits = await Promise.all(children.map((child) => child.exited));
      const stderrMessages = await Promise.all(
        children.map((child) => new Response(child.stderr).text()),
      );

      expect(exits).toEqual([0, 0]);
      expect(stderrMessages).toEqual(['', '']);
      const columns = readMessageColumns(databasePath);
      expect(columns).toContain('harness');
      expect(columns).toContain('project');

      const manager = new DatabaseManager(initializeDatabase(databasePath));
      try {
        expect(
          manager
            .getMessagesByDateRange('0001-01-01', '9999-12-31')
            .map((message) => message.id),
        ).toEqual(['legacy-msg-1', 'legacy-msg-2']);
        expect(manager.isHarnessEnabled('oh-my-pi')).toBe(true);
      } finally {
        manager.close();
      }
    } finally {
      if (!gatesReleased) {
        for (const controller of releaseControllers) {
          controller.close();
        }
      }
      for (const child of children) {
        if (child.exitCode === null) {
          child.kill();
        }
      }
      await Promise.all(children.map((child) => child.exited));
    }
  });

  it('is idempotent across repeated initialization of the same file', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'legacy.db');
    createLegacyDatabase(databasePath);

    const first = new DatabaseManager(initializeDatabase(databasePath));
    const firstInventory = readSchemaInventory(databasePath);
    const firstHistory = first.getMessagesByDateRange(
      '0001-01-01',
      '9999-12-31',
    );
    first.close();

    for (let attempt = 0; attempt < 3; attempt++) {
      const manager = new DatabaseManager(initializeDatabase(databasePath));
      try {
        expect(readSchemaInventory(databasePath)).toEqual(firstInventory);
        expect(
          manager.getMessagesByDateRange('0001-01-01', '9999-12-31'),
        ).toEqual(firstHistory);
        expect(manager.getSyncState('opencode')?.lastMessageId).toBe(
          'legacy-msg-2',
        );
        expect(manager.getCachedModelPricing()).toHaveLength(2);
        expect(manager.getLastPricingSyncTimestamp()).toBe(1_709_632_800_000);
        expect(manager.isHarnessEnabled('opencode')).toBe(true);
      } finally {
        manager.close();
      }
    }

    expect(
      firstInventory.filter((entry) => entry.startsWith('table:')),
    ).toHaveLength(5);
    expect(
      firstInventory.filter((entry) => entry.startsWith('index:')),
    ).toHaveLength(6);
  });

  it('creates the full schema on a fresh path and stays idempotent', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'fresh.db');

    const first = new DatabaseManager(initializeDatabase(databasePath));
    const inventory = readSchemaInventory(databasePath);
    expect(first.getMessageDateBounds()).toBeNull();
    expect(first.getLastPricingSyncTimestamp()).toBeNull();
    expect(first.getMessagesByDateRange('0001-01-01', '9999-12-31')).toEqual(
      [],
    );
    first.close();

    const second = new DatabaseManager(initializeDatabase(databasePath));
    expect(readSchemaInventory(databasePath)).toEqual(inventory);
    second.close();

    expect(
      inventory.filter((entry) => entry.startsWith('table:')),
    ).toHaveLength(5);
  });

  it('rejects files that are not SQLite databases without destroying them', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'corrupt.db');
    const corruptPayload = 'this is not a sqlite database\n'.repeat(32);
    writeFileSync(databasePath, corruptPayload, 'utf8');
    expect(() => initializeDatabase(databasePath)).toThrow(
      /SQLite|not a database|malformed/i,
    );

    expect(readFileSync(databasePath, 'utf8')).toBe(corruptPayload);
  });

  it('rejects truncated databases instead of silently recreating tables', () => {
    const directory = createTemporaryDirectory();
    const databasePath = join(directory, 'truncated.db');
    createLegacyDatabase(databasePath);
    const header = readFileSync(databasePath);
    writeFileSync(databasePath, header.subarray(0, 32));
    expect(() => initializeDatabase(databasePath)).toThrow(
      /SQLite|not a database|malformed/i,
    );
  });
});
