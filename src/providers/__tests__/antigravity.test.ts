import {createHash} from 'crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import {Database} from 'bun:sqlite';
import {describe, expect, it, spyOn} from 'bun:test';
import dayjs from 'dayjs';

import {
  AntigravityAdapter,
  discoverAntigravitySources,
  LOCAL_ANTIGRAVITY_PROVIDER,
} from '../antigravity';

const utf8 = new TextEncoder();

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  do {
    const byte = value & 0x7f;
    value = Math.floor(value / 128);
    bytes.push(value === 0 ? byte : byte | 0x80);
  } while (value !== 0);
  return bytes;
};

const field = (
  number: number,
  value: number | string | Uint8Array,
): number[] => {
  if (typeof value === 'number')
    return [...varint(number << 3), ...varint(value)];
  const bytes = typeof value === 'string' ? utf8.encode(value) : value;
  return [...varint((number << 3) | 2), ...varint(bytes.length), ...bytes];
};

const blob = (...fields: number[][]): Uint8Array =>
  Uint8Array.from(fields.flat());
const timestamp = (seconds: number, nanos = 0): Uint8Array =>
  blob(field(1, seconds), field(2, nanos));

const usage = (options: {
  modelId?: string;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  thinking?: number;
  response?: number;
  responseId?: string;
  providerMessageId?: string;
  messageId?: string;
}): Uint8Array =>
  blob(
    field(1, options.modelId ?? '42'),
    field(2, options.input ?? 0),
    field(3, options.output ?? 0),
    field(4, options.cacheWrite ?? 0),
    field(5, options.cacheRead ?? 0),
    field(9, options.thinking ?? 0),
    field(10, options.response ?? 0),
    ...(options.responseId ? [field(11, options.responseId)] : []),
    ...(options.providerMessageId
      ? [field(12, options.providerMessageId)]
      : []),
    ...(options.messageId ? [field(7, options.messageId)] : []),
  );

const step = (
  createdAt: Uint8Array | undefined,
  primary: Uint8Array,
  retries: Uint8Array[] = [],
  timestampField = 1,
): Uint8Array =>
  blob(
    ...(createdAt ? [field(timestampField, createdAt)] : []),
    field(9, primary),
    ...retries.map((retry) => field(28, blob(field(2, retry)))),
  );

const genMetadata = (
  model: string,
  requestTime: Uint8Array,
  primary: Uint8Array,
  retries: Uint8Array[] = [],
): Uint8Array => {
  const chat = blob(
    field(4, primary),
    ...retries.map((retry) => field(17, retry)),
    field(19, model),
    field(9, blob(field(4, requestTime))),
  );
  return blob(field(2, Uint8Array.from([0xff, 0xff])), field(1, chat));
};

const genMetadataWithDisplay = (
  requestTime: Uint8Array,
  primary: Uint8Array,
  options: {model?: string; displayName?: string},
): Uint8Array => {
  const chat = blob(
    field(4, primary),
    ...(options.model ? [field(19, options.model)] : []),
    ...(options.displayName ? [field(21, options.displayName)] : []),
    field(9, blob(field(4, requestTime))),
  );
  return blob(field(2, Uint8Array.from([0xff, 0xff])), field(1, chat));
};

const createDatabase = (root: string, name: string): Database => {
  const database = new Database(join(root, name));
  database.run('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
  database.run('CREATE TABLE gen_metadata (data BLOB)');
  return database;
};

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

describe('AntigravityAdapter', () => {
  it('normalizes named step usage with every token bucket and joined model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const database = createDatabase(root, 'conversation-123.db');
      const usedAt = 1_710_000_000;
      const invocation = usage({
        input: 10,
        output: 20,
        cacheWrite: 3,
        cacheRead: 5,
        responseId: 'response-1',
      });
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(1, step(timestamp(usedAt), invocation));
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(genMetadata('gemini-3.6-flash', timestamp(usedAt), invocation));
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      const expectedTimestamp = usedAt * 1_000;
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'response-1',
        sessionId: 'conversation-123',
        harness: 'antigravity',
        provider: LOCAL_ANTIGRAVITY_PROVIDER,
        model: 'gemini-3.6-flash',
        inputTokens: 10,
        outputTokens: 20,
        reasoningTokens: 0,
        cacheCreationTokens: 3,
        cacheReadTokens: 5,
        timestamp: expectedTimestamp,
        date: dayjs(expectedTimestamp).format('YYYY-MM-DD'),
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      rmSync(root, {recursive: true, force: true});
      warn.mockRestore();
    }
  });

  it('uses thinking plus response when total output is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'split.db');
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(
            timestamp(1_710_000_000),
            usage({thinking: 7, response: 11, messageId: 'split'}),
            [usage({input: 2, output: 3, messageId: 'retry'})],
          ),
        );
      database.close();
      const messages = await new AntigravityAdapter(root).fetchMessages();

      expect(messages).toHaveLength(2);
      expect(
        messages.find((message) => message.id === 'split')?.outputTokens,
      ).toBe(18);
      expect(
        messages.find((message) => message.id === 'split')?.reasoningTokens,
      ).toBe(7);
      expect(
        messages.find((message) => message.id === 'retry')?.outputTokens,
      ).toBe(3);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('suppresses gen metadata duplicates while retaining gen-only invocations', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'dedupe.db');
      const usedAt = 1_710_000_000;
      const duplicate = usage({input: 2, output: 3, responseId: 'duplicate'});
      const retained = usage({
        input: 5,
        output: 8,
        providerMessageId: 'gen-only',
      });
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(1, step(timestamp(usedAt), duplicate));
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(genMetadata('named-model', timestamp(usedAt), duplicate));
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(genMetadata('retained-model', timestamp(usedAt), retained));
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(2);
      expect(messages.map((message) => message.id).sort()).toEqual([
        'duplicate',
        'gen-only',
      ]);
      expect(
        messages.find((message) => message.id === 'duplicate')?.model,
      ).toBe('named-model');
      expect(messages.find((message) => message.id === 'gen-only')?.model).toBe(
        'retained-model',
      );
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('returns no messages when the conversations directory is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      rmSync(root, {recursive: true, force: true});

      expect(await new AntigravityAdapter(root).fetchMessages()).toEqual([]);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('skips malformed, zero-token, untimestamped, and unrelated-table rows without losing another database', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const invalid = createDatabase(root, 'invalid.db');
      invalid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(1, Uint8Array.from([0x09]));
      invalid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(2, step(timestamp(1_710_000_000), usage({messageId: 'zero'})));
      invalid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(3, step(undefined, usage({input: 1, messageId: 'untimestamped'})));
      invalid.close();
      new Database(join(root, 'unreadable.db')).close();
      const valid = createDatabase(root, 'valid.db');
      valid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(timestamp(1_710_000_000), usage({input: 1, messageId: 'valid'})),
        );
      valid.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('valid');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `Failed to parse Antigravity metadata in ${join(root, 'invalid.db')}`,
      );
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('logs a real import failure for a corrupt database while syncing others', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    const corruptPath = join(root, 'corrupt.db');
    try {
      writeFileSync(corruptPath, 'not a sqlite database');
      const valid = createDatabase(root, 'valid.db');
      valid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(timestamp(1_710_000_000), usage({input: 1, messageId: 'valid'})),
        );
      valid.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('valid');
      expect(error).toHaveBeenCalledWith(
        `Failed to import Antigravity database ${corruptPath}:`,
        expect.any(String),
      );
    } finally {
      error.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('silently skips a database removed after discovery and syncs others', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    const vanishedPath = join(root, 'vanished.db');
    try {
      new Database(vanishedPath).close();
      const valid = createDatabase(root, 'valid.db');
      valid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(timestamp(1_710_000_000), usage({input: 1, messageId: 'valid'})),
        );
      valid.close();

      class DeletingAdapter extends AntigravityAdapter {
        protected override openDatabase(databasePath: string): Database {
          if (databasePath === vanishedPath) {
            rmSync(databasePath);
          }
          return super.openDatabase(databasePath);
        }
      }

      const messages = await new DeletingAdapter(root).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('valid');
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('falls back to immutable mode when readonly open fails with SQLITE_CANTOPEN and skips if immutable also fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    const walPath = join(root, 'wal-fallback.db');
    const unavailablePath = join(root, 'unavailable.db');
    try {
      const walDb = createDatabase(root, 'wal-fallback.db');
      walDb
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(
            timestamp(1_710_000_000),
            usage({input: 4, messageId: 'wal-msg'}),
          ),
        );
      walDb.close();

      createDatabase(root, 'unavailable.db').close();

      class FallbackTestAdapter extends AntigravityAdapter {
        protected override openDatabase(databasePath: string): Database {
          if (databasePath === walPath || databasePath === unavailablePath) {
            const db = super.openDatabase(databasePath);
            // Simulate SQLITE_CANTOPEN on first query
            return {
              query: () => {
                throw Object.assign(new Error('unable to open database file'), {
                  code: 'SQLITE_CANTOPEN',
                });
              },
              close: () => db.close(),
            } as unknown as Database;
          }
          return super.openDatabase(databasePath);
        }

        protected override openImmutableDatabase(
          databasePath: string,
        ): Database {
          if (databasePath === unavailablePath) {
            throw Object.assign(new Error('unable to open database file'), {
              code: 'SQLITE_CANTOPEN',
            });
          }
          return super.openImmutableDatabase(databasePath);
        }
      }

      const messages = await new FallbackTestAdapter(root).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('wal-msg');
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('reads a step-only database using field-8 timestamps and numeric model fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const database = new Database(join(root, 'step-only.db'));
      database.run('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
      const usedAt = 1_710_000_000;
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(
            timestamp(usedAt),
            usage({input: 10, output: 20, messageId: 'step-only'}),
            [],
            8,
          ),
        );
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'step-only',
        model: 'antigravity-model-42',
        inputTokens: 10,
        outputTokens: 20,
        timestamp: usedAt * 1_000,
      });
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('prefers field-8 step timestamps over field-1 timestamps', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'step-timestamps.db');
      const usedAt = 1_710_000_000;
      const preferredAt = 1_720_000_000;
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          blob(
            field(1, timestamp(usedAt)),
            field(8, timestamp(preferredAt)),
            field(9, usage({input: 3, messageId: 'field-8'})),
          ),
        );
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.timestamp).toBe(preferredAt * 1_000);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('ignores databases without conversation tables without logging warnings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const database = new Database(join(root, 'unrelated.db'));
      database.run('CREATE TABLE metadata (id INTEGER)');
      database.close();

      expect(await new AntigravityAdapter(root).fetchMessages()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('resolves generation models from field 21 and keeps numeric fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'models.db');
      const usedAt = 1_710_000_000;
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(
          genMetadataWithDisplay(
            timestamp(usedAt),
            usage({input: 1, responseId: 'display-name'}),
            {displayName: 'Gemini 3.6 Flash (High)'},
          ),
        );
      database.prepare('INSERT INTO gen_metadata VALUES (?)').run(
        genMetadataWithDisplay(
          timestamp(usedAt),
          usage({input: 2, responseId: 'field-19'}),
          {
            model: 'gemini-3.8-flash',
            displayName: 'Gemini 4 Hydrogen (High)',
          },
        ),
      );
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(
          genMetadataWithDisplay(
            timestamp(usedAt),
            usage({input: 3, responseId: 'no-model', modelId: '77'}),
            {},
          ),
        );
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(3);
      expect(
        messages.find((message) => message.id === 'display-name')?.model,
      ).toBe('gemini-3.6-flash');
      expect(messages.find((message) => message.id === 'field-19')?.model).toBe(
        'gemini-3.8-flash',
      );
      expect(messages.find((message) => message.id === 'no-model')?.model).toBe(
        'antigravity-model-77',
      );
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('pairs an identity-less step with its generation by row index', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'row-paired.db');
      const usedAt = 1_710_000_000;
      const sharedUsage = usage({
        input: 5,
        output: 6,
        modelId: '77',
      });
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(1, step(timestamp(usedAt), sharedUsage, [], 8));
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(
          genMetadataWithDisplay(
            timestamp(usedAt),
            usage({input: 5, output: 6, modelId: '77', responseId: 'row-pair'}),
            {displayName: 'Gemini 4 Hydrogen'},
          ),
        );
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'row-pair',
        model: 'gemini-4-hydrogen',
        inputTokens: 5,
        outputTokens: 6,
      });
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('pairs identity-less step and generation rows by row and usage index', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'no-ids.db');
      const usedAt = 1_710_000_000;
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(
            timestamp(usedAt),
            usage({input: 4, output: 2, modelId: '77'}),
            [],
            8,
          ),
        );
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(
          genMetadataWithDisplay(
            timestamp(usedAt),
            usage({input: 4, output: 2, modelId: '77'}),
            {displayName: 'Gemini 3.6 Flash'},
          ),
        );
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'no-ids-0-0',
        model: 'gemini-3.6-flash',
        inputTokens: 4,
        outputTokens: 2,
      });
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('keeps a generation when its identity-paired step has no timestamp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'untimed-step.db');
      const usedAt = 1_710_000_000;
      const sharedUsage = usage({
        input: 2,
        output: 3,
        responseId: 'untimed-partner',
      });
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(1, step(undefined, sharedUsage));
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(genMetadata('gemini-3.6-flash', timestamp(usedAt), sharedUsage));
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'untimed-partner',
        model: 'gemini-3.6-flash',
        inputTokens: 2,
        outputTokens: 3,
        timestamp: usedAt * 1_000,
      });
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('keeps retry usage when a step reuses its generation row', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    try {
      const database = createDatabase(root, 'retry-pair.db');
      const usedAt = 1_710_000_000;
      const primaryUsage = usage({
        input: 1,
        output: 1,
        responseId: 'primary-response',
      });
      const retryUsage = usage({input: 2, output: 3});
      database
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(8, step(timestamp(usedAt), primaryUsage, [retryUsage], 8));
      database
        .prepare('INSERT INTO gen_metadata VALUES (?)')
        .run(genMetadata('gemini-3.6-flash', timestamp(usedAt), primaryUsage));
      database.close();

      const messages = await new AntigravityAdapter(root).fetchMessages();
      expect(messages).toHaveLength(2);
      expect(
        messages.find((message) => message.id === 'primary-response'),
      ).toMatchObject({
        model: 'gemini-3.6-flash',
        inputTokens: 1,
        outputTokens: 1,
      });
      expect(
        messages.find((message) => message.id !== 'primary-response'),
      ).toMatchObject({
        inputTokens: 2,
        outputTokens: 3,
      });
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('reads usage from a non-empty WAL sidecar without shm by copying it to a temporary directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    const sourceDir = join(root, 'source');
    mkdirSync(sourceDir);
    const sourcePath = join(sourceDir, 'wal.db');
    const walPath = join(root, 'wal-copy.db');
    const walDb = new Database(sourcePath);
    try {
      walDb.prepare('PRAGMA journal_mode = WAL').get();
      walDb.prepare('PRAGMA wal_autocheckpoint = 0').get();
      walDb.run('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
      walDb
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(
            timestamp(1_710_000_000),
            usage({input: 4, messageId: 'wal-copied-msg'}),
            [],
            8,
          ),
        );
      expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);
      copyFileSync(sourcePath, walPath);
      copyFileSync(`${sourcePath}-wal`, `${walPath}-wal`);
      expect(existsSync(`${walPath}-shm`)).toBe(false);

      class WalCopyAdapter extends AntigravityAdapter {
        protected override openDatabase(databasePath: string): Database {
          if (databasePath === walPath) {
            const db = super.openDatabase(databasePath);
            return {
              query: () => {
                throw Object.assign(new Error('unable to open database file'), {
                  code: 'SQLITE_CANTOPEN',
                });
              },
              close: () => db.close(),
            } as unknown as Database;
          }
          return super.openDatabase(databasePath);
        }

        protected override openImmutableDatabase(
          databasePath: string,
        ): Database {
          if (databasePath === walPath) {
            throw new Error('immutable read must not ignore a non-empty WAL');
          }
          return super.openImmutableDatabase(databasePath);
        }
      }

      const messages = await new WalCopyAdapter(root).fetchMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.id).toBe('wal-copied-msg');
      expect(error).not.toHaveBeenCalled();
    } finally {
      walDb.close();
      error.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('logs and isolates an unreadable source while syncing healthy accounts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-adapter-'));
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const validRoot = join(root, 'valid');
      mkdirSync(validRoot);
      const valid = createDatabase(validRoot, 'valid.db');
      valid
        .prepare('INSERT INTO steps VALUES (?, ?)')
        .run(
          1,
          step(
            timestamp(1_710_000_000),
            usage({input: 1, messageId: 'healthy'}),
            [],
            8,
          ),
        );
      valid.close();
      const brokenPath = join(root, 'not-a-directory');
      writeFileSync(brokenPath, 'not a directory');

      const messages = await new AntigravityAdapter([
        {provider: 'Broken', conversationsPath: brokenPath},
        {provider: 'Healthy', conversationsPath: validRoot},
      ]).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: 'healthy',
        provider: 'Healthy',
      });
      expect(error).toHaveBeenCalledWith(
        `Failed to read conversations path ${brokenPath}:`,
        expect.any(String),
      );
    } finally {
      error.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('discovers T3CODE_HOME userdata before T3_USERDATA_DIR and default userdata', () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-t3code-'));
    try {
      const home = join(root, 'home');
      const t3CodeHome = join(root, 't3code-home');
      const explicitUserData = join(root, 'explicit-userdata');
      const hash = sha256('antigravity');
      const t3CodeConversations = join(
        t3CodeHome,
        'userdata',
        'providers',
        'antigravity',
        hash,
        'antigravity-acp',
        'conversations',
      );
      const explicitConversations = join(
        explicitUserData,
        'providers',
        'antigravity',
        sha256('explicit'),
        'antigravity-acp',
        'conversations',
      );
      const defaultConversations = join(
        home,
        '.t3',
        'userdata',
        'providers',
        'antigravity',
        sha256('default'),
        'antigravity-acp',
        'conversations',
      );
      mkdirSync(t3CodeConversations, {recursive: true});
      mkdirSync(explicitConversations, {recursive: true});
      mkdirSync(defaultConversations, {recursive: true});

      const sources = discoverAntigravitySources({
        homeDir: home,
        env: {
          T3CODE_HOME: t3CodeHome,
          T3_USERDATA_DIR: explicitUserData,
        },
      });

      expect(sources.map((source) => source.conversationsPath)).toEqual([
        t3CodeConversations,
      ]);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('discovers additional local roots and deduplicated ANTIGRAVITY_DATA_DIR entries', () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-roots-'));
    try {
      const home = join(root, 'home');
      const dataRoot = join(root, 'data-root');
      const directConversations = join(root, 'direct', 'conversations');
      const localPaths = [
        join(home, '.gemini', 'antigravity-ide', 'conversations'),
        join(home, '.gemini', 'antigravity-backup', 'conversations'),
        join(home, '.config', 'antigravity', 'conversations'),
      ];
      for (const path of localPaths) mkdirSync(path, {recursive: true});
      mkdirSync(join(dataRoot, 'conversations'), {recursive: true});
      mkdirSync(directConversations, {recursive: true});

      const sources = discoverAntigravitySources({
        homeDir: home,
        env: {
          ANTIGRAVITY_DATA_DIR: [
            dataRoot,
            dataRoot,
            directConversations,
            directConversations,
          ].join(', '),
        },
      });

      expect(sources.map((source) => source.conversationsPath)).toEqual([
        ...localPaths,
        join(dataRoot, 'conversations'),
        directConversations,
      ]);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('ignores regular files where conversation directories are expected', () => {
    const root = mkdtempSync(join(tmpdir(), 'antigravity-files-'));
    try {
      const home = join(root, 'home');
      const fileRoot = join(home, '.gemini', 'antigravity-ide');
      mkdirSync(fileRoot, {recursive: true});
      writeFileSync(join(fileRoot, 'conversations'), 'regular file');
      const validRoot = join(
        home,
        '.gemini',
        'antigravity-backup',
        'conversations',
      );
      mkdirSync(validRoot, {recursive: true});
      const dataFileRoot = join(root, 'data-file');
      mkdirSync(dataFileRoot);
      writeFileSync(join(dataFileRoot, 'conversations'), 'regular file');

      const sources = discoverAntigravitySources({
        homeDir: home,
        env: {ANTIGRAVITY_DATA_DIR: join(dataFileRoot, 'conversations')},
      });

      expect(sources.map((source) => source.conversationsPath)).toEqual([
        validRoot,
      ]);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('discovers T3 Code multi-account instances and standard local agy installations', async () => {
    const home = mkdtempSync(join(tmpdir(), 'antigravity-multi-'));
    try {
      const t3Dir = join(home, '.t3', 'userdata');
      const acc1Hash = sha256('antigravity');
      const acc2Hash = sha256('antigravity_antigravity_2');
      const unconfiguredHash = 'deadbeef12345678';

      const acc1Conv = join(
        t3Dir,
        'providers',
        'antigravity',
        acc1Hash,
        'antigravity-acp',
        'conversations',
      );
      const acc2Conv = join(
        t3Dir,
        'providers',
        'antigravity',
        acc2Hash,
        'antigravity-acp',
        'conversations',
      );
      const unconfiguredConv = join(
        t3Dir,
        'providers',
        'antigravity',
        unconfiguredHash,
        'antigravity-acp',
        'conversations',
      );
      const localConv = join(home, '.gemini', 'antigravity', 'conversations');

      mkdirSync(acc1Conv, {recursive: true});
      mkdirSync(acc2Conv, {recursive: true});
      mkdirSync(unconfiguredConv, {recursive: true});
      mkdirSync(localConv, {recursive: true});

      writeFileSync(
        join(t3Dir, 'settings.json'),
        JSON.stringify({
          providerInstances: {
            antigravity: {
              driver: 'antigravity',
              displayName: 'Antigravity (one@example.com)',
            },
            antigravity_antigravity_2: {
              driver: 'antigravity',
              displayName: 'Antigravity (two@example.com)',
            },
            opencode: {
              driver: 'opencode',
              displayName: 'OpenCode',
            },
          },
        }),
      );

      const usedAt = 1_710_000_000;
      const writeMsg = (dir: string, id: string, model: string): void => {
        const db = createDatabase(dir, `${id}.db`);
        const inv = usage({input: 10, output: 5, responseId: id});
        db.prepare('INSERT INTO steps VALUES (?, ?)').run(
          1,
          step(timestamp(usedAt), inv),
        );
        db.prepare('INSERT INTO gen_metadata VALUES (?)').run(
          genMetadata(model, timestamp(usedAt), inv),
        );
        db.close();
      };

      writeMsg(acc1Conv, 'msg-acc1', 'gemini-4-hydrogen');
      writeMsg(acc2Conv, 'msg-acc2', 'gemini-4-hydrogen');
      writeMsg(unconfiguredConv, 'msg-unconfigured', 'gemini-4-hydrogen');
      writeMsg(localConv, 'msg-local', 'gemini-3.8-flash');

      // Also verify that env vars pointing to an already-discovered T3 path don't duplicate it.
      const sources = discoverAntigravitySources({
        homeDir: home,
        env: {
          ANTIGRAVITY_APP_DATA_DIR: join(
            t3Dir,
            'providers',
            'antigravity',
            acc1Hash,
            'antigravity-acp',
          ),
        },
      });

      expect(sources.map((s) => s.provider).sort()).toEqual([
        'Antigravity (Local)',
        'Antigravity (deadbeef)',
        'Antigravity (one@example.com)',
        'Antigravity (two@example.com)',
      ]);

      const messages = await new AntigravityAdapter(sources).fetchMessages();
      expect(messages).toHaveLength(4);
      expect(messages.every((m) => m.harness === 'antigravity')).toBe(true);
      expect(messages.find((m) => m.id === 'msg-acc1')?.provider).toBe(
        'Antigravity (one@example.com)',
      );
      expect(messages.find((m) => m.id === 'msg-acc2')?.provider).toBe(
        'Antigravity (two@example.com)',
      );
      expect(messages.find((m) => m.id === 'msg-unconfigured')?.provider).toBe(
        'Antigravity (deadbeef)',
      );
      expect(messages.find((m) => m.id === 'msg-local')?.provider).toBe(
        LOCAL_ANTIGRAVITY_PROVIDER,
      );
    } finally {
      rmSync(home, {recursive: true, force: true});
    }
  });
});
