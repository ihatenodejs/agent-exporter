import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import {Database} from 'bun:sqlite';
import {describe, expect, it, vi} from 'bun:test';
import dayjs from 'dayjs';

import {clearPricingCache, hydratePricingCache} from '../../core/pricing';
import {OpenCodeAdapter} from '../opencode';

const createOpencodeSession = (root: string): void => {
  const sessionDir = join(root, 'ses_001');
  mkdirSync(sessionDir, {recursive: true});

  const assistantMessage = {
    id: 'msg_assistant',
    role: 'assistant' as const,
    sessionID: 'ses_001',
    modelID: 'claude-3-sonnet',
    providerID: 'anthropic',
    tokens: {
      input: 50,
      output: 80,
      reasoning: 12,
      cache: {
        write: 4,
        read: 3,
      },
    },
    cost: 1.25,
    time: {
      created: 1_700_000_000_000,
      completed: 1_700_000_100_000,
    },
  };

  const userMessage = {
    id: 'msg_user',
    role: 'user' as const,
    sessionID: 'ses_001',
    modelID: 'claude-3-sonnet',
    time: {
      created: 1_700_000_050_000,
    },
  };

  writeFileSync(
    join(sessionDir, 'msg_001.json'),
    JSON.stringify(assistantMessage),
    'utf8',
  );
  writeFileSync(
    join(sessionDir, 'msg_002.json'),
    JSON.stringify(userMessage),
    'utf8',
  );
};

describe('OpenCodeAdapter', () => {
  it('returns no messages when the OpenCode storage path is absent', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-storage-'));
    try {
      const adapter = new OpenCodeAdapter(join(tmpRoot, 'missing'));

      expect(await adapter.fetchMessages()).toEqual([]);
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('normalizes filesystem failures for an existing non-directory path', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-storage-'));
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const messagesPath = join(tmpRoot, 'messages.json');
      writeFileSync(messagesPath, '{}', 'utf8');
      const adapter = new OpenCodeAdapter(messagesPath);

      try {
        await adapter.fetchMessages();
        throw new Error('Expected fetchMessages to reject');
      } catch (error: unknown) {
        expect((error as Error).message).toContain('ENOTDIR');
      }
      expect(errorSpy).toHaveBeenCalledWith(
        `Failed to read messages path ${messagesPath}:`,
        expect.stringContaining('ENOTDIR'),
      );
    } finally {
      errorSpy.mockRestore();
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('reads assistant messages and preserves provided costs', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-storage-'));
    try {
      createOpencodeSession(tmpRoot);

      const adapter = new OpenCodeAdapter(tmpRoot);
      const messages = await adapter.fetchMessages();

      expect(messages).toHaveLength(1);
      const message = messages[0];

      const timestamp = 1_700_000_100_000;
      const expectedDate = dayjs(timestamp).format('YYYY-MM-DD');

      expect(message).toMatchObject({
        id: 'msg_assistant',
        sessionId: 'ses_001',
        harness: 'opencode',
        provider: 'anthropic',
        model: 'claude-3-sonnet',
        inputTokens: 50,
        outputTokens: 80,
        reasoningTokens: 12,
        cacheCreationTokens: 4,
        cacheReadTokens: 3,
        cost: 1.25,
        date: expectedDate,
      });
      expect(message.timestamp).toBe(timestamp);
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('reads assistant messages and providerID from modern opencode.db SQLite storage', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-db-'));
    const dbPath = join(tmpRoot, 'opencode.db');
    hydratePricingCache([
      {
        model: 'deepseek-v4.1-flash',
        providerName: 'opencode-go',
        inputPer1M: 1,
        outputPer1M: 2,
        cacheWritePer1M: 0,
        cacheReadPer1M: 0.1,
        updatedAt: Date.now(),
      },
    ]);

    try {
      const db = new Database(dbPath);
      try {
        db.run(`
          CREATE TABLE session_message (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            type TEXT NOT NULL,
            seq INTEGER NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            data TEXT NOT NULL
          )
        `);
        const insert = db.prepare(
          'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        insert.run(
          'msg_db_1',
          'ses_db_1',
          'assistant',
          1,
          1_795_840_337_795,
          1_795_840_340_779,
          JSON.stringify({
            model: {
              id: 'deepseek-v4.1-flash',
              providerID: 'opencode-go',
              variant: 'high',
            },
            tokens: {
              input: 500_000,
              output: 250_000,
              reasoning: 100,
              cache: {write: 0, read: 1_000_000},
            },
            cost: 0,
            time: {
              created: 1_795_840_337_795,
              completed: 1_795_840_340_779,
            },
          }),
        );
        insert.run(
          'msg_db_user',
          'ses_db_1',
          'user',
          2,
          1_795_840_330_000,
          1_795_840_330_000,
          JSON.stringify({content: 'hello'}),
        );
      } finally {
        db.close();
      }

      const messages = await new OpenCodeAdapter(dbPath).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({
        id: 'msg_db_1',
        sessionId: 'ses_db_1',
        harness: 'opencode',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        inputTokens: 500_000,
        outputTokens: 250_000,
        reasoningTokens: 100,
        cacheCreationTokens: 0,
        cacheReadTokens: 1_000_000,
        cost: 1.1,
        timestamp: 1_795_840_340_779,
        date: dayjs(1_795_840_340_779).format('YYYY-MM-DD'),
      });
    } finally {
      clearPricingCache();
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('reads assistant messages from OpenCode v1 message table SQLite storage', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v1-db-'));
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      const db = new Database(dbPath);
      try {
        db.run(`
          CREATE TABLE message (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            data TEXT NOT NULL
          )
        `);
        const insert = db.prepare(
          'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
        );
        insert.run(
          'msg_v1_assistant',
          'ses_v1_1',
          1_795_840_337_795,
          1_795_840_340_779,
          JSON.stringify({
            role: 'assistant',
            providerID: 'anthropic',
            modelID: 'claude-3-sonnet',
            tokens: {
              input: 120,
              output: 45,
              reasoning: 10,
              cache: {write: 6, read: 3},
            },
            cost: 0.42,
            time: {
              created: 1_795_840_337_795,
              completed: 1_795_840_340_779,
            },
          }),
        );
        insert.run(
          'msg_v1_user',
          'ses_v1_1',
          1_795_840_330_000,
          1_795_840_330_000,
          JSON.stringify({
            role: 'user',
            tokens: {
              input: 999,
              output: 999,
            },
          }),
        );
      } finally {
        db.close();
      }

      const messages = await new OpenCodeAdapter(dbPath).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({
        id: 'msg_v1_assistant',
        sessionId: 'ses_v1_1',
        harness: 'opencode',
        provider: 'anthropic',
        model: 'claude-3-sonnet',
        inputTokens: 120,
        outputTokens: 45,
        reasoningTokens: 10,
        cacheCreationTokens: 6,
        cacheReadTokens: 3,
        cost: 0.42,
        timestamp: 1_795_840_340_779,
        date: dayjs(1_795_840_340_779).format('YYYY-MM-DD'),
      });
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('falls back to storage/message when default opencode.db has no supported schema', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'opencode-home-fallback-'));
    const opencodeDir = join(tmpHome, '.local/share/opencode');
    const dbPath = join(opencodeDir, 'opencode.db');
    const messagesDir = join(opencodeDir, 'storage/message');

    try {
      mkdirSync(opencodeDir, {recursive: true});
      const db = new Database(dbPath);
      try {
        db.run('CREATE TABLE unsupported_meta (id TEXT PRIMARY KEY)');
      } finally {
        db.close();
      }

      createOpencodeSession(messagesDir);

      const messages = await new OpenCodeAdapter(
        undefined,
        tmpHome,
      ).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('msg_assistant');
    } finally {
      rmSync(tmpHome, {recursive: true, force: true});
    }
  });

  it('does not fall back to storage/message when default opencode.db has an empty supported schema', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'opencode-home-empty-db-'));
    const opencodeDir = join(tmpHome, '.local/share/opencode');
    const dbPath = join(opencodeDir, 'opencode.db');
    const messagesDir = join(opencodeDir, 'storage/message');

    try {
      mkdirSync(opencodeDir, {recursive: true});
      const db = new Database(dbPath);
      try {
        db.run(`
          CREATE TABLE message (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            data TEXT NOT NULL
          )
        `);
      } finally {
        db.close();
      }

      createOpencodeSession(messagesDir);

      const messages = await new OpenCodeAdapter(
        undefined,
        tmpHome,
      ).fetchMessages();
      expect(messages).toEqual([]);
    } finally {
      rmSync(tmpHome, {recursive: true, force: true});
    }
  });
});
