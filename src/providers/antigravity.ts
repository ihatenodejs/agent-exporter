import {createHash} from 'crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'fs';
import {homedir, tmpdir} from 'os';
import {basename, join, parse, resolve} from 'path';
import {pathToFileURL} from 'url';

import {constants, Database} from 'bun:sqlite';
import dayjs from 'dayjs';

import {normalizeAndLogError} from '../core/error-utils';
import {calculateCost} from '../core/pricing';
import {type MessagesProviderAdapter, type UnifiedMessage} from '../core/types';

export const LOCAL_ANTIGRAVITY_PROVIDER = 'Antigravity (Local)';

export interface AntigravityAccountSource {
  readonly provider: string;
  readonly conversationsPath: string;
}

export interface DiscoverAntigravitySourcesOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly t3UserDataDir?: string;
}

type WireValue = number | Uint8Array;

interface WireField {
  readonly number: number;
  readonly wireType: number;
  readonly value: WireValue;
}

interface Usage {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
  readonly identity?: string;
}

interface Invocation {
  readonly usage: Usage;
  readonly timestamp?: number;
  readonly model?: string;
  readonly sourceIndex: number;
  readonly rowIndex: number;
  readonly usageIndex: number;
}

interface T3ProviderInstanceConfig {
  readonly driver?: unknown;
  readonly displayName?: unknown;
}

const decoder = new TextDecoder();

const EFFORT_VARIANT =
  '(?:minimal|low|medium|high|xhigh|max|auto)(?:\\s+effort)?';

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function hasNonEmptyWal(databasePath: string): boolean {
  try {
    return statSync(`${databasePath}-wal`).size > 0;
  } catch {
    return false;
  }
}

function normalizeGenerationModel(
  value: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;

  const withoutEffort = trimmed
    .toLowerCase()
    .replace(new RegExp(`\\s*\\(\\s*${EFFORT_VARIANT}\\s*\\)\\s*$`), '')
    .replace(new RegExp(`\\s*\\[\\s*${EFFORT_VARIANT}\\s*\\]\\s*$`), '')
    .replace(new RegExp(`\\s+${EFFORT_VARIANT}\\s*$`), '')
    .replace(new RegExp(`-${EFFORT_VARIANT}$`), '');
  const normalized = withoutEffort
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  return normalized.length > 0 ? normalized : undefined;
}

function queryConversationRows(database: Database): {
  genRows: {data: Uint8Array}[];
  stepRows: {metadata: Uint8Array}[];
} {
  const tableNames = new Set(
    database
      .query<{name: string}, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((row) => row.name),
  );

  return {
    genRows: tableNames.has('gen_metadata')
      ? database
          .query<{data: Uint8Array}, []>('SELECT data FROM gen_metadata')
          .all()
      : [],
    stepRows: tableNames.has('steps')
      ? database
          .query<{metadata: Uint8Array}, []>(
            'SELECT metadata FROM steps ORDER BY idx',
          )
          .all()
      : [],
  };
}

function isUnavailableDatabase(error: unknown, databasePath: string): boolean {
  if (!existsSync(databasePath)) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'SQLITE_CANTOPEN'
  );
}

function readVarint(
  data: Uint8Array,
  offset: number,
): [number, number] | undefined {
  let value = 0;
  let multiplier = 1;

  for (let index = 0; index < 10; index += 1) {
    const byte = data.at(offset + index);
    if (byte === undefined || (index === 9 && byte > 1)) return undefined;

    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return Number.isSafeInteger(value)
        ? [value, offset + index + 1]
        : undefined;
    }
    multiplier *= 128;
  }

  return undefined;
}

function readFields(data: Uint8Array): WireField[] | undefined {
  const fields: WireField[] = [];
  let offset = 0;

  while (offset < data.length) {
    const tag = readVarint(data, offset);
    if (!tag) return undefined;
    const [rawTag, tagEnd] = tag;
    const number = Math.floor(rawTag / 8);
    const wireType = rawTag % 8;
    if (
      number === 0 ||
      number > 0x1fffffff ||
      wireType === 3 ||
      wireType === 4 ||
      wireType > 5
    )
      return undefined;
    offset = tagEnd;

    if (wireType === 0) {
      const value = readVarint(data, offset);
      if (!value) return undefined;
      fields.push({number, wireType, value: value[0]});
      offset = value[1];
      continue;
    }

    const width = wireType === 1 ? 8 : wireType === 5 ? 4 : undefined;
    if (width !== undefined) {
      if (offset + width > data.length) return undefined;
      fields.push({
        number,
        wireType,
        value: data.slice(offset, offset + width),
      });
      offset += width;
      continue;
    }

    const length = readVarint(data, offset);
    if (!length) return undefined;
    const end = length[1] + length[0];
    if (end > data.length) return undefined;
    fields.push({number, wireType, value: data.slice(length[1], end)});
    offset = end;
  }

  return fields;
}

function bytes(field: WireField | undefined): Uint8Array | undefined {
  return field?.value instanceof Uint8Array ? field.value : undefined;
}

function text(field: WireField | undefined): string | undefined {
  const value = bytes(field);
  if (!value) return undefined;
  const decoded = decoder.decode(value);
  return decoded.length > 0 ? decoded : undefined;
}

function numberValue(field: WireField | undefined): number {
  return typeof field?.value === 'number' ? field.value : 0;
}

function nested(field: WireField | undefined): WireField[] | undefined {
  const value = bytes(field);
  return value ? readFields(value) : undefined;
}

function timestampFrom(fields: readonly WireField[]): number | undefined {
  const seconds = numberValue(fields.find((field) => field.number === 1));
  const nanos = numberValue(fields.find((field) => field.number === 2));
  if (seconds <= 0 || nanos >= 1_000_000_000) return undefined;
  return seconds * 1_000 + Math.floor(nanos / 1_000_000);
}

function parseUsage(data: Uint8Array): Usage | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;

  const totalOutput = numberValue(fields.find((field) => field.number === 3));
  const thinkingOutput = numberValue(
    fields.find((field) => field.number === 9),
  );
  const responseOutput = numberValue(
    fields.find((field) => field.number === 10),
  );
  const identity = [11, 12, 7]
    .map((number) => text(fields.find((field) => field.number === number)))
    .find((value) => value !== undefined);

  return {
    modelId: text(fields.find((field) => field.number === 1)) ?? 'unknown',
    inputTokens: numberValue(fields.find((field) => field.number === 2)),
    outputTokens:
      totalOutput === 0 ? thinkingOutput + responseOutput : totalOutput,
    reasoningTokens: thinkingOutput,
    cacheCreationTokens: numberValue(
      fields.find((field) => field.number === 4),
    ),
    cacheReadTokens: numberValue(fields.find((field) => field.number === 5)),
    identity,
  };
}

function parseStepInvocations(
  data: Uint8Array,
  rowIndex: number,
): Invocation[] | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;
  const timestamp =
    timestampFrom(nested(fields.find((field) => field.number === 8)) ?? []) ??
    timestampFrom(nested(fields.find((field) => field.number === 1)) ?? []);
  const invocations: Invocation[] = [];

  const primary = bytes(fields.find((field) => field.number === 9));
  if (primary) {
    const usage = parseUsage(primary);
    if (usage)
      invocations.push({
        usage,
        timestamp,
        sourceIndex: rowIndex,
        rowIndex,
        usageIndex: 0,
      });
  }

  let usageIndex = invocations.length;
  for (const retry of fields.filter((field) => field.number === 28)) {
    const retryFields = nested(retry);
    const usageBlob = retryFields
      ? bytes(retryFields.find((field) => field.number === 2))
      : undefined;
    if (!usageBlob) continue;
    const usage = parseUsage(usageBlob);
    if (usage)
      invocations.push({
        usage,
        timestamp,
        sourceIndex: rowIndex,
        rowIndex,
        usageIndex: usageIndex++,
      });
  }

  return invocations;
}

function parseChatMetadata(
  data: Uint8Array,
  sourceIndex: number,
  rowIndex: number,
): Invocation[] | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;
  const legacyModelText = text(fields.find((field) => field.number === 19));
  const legacyModel =
    legacyModelText && legacyModelText.trim().length > 0
      ? legacyModelText
      : undefined;
  const model =
    legacyModel ??
    normalizeGenerationModel(text(fields.find((field) => field.number === 21)));
  const timestamp = timestampFrom(
    nested(
      nested(fields.find((field) => field.number === 9))?.find(
        (field) => field.number === 4,
      ),
    ) ?? [],
  );

  const invocations: Invocation[] = [];
  const usageFields = [
    ...fields.filter((field) => field.number === 4),
    ...fields.filter((field) => field.number === 17),
  ];
  for (const [usageIndex, usageField] of usageFields.entries()) {
    const usageBlob = bytes(usageField);
    if (!usageBlob) continue;
    const usage = parseUsage(usageBlob);
    if (usage) {
      invocations.push({
        usage,
        timestamp,
        model,
        sourceIndex,
        rowIndex,
        usageIndex,
      });
    }
  }
  return invocations;
}

function parseGenInvocations(
  data: Uint8Array,
  rowIndex: number,
): Invocation[] | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;
  const invocations: Invocation[] = [];
  for (const field of fields) {
    const wrapper = bytes(field);
    if (!wrapper) continue;
    const parsed = parseChatMetadata(wrapper, rowIndex, rowIndex);
    if (parsed) invocations.push(...parsed);
  }
  return invocations;
}

function isTokenBearing(usage: Usage): boolean {
  return (
    usage.inputTokens !== 0 ||
    usage.outputTokens !== 0 ||
    usage.cacheCreationTokens !== 0 ||
    usage.cacheReadTokens !== 0
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function readT3AntigravityLabels(t3UserDataDir: string): Map<string, string> {
  const labelsByHash = new Map<string, string>();
  const settingsPath = join(t3UserDataDir, 'settings.json');
  if (!existsSync(settingsPath)) return labelsByHash;

  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      providerInstances?: Record<string, T3ProviderInstanceConfig>;
    };
    const instances = parsed.providerInstances;
    if (!instances || typeof instances !== 'object') return labelsByHash;

    for (const [instanceId, config] of Object.entries(instances)) {
      if (config.driver !== 'antigravity') continue;
      const displayName =
        typeof config.displayName === 'string' &&
        config.displayName.trim().length > 0
          ? config.displayName.trim()
          : `Antigravity (${instanceId})`;
      labelsByHash.set(sha256Hex(instanceId), displayName);
    }
  } catch {
    // Ignore unreadable or malformed settings.json; fall back to directory hashes.
  }

  return labelsByHash;
}

/**
 * Discover all Antigravity conversation directories across T3 Code managed
 * instances and standard local `agy` / `agy acp` installations.
 */
export function discoverAntigravitySources(
  options: DiscoverAntigravitySourcesOptions = {},
): AntigravityAccountSource[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const t3CodeHome = env.T3CODE_HOME?.trim();
  const trimmedT3Dir = env.T3_USERDATA_DIR?.trim();
  const t3UserDataDir =
    options.t3UserDataDir ??
    (t3CodeHome && t3CodeHome.length > 0
      ? join(t3CodeHome, 'userdata')
      : trimmedT3Dir && trimmedT3Dir.length > 0
        ? trimmedT3Dir
        : join(home, '.t3', 'userdata'));

  const sources: AntigravityAccountSource[] = [];
  const seenPaths = new Set<string>();

  const addSource = (provider: string, conversationsPath: string): void => {
    const normalized = resolve(conversationsPath);
    if (seenPaths.has(normalized) || !isDirectory(normalized)) return;
    seenPaths.add(normalized);
    sources.push({provider, conversationsPath: normalized});
  };

  // Discover T3 Code instances first so env-inherited paths (e.g. running inside
  // T3 Code with ANTIGRAVITY_APP_DATA_DIR set) retain their account label.
  const labelsByHash = readT3AntigravityLabels(t3UserDataDir);
  const t3ProvidersDir = join(t3UserDataDir, 'providers', 'antigravity');
  if (isDirectory(t3ProvidersDir)) {
    try {
      const instanceHashes = readdirSync(t3ProvidersDir, {withFileTypes: true})
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const hash of instanceHashes) {
        const label =
          labelsByHash.get(hash) ?? `Antigravity (${hash.slice(0, 8)})`;
        addSource(
          label,
          join(t3ProvidersDir, hash, 'antigravity-acp', 'conversations'),
        );
      }
    } catch {
      // Ignore unreadable T3 providers directory.
    }
  }

  const localCandidates = [
    join(home, '.gemini', 'antigravity-cli', 'conversations'),
    join(home, '.gemini', 'antigravity', 'conversations'),
    join(home, '.gemini', 'antigravity-acp', 'conversations'),
    join(home, '.gemini', 'antigravity-ide', 'conversations'),
    join(home, '.gemini', 'antigravity-backup', 'conversations'),
    join(home, '.config', 'antigravity', 'conversations'),
  ];

  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    localCandidates.push(join(appDataDir, 'conversations'));
  }

  for (const dataDir of (env.ANTIGRAVITY_DATA_DIR ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)) {
    const conversationsPath = join(dataDir, 'conversations');
    if (isDirectory(conversationsPath)) {
      localCandidates.push(conversationsPath);
    } else if (!existsSync(conversationsPath)) {
      localCandidates.push(dataDir);
    }
  }

  const geminiHome = env.GEMINI_HOME?.trim();
  if (geminiHome) {
    localCandidates.push(join(geminiHome, 'antigravity-acp', 'conversations'));
  }

  for (const candidate of localCandidates) {
    addSource(LOCAL_ANTIGRAVITY_PROVIDER, candidate);
  }

  return sources;
}

export class AntigravityAdapter implements MessagesProviderAdapter {
  name = 'antigravity' as const;
  dataType = 'messages' as const;
  private readonly sources: readonly AntigravityAccountSource[] | undefined;

  constructor(sourcesOrPath?: string | readonly AntigravityAccountSource[]) {
    if (typeof sourcesOrPath === 'string') {
      this.sources = [
        {
          provider: LOCAL_ANTIGRAVITY_PROVIDER,
          conversationsPath: sourcesOrPath,
        },
      ];
    } else if (sourcesOrPath !== undefined) {
      this.sources = sourcesOrPath;
    }
  }

  protected openDatabase(databasePath: string): Database {
    return new Database(databasePath, {readonly: true});
  }

  protected openImmutableDatabase(databasePath: string): Database {
    return new Database(
      `${pathToFileURL(databasePath).href}?immutable=1`,
      constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
    );
  }

  private readTemporaryWalCopy(databasePath: string): {
    genRows: {data: Uint8Array}[];
    stepRows: {metadata: Uint8Array}[];
  } {
    const tempDir = mkdtempSync(join(tmpdir(), 'antigravity-wal-'));
    const copiedPath = join(tempDir, basename(databasePath));
    let database: Database | undefined;

    try {
      copyFileSync(databasePath, copiedPath);
      chmodSync(copiedPath, 0o600);
      copyFileSync(`${databasePath}-wal`, `${copiedPath}-wal`);
      chmodSync(`${copiedPath}-wal`, 0o600);
      if (existsSync(`${databasePath}-shm`)) {
        copyFileSync(`${databasePath}-shm`, `${copiedPath}-shm`);
        chmodSync(`${copiedPath}-shm`, 0o600);
      }
      database = new Database(copiedPath);
      return queryConversationRows(database);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw Object.assign(
        new Error(
          `Failed to read WAL-mode Antigravity database ${databasePath}: ${message}`,
        ),
        {code: 'ANTIGRAVITY_WAL_READ_FAILED'},
      );
    } finally {
      database?.close();
      rmSync(tempDir, {recursive: true, force: true});
    }
  }

  private readConversationTables(databasePath: string): {
    genRows: {data: Uint8Array}[];
    stepRows: {metadata: Uint8Array}[];
  } {
    let database: Database | undefined;
    try {
      database = this.openDatabase(databasePath);
      return queryConversationRows(database);
    } catch (error: unknown) {
      database?.close();
      database = undefined;
      if (
        !isUnavailableDatabase(error, databasePath) ||
        !existsSync(databasePath)
      ) {
        throw error;
      }
      if (hasNonEmptyWal(databasePath)) {
        return this.readTemporaryWalCopy(databasePath);
      }
      // WAL-mode Antigravity DBs without -wal/-shm sidecars require immutable=1.
      database = this.openImmutableDatabase(databasePath);
      return queryConversationRows(database);
    } finally {
      database?.close();
    }
  }

  fetchMessages(): Promise<UnifiedMessage[]> {
    const sources = this.sources ?? discoverAntigravitySources();
    const messages: UnifiedMessage[] = [];
    const seenIdentities = new Set<string>();

    for (const source of sources) {
      if (!existsSync(source.conversationsPath)) continue;

      let databaseNames: string[];
      try {
        databaseNames = readdirSync(source.conversationsPath, {
          withFileTypes: true,
        })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.db'))
          .map((entry) => entry.name);
      } catch (error: unknown) {
        normalizeAndLogError(
          `to read conversations path ${source.conversationsPath}`,
          error,
        );
        continue;
      }

      for (const databaseName of databaseNames) {
        const databasePath = join(source.conversationsPath, databaseName);
        if (!existsSync(databasePath)) continue;
        const sessionId = parse(databaseName).name;

        try {
          const {genRows, stepRows} = this.readConversationTables(databasePath);

          const genInvocations: Invocation[] = [];
          for (const [rowIndex, row] of genRows.entries()) {
            const parsed = parseGenInvocations(row.data, rowIndex);
            if (!parsed) {
              console.warn(
                `Failed to parse Antigravity metadata in ${databasePath}`,
              );
              continue;
            }
            genInvocations.push(...parsed);
          }

          const modelsByIdentity = new Map<string, string>();
          const modelsByRowIndex = new Map<number, string>();
          const genByIdentity = new Map<string, Invocation>();
          const genByRowAndUsage = new Map<string, Invocation>();
          const genByRow = new Map<number, Invocation>();
          for (const invocation of genInvocations) {
            if (invocation.usage.identity) {
              if (!genByIdentity.has(invocation.usage.identity)) {
                genByIdentity.set(invocation.usage.identity, invocation);
              }
              if (invocation.model) {
                modelsByIdentity.set(
                  invocation.usage.identity,
                  invocation.model,
                );
              }
            }
            if (
              invocation.model &&
              !modelsByRowIndex.has(invocation.rowIndex)
            ) {
              modelsByRowIndex.set(invocation.rowIndex, invocation.model);
            }
            const usageKey = `${invocation.rowIndex}:${invocation.usageIndex}`;
            if (!genByRowAndUsage.has(usageKey)) {
              genByRowAndUsage.set(usageKey, invocation);
            }
            if (!genByRow.has(invocation.rowIndex)) {
              genByRow.set(invocation.rowIndex, invocation);
            }
          }

          const stepInvocations: Invocation[] = [];
          for (const [rowIndex, row] of stepRows.entries()) {
            const parsed = parseStepInvocations(row.metadata, rowIndex);
            if (!parsed) {
              console.warn(
                `Failed to parse Antigravity metadata in ${databasePath}`,
              );
              continue;
            }
            stepInvocations.push(...parsed);
          }

          const pairedGenerations = new Set<Invocation>();
          const resolvedStepInvocations = stepInvocations.map((invocation) => {
            if (!invocation.timestamp || !isTokenBearing(invocation.usage)) {
              return invocation;
            }
            const identity = invocation.usage.identity;
            const exactMatch = genByRowAndUsage.get(
              `${invocation.rowIndex}:${invocation.usageIndex}`,
            );
            const rowMatched = exactMatch ?? genByRow.get(invocation.rowIndex);
            const matched =
              identity !== undefined
                ? (genByIdentity.get(identity) ??
                  (rowMatched?.usage.identity === undefined
                    ? rowMatched
                    : undefined))
                : rowMatched;
            if (!matched) return invocation;

            pairedGenerations.add(matched);
            const matchedIdentity = matched.usage.identity;
            const usage =
              identity === undefined &&
              matched === exactMatch &&
              matchedIdentity !== undefined
                ? {...invocation.usage, identity: matchedIdentity}
                : invocation.usage;
            return {
              ...invocation,
              usage,
              ...(matched.model ? {model: matched.model} : {}),
            };
          });

          const invocations = [
            ...resolvedStepInvocations,
            ...genInvocations.filter(
              (invocation) => !pairedGenerations.has(invocation),
            ),
          ];
          for (const invocation of invocations) {
            const {usage, timestamp} = invocation;
            if (!timestamp || !isTokenBearing(usage)) continue;
            if (usage.identity && seenIdentities.has(usage.identity)) continue;
            if (usage.identity) seenIdentities.add(usage.identity);

            const modelFromIdentity = usage.identity
              ? modelsByIdentity.get(usage.identity)
              : undefined;
            const modelFromRowIndex = !usage.identity
              ? modelsByRowIndex.get(invocation.rowIndex)
              : undefined;
            const model =
              modelFromIdentity ??
              modelFromRowIndex ??
              invocation.model ??
              `antigravity-model-${usage.modelId}`;
            messages.push({
              id:
                usage.identity ??
                `${sessionId}-${invocation.sourceIndex}-${invocation.usageIndex}`,
              sessionId,
              harness: this.name,
              provider: source.provider,
              model,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              reasoningTokens: usage.reasoningTokens,
              cacheCreationTokens: usage.cacheCreationTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cost: calculateCost(
                model,
                usage.inputTokens,
                usage.outputTokens,
                usage.cacheCreationTokens,
                usage.cacheReadTokens,
                'antigravity',
              ),
              timestamp,
              date: dayjs(timestamp).format('YYYY-MM-DD'),
            });
          }
        } catch (error: unknown) {
          if (isUnavailableDatabase(error, databasePath)) continue;
          normalizeAndLogError(
            `to import Antigravity database ${databasePath}`,
            error,
          );
        }
      }
    }

    return Promise.resolve(messages);
  }
}
