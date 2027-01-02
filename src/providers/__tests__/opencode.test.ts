import {mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync} from 'fs';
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

interface DatabaseProjectOptions {
  readonly sessionId: string;
  readonly projectId: string;
  readonly sessionDirectory: string;
  readonly projectWorktree: string;
  readonly projectVcs: string | null;
}

const createV2ProjectDatabase = (
  dbPath: string,
  options: DatabaseProjectOptions,
): void => {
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
    db.run(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        directory TEXT
      )
    `);
    db.run(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT,
        vcs TEXT
      )
    `);
    db.prepare('INSERT INTO project (id, worktree, vcs) VALUES (?, ?, ?)').run(
      options.projectId,
      options.projectWorktree,
      options.projectVcs,
    );
    db.prepare(
      'INSERT INTO session_v2 (id, project_id, directory) VALUES (?, ?, ?)',
    ).run(options.sessionId, options.projectId, options.sessionDirectory);
    db.prepare(
      'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'msg_v2_project',
      options.sessionId,
      'assistant',
      1,
      1_700_000_000_000,
      1_700_000_100_000,
      JSON.stringify({
        model: {id: 'claude-3-sonnet', providerID: 'anthropic'},
        tokens: {
          input: 100,
          output: 50,
          reasoning: 5,
          cache: {write: 2, read: 4},
        },
        cost: 1.25,
        time: {
          created: 1_700_000_000_000,
          completed: 1_700_000_100_000,
        },
      }),
    );
  } finally {
    db.close();
  }
};

const createV1ProjectDatabase = (
  dbPath: string,
  options: DatabaseProjectOptions,
): void => {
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
    db.run(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        directory TEXT
      )
    `);
    db.run(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT,
        vcs TEXT
      )
    `);
    db.prepare('INSERT INTO project (id, worktree, vcs) VALUES (?, ?, ?)').run(
      options.projectId,
      options.projectWorktree,
      options.projectVcs,
    );
    db.prepare(
      'INSERT INTO session (id, project_id, directory) VALUES (?, ?, ?)',
    ).run(options.sessionId, options.projectId, options.sessionDirectory);
    db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'msg_v1_project',
      options.sessionId,
      1_700_000_000_000,
      1_700_000_100_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'anthropic',
        modelID: 'claude-3-sonnet',
        tokens: {
          input: 100,
          output: 50,
          reasoning: 5,
          cache: {write: 2, read: 4},
        },
        cost: 1.25,
        time: {
          created: 1_700_000_000_000,
          completed: 1_700_000_100_000,
        },
      }),
    );
  } finally {
    db.close();
  }
};

const createSessionMessageTable = (db: Database): void => {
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
};

const createV1MessageTable = (db: Database): void => {
  db.run(`
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    )
  `);
};

const insertMessageRow = (
  db: Database,
  table: 'session_message' | 'message',
  id: string,
  sessionId: string,
  data: Record<string, unknown>,
  timeCreated = 1_700_000_000_000,
): void => {
  if (table === 'session_message') {
    db.prepare(
      'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      sessionId,
      'assistant',
      1,
      timeCreated,
      timeCreated + 1000,
      JSON.stringify(data),
    );
    return;
  }
  db.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
  ).run(id, sessionId, timeCreated, timeCreated + 1000, JSON.stringify(data));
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

  it('resolves v2 project.worktree when the session directory points elsewhere', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v2-project-'));
    const home = join(tmpRoot, 'home');
    const mainRepo = join(tmpRoot, 'main-repo');
    const sessionRepo = join(tmpRoot, 'session-repo');
    const sessionDirectory = join(sessionRepo, 'src', 'nested');
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(join(mainRepo, '.git'), {recursive: true});
      mkdirSync(join(sessionRepo, '.git'), {recursive: true});
      mkdirSync(sessionDirectory, {recursive: true});
      createV2ProjectDatabase(dbPath, {
        sessionId: 'ses_v2_project',
        projectId: 'proj_main',
        sessionDirectory,
        projectWorktree: mainRepo,
        projectVcs: 'git',
      });

      const messages = await new OpenCodeAdapter(dbPath, home).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(mainRepo));
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('resolves v2 project.worktree to its normalized path when deleted on disk', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v2-deleted-'));
    const home = join(tmpRoot, 'home');
    const deletedWorktree = join(tmpRoot, 'deleted-worktree');
    const sessionRepo = join(tmpRoot, 'session-repo');
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(join(deletedWorktree, '.git'), {recursive: true});
      rmSync(deletedWorktree, {recursive: true, force: true});
      mkdirSync(join(sessionRepo, '.git'), {recursive: true});
      createV2ProjectDatabase(dbPath, {
        sessionId: 'ses_v2_deleted',
        projectId: 'proj_deleted',
        sessionDirectory: join(sessionRepo, 'src'),
        projectWorktree: deletedWorktree,
        projectVcs: 'git',
      });

      const messages = await new OpenCodeAdapter(dbPath, home).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(deletedWorktree);
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('falls back to session_v2.directory when project_id is global', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v2-global-'));
    const home = join(tmpRoot, 'home');
    const ignoredRepo = join(tmpRoot, 'ignored-repo');
    const sessionRepo = join(tmpRoot, 'session-repo');
    const sessionDirectory = join(sessionRepo, 'src', 'nested');
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(join(ignoredRepo, '.git'), {recursive: true});
      mkdirSync(join(sessionRepo, '.git'), {recursive: true});
      mkdirSync(sessionDirectory, {recursive: true});
      createV2ProjectDatabase(dbPath, {
        sessionId: 'ses_v2_global',
        projectId: 'global',
        sessionDirectory,
        projectWorktree: ignoredRepo,
        projectVcs: 'git',
      });

      const messages = await new OpenCodeAdapter(dbPath, home).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(sessionRepo));
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('falls back to session_v2.directory when project.worktree is root', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v2-root-'));
    const home = join(tmpRoot, 'home');
    const sessionRepo = join(tmpRoot, 'session-repo');
    const sessionDirectory = join(sessionRepo, 'src', 'nested');
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(join(sessionRepo, '.git'), {recursive: true});
      mkdirSync(sessionDirectory, {recursive: true});
      createV2ProjectDatabase(dbPath, {
        sessionId: 'ses_v2_root',
        projectId: 'proj_root',
        sessionDirectory,
        projectWorktree: '/',
        projectVcs: 'git',
      });

      const messages = await new OpenCodeAdapter(dbPath, home).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(sessionRepo));
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('falls back to session_v2.directory when vcs is null and worktree is home', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v2-home-'));
    const home = join(tmpRoot, 'home');
    const sessionRepo = join(tmpRoot, 'session-repo');
    const sessionDirectory = join(sessionRepo, 'src', 'nested');
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(join(sessionRepo, '.git'), {recursive: true});
      mkdirSync(sessionDirectory, {recursive: true});
      createV2ProjectDatabase(dbPath, {
        sessionId: 'ses_v2_home',
        projectId: 'proj_home',
        sessionDirectory,
        projectWorktree: home,
        projectVcs: null,
      });

      const messages = await new OpenCodeAdapter(dbPath, home).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(sessionRepo));
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('resolves v1 session messages through session and project tables', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-v1-project-'));
    const home = join(tmpRoot, 'home');
    const mainRepo = join(tmpRoot, 'main-repo');
    const sessionRepo = join(tmpRoot, 'session-repo');
    const sessionDirectory = join(sessionRepo, 'src');
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(join(mainRepo, '.git'), {recursive: true});
      mkdirSync(join(sessionRepo, '.git'), {recursive: true});
      mkdirSync(sessionDirectory, {recursive: true});
      createV1ProjectDatabase(dbPath, {
        sessionId: 'ses_v1_project',
        projectId: 'proj_main',
        sessionDirectory,
        projectWorktree: mainRepo,
        projectVcs: 'git',
      });

      const messages = await new OpenCodeAdapter(dbPath, home).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(mainRepo));
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('resolves legacy JSON messages from sibling session and project metadata', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-legacy-project-'));
    const home = join(tmpRoot, 'home');
    const storageRoot = join(tmpRoot, 'storage');
    const messagesPath = join(storageRoot, 'message');
    const repo = join(tmpRoot, 'legacy-repo');
    const sessionDirectory = join(repo, 'src');

    try {
      mkdirSync(home, {recursive: true});
      createOpencodeSession(messagesPath);
      mkdirSync(join(repo, '.git'), {recursive: true});
      mkdirSync(sessionDirectory, {recursive: true});
      mkdirSync(join(storageRoot, 'project'), {recursive: true});
      mkdirSync(join(storageRoot, 'session', 'proj_legacy'), {
        recursive: true,
      });
      writeFileSync(
        join(storageRoot, 'project', 'proj_legacy.json'),
        JSON.stringify({
          id: 'proj_legacy',
          worktree: repo,
          vcs: 'git',
        }),
        'utf8',
      );
      writeFileSync(
        join(storageRoot, 'session', 'proj_legacy', 'ses_001.json'),
        JSON.stringify({
          id: 'ses_001',
          projectID: 'proj_legacy',
          directory: sessionDirectory,
        }),
        'utf8',
      );

      const messages = await new OpenCodeAdapter(
        messagesPath,
        home,
      ).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(repo));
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
        {},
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
        {},
      ).fetchMessages();
      expect(messages).toEqual([]);
    } finally {
      rmSync(tmpHome, {recursive: true, force: true});
    }
  });

  it('reads the default opencode.db from XDG_DATA_HOME', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-xdg-db-'));
    const home = join(tmpRoot, 'home');
    const xdgDataHome = join(tmpRoot, 'xdg-data');
    const opencodeDir = join(xdgDataHome, 'opencode');
    const dbPath = join(opencodeDir, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(opencodeDir, {recursive: true});
      createOpencodeSession(
        join(home, '.local/share/opencode/storage/message'),
      );

      const db = new Database(dbPath);
      try {
        createSessionMessageTable(db);
        insertMessageRow(db, 'session_message', 'msg_xdg_db', 'ses_xdg_db', {
          model: {id: 'claude-3-sonnet', providerID: 'anthropic'},
          tokens: {
            input: 10,
            output: 20,
            reasoning: 1,
            cache: {write: 2, read: 3},
          },
          cost: 0.75,
          time: {
            created: 1_700_000_000_000,
            completed: 1_700_000_100_000,
          },
        });
      } finally {
        db.close();
      }

      const messages = await new OpenCodeAdapter(undefined, home, {
        XDG_DATA_HOME: xdgDataHome,
      }).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'msg_xdg_db',
        sessionId: 'ses_xdg_db',
        harness: 'opencode',
        provider: 'anthropic',
        model: 'claude-3-sonnet',
        inputTokens: 10,
        outputTokens: 20,
        reasoningTokens: 1,
        cacheCreationTokens: 2,
        cacheReadTokens: 3,
        cost: 0.75,
      });
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('keeps explicit sourcePath precedence when XDG_DATA_HOME is set', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-explicit-xdg-'));
    const home = join(tmpRoot, 'home');
    const xdgDataHome = join(tmpRoot, 'xdg-data');
    const opencodeDir = join(xdgDataHome, 'opencode');
    const dbPath = join(opencodeDir, 'opencode.db');
    const explicitMessagesPath = join(tmpRoot, 'explicit-messages');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(opencodeDir, {recursive: true});
      const db = new Database(dbPath);
      try {
        createSessionMessageTable(db);
        insertMessageRow(db, 'session_message', 'msg_xdg_ignored', 'ses_xdg', {
          model: {id: 'claude-3-sonnet', providerID: 'anthropic'},
          tokens: {input: 1, output: 2},
        });
      } finally {
        db.close();
      }
      createOpencodeSession(explicitMessagesPath);

      const messages = await new OpenCodeAdapter(explicitMessagesPath, home, {
        XDG_DATA_HOME: xdgDataHome,
      }).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('msg_assistant');
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('falls back to ~/.local/share when XDG_DATA_HOME is unset or blank', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-home-default-'));
    const home = join(tmpRoot, 'home');
    const opencodeDir = join(home, '.local/share/opencode');
    const dbPath = join(opencodeDir, 'opencode.db');

    try {
      mkdirSync(opencodeDir, {recursive: true});
      const db = new Database(dbPath);
      try {
        createV1MessageTable(db);
        insertMessageRow(db, 'message', 'msg_home_default', 'ses_home', {
          role: 'assistant',
          providerID: 'anthropic',
          modelID: 'claude-3-sonnet',
          tokens: {input: 5, output: 6},
        });
      } finally {
        db.close();
      }

      const environments: NodeJS.ProcessEnv[] = [{}, {XDG_DATA_HOME: '   '}];
      for (const env of environments) {
        const messages = await new OpenCodeAdapter(
          undefined,
          home,
          env,
        ).fetchMessages();
        expect(messages).toHaveLength(1);
        expect(messages[0]?.id).toBe('msg_home_default');
      }
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('reads legacy storage/message from XDG_DATA_HOME when the default database is unsupported', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-xdg-json-'));
    const home = join(tmpRoot, 'home');
    const xdgDataHome = join(tmpRoot, 'xdg-data');
    const opencodeDir = join(xdgDataHome, 'opencode');
    const dbPath = join(opencodeDir, 'opencode.db');

    try {
      mkdirSync(home, {recursive: true});
      mkdirSync(opencodeDir, {recursive: true});
      const db = new Database(dbPath);
      try {
        db.run('CREATE TABLE unsupported_meta (id TEXT PRIMARY KEY)');
      } finally {
        db.close();
      }
      createOpencodeSession(join(opencodeDir, 'storage/message'));

      const messages = await new OpenCodeAdapter(undefined, home, {
        XDG_DATA_HOME: xdgDataHome,
      }).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('msg_assistant');
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('prefers V2 rows and reads V1 only for sessions absent from V2', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opencode-mixed-schema-'));
    const dbPath = join(tmpRoot, 'opencode.db');

    try {
      const db = new Database(dbPath);
      try {
        createSessionMessageTable(db);
        createV1MessageTable(db);
        insertMessageRow(
          db,
          'session_message',
          'msg_migrated_v2',
          'ses_migrated',
          {
            model: {id: 'claude-3-sonnet', providerID: 'anthropic'},
            tokens: {
              input: 100,
              output: 50,
              reasoning: 5,
              cache: {write: 2, read: 4},
            },
            cost: 1.25,
          },
        );
        insertMessageRow(
          db,
          'message',
          'msg_migrated_v1_copy',
          'ses_migrated',
          {
            role: 'assistant',
            providerID: 'anthropic',
            modelID: 'claude-3-sonnet',
            tokens: {input: 999, output: 999},
          },
        );
        insertMessageRow(db, 'message', 'msg_v1_only', 'ses_v1_only', {
          role: 'assistant',
          providerID: 'openai',
          modelID: 'gpt-6',
          tokens: {
            input: 12,
            output: 34,
            reasoning: 56,
            cache: {write: 7, read: 8},
          },
          cost: 0.5,
        });
        insertMessageRow(db, 'message', 'msg_v1_user', 'ses_v1_only', {
          role: 'user',
          providerID: 'openai',
          modelID: 'gpt-6',
          tokens: {input: 999, output: 999},
        });
      } finally {
        db.close();
      }

      const messages = await new OpenCodeAdapter(dbPath).fetchMessages();

      expect(messages.map((message) => message.id)).toEqual([
        'msg_migrated_v2',
        'msg_v1_only',
      ]);
      const v2Message = messages.find(
        (message) => message.id === 'msg_migrated_v2',
      );
      const v1Message = messages.find(
        (message) => message.id === 'msg_v1_only',
      );
      expect(v2Message).toMatchObject({
        sessionId: 'ses_migrated',
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 5,
        cacheCreationTokens: 2,
        cacheReadTokens: 4,
        cost: 1.25,
      });
      expect(v1Message).toMatchObject({
        sessionId: 'ses_v1_only',
        harness: 'opencode',
        provider: 'openai',
        model: 'gpt-6',
        inputTokens: 12,
        outputTokens: 34,
        reasoningTokens: 56,
        cacheCreationTokens: 7,
        cacheReadTokens: 8,
        cost: 0.5,
      });
    } finally {
      rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('falls back to storage/message when the message table is missing required columns', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'opencode-malformed-db-'));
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
            time_created INTEGER NOT NULL
          )
        `);
      } finally {
        db.close();
      }

      createOpencodeSession(messagesDir);

      const messages = await new OpenCodeAdapter(
        undefined,
        tmpHome,
        {},
      ).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('msg_assistant');
    } finally {
      rmSync(tmpHome, {recursive: true, force: true});
    }
  });

  it('does not fall back to storage/message when session_message has an empty valid schema', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'opencode-empty-v2-db-'));
    const opencodeDir = join(tmpHome, '.local/share/opencode');
    const dbPath = join(opencodeDir, 'opencode.db');
    const messagesDir = join(opencodeDir, 'storage/message');

    try {
      mkdirSync(opencodeDir, {recursive: true});
      const db = new Database(dbPath);
      try {
        createSessionMessageTable(db);
      } finally {
        db.close();
      }

      createOpencodeSession(messagesDir);

      const messages = await new OpenCodeAdapter(
        undefined,
        tmpHome,
        {},
      ).fetchMessages();
      expect(messages).toEqual([]);
    } finally {
      rmSync(tmpHome, {recursive: true, force: true});
    }
  });
});
