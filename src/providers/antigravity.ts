import {createHash} from 'crypto';
import {existsSync, readdirSync, readFileSync} from 'fs';
import {homedir} from 'os';
import {join, parse, resolve} from 'path';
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
  readonly usageIndex: number;
}

interface T3ProviderInstanceConfig {
  readonly driver?: unknown;
  readonly displayName?: unknown;
}

const decoder = new TextDecoder();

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
  sourceIndex: number,
): Invocation[] | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;
  const timestamp =
    timestampFrom(nested(fields.find((field) => field.number === 1)) ?? []) ??
    timestampFrom(nested(fields.find((field) => field.number === 32)) ?? []);
  const invocations: Invocation[] = [];

  const primary = bytes(fields.find((field) => field.number === 9));
  if (primary) {
    const usage = parseUsage(primary);
    if (usage) invocations.push({usage, timestamp, sourceIndex, usageIndex: 0});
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
        sourceIndex,
        usageIndex: usageIndex++,
      });
  }

  return invocations;
}

function parseChatMetadata(
  data: Uint8Array,
  sourceIndex: number,
): Invocation[] | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;
  const model = text(fields.find((field) => field.number === 19));
  const timestamp = timestampFrom(
    nested(
      nested(fields.find((field) => field.number === 9))?.find(
        (field) => field.number === 4,
      ),
    ) ?? [],
  );
  if (!model) return [];

  const invocations: Invocation[] = [];
  const usageFields = [
    ...fields.filter((field) => field.number === 4),
    ...fields.filter((field) => field.number === 17),
  ];
  for (const [usageIndex, usageField] of usageFields.entries()) {
    const usageBlob = bytes(usageField);
    if (!usageBlob) continue;
    const usage = parseUsage(usageBlob);
    if (usage?.identity) {
      invocations.push({usage, timestamp, model, sourceIndex, usageIndex});
    }
  }
  return invocations;
}

function parseGenInvocations(
  data: Uint8Array,
  sourceIndex: number,
): Invocation[] | undefined {
  const fields = readFields(data);
  if (!fields) return undefined;
  const invocations: Invocation[] = [];
  for (const field of fields) {
    const wrapper = bytes(field);
    if (!wrapper) continue;
    const parsed = parseChatMetadata(wrapper, sourceIndex);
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
  const trimmedT3Dir = env.T3_USERDATA_DIR?.trim();
  const t3UserDataDir =
    options.t3UserDataDir ??
    (trimmedT3Dir && trimmedT3Dir.length > 0
      ? trimmedT3Dir
      : join(home, '.t3', 'userdata'));

  const sources: AntigravityAccountSource[] = [];
  const seenPaths = new Set<string>();

  const addSource = (provider: string, conversationsPath: string): void => {
    const normalized = resolve(conversationsPath);
    if (seenPaths.has(normalized) || !existsSync(normalized)) return;
    seenPaths.add(normalized);
    sources.push({provider, conversationsPath: normalized});
  };

  // Discover T3 Code instances first so env-inherited paths (e.g. running inside
  // T3 Code with ANTIGRAVITY_APP_DATA_DIR set) retain their account label.
  const labelsByHash = readT3AntigravityLabels(t3UserDataDir);
  const t3ProvidersDir = join(t3UserDataDir, 'providers', 'antigravity');
  if (existsSync(t3ProvidersDir)) {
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
  ];

  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    localCandidates.push(join(appDataDir, 'conversations'));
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

  private readConversationTables(databasePath: string): {
    genRows: {data: Uint8Array}[];
    stepRows: {metadata: Uint8Array}[];
  } {
    const queryRows = (
      database: Database,
    ): {
      genRows: {data: Uint8Array}[];
      stepRows: {metadata: Uint8Array}[];
    } => ({
      genRows: database
        .query<{data: Uint8Array}, []>('SELECT data FROM gen_metadata')
        .all(),
      stepRows: database
        .query<{metadata: Uint8Array}, []>(
          'SELECT metadata FROM steps ORDER BY idx',
        )
        .all(),
    });

    let database = this.openDatabase(databasePath);
    try {
      return queryRows(database);
    } catch (error: unknown) {
      database.close();
      if (
        !isUnavailableDatabase(error, databasePath) ||
        !existsSync(databasePath)
      ) {
        throw error;
      }
      // WAL-mode Antigravity DBs without -wal/-shm sidecars require immutable=1.
      database = this.openImmutableDatabase(databasePath);
      return queryRows(database);
    } finally {
      database.close();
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
        throw normalizeAndLogError(
          `to read conversations path ${source.conversationsPath}`,
          error,
        );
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

          const modelsByIdentity = new Map(
            genInvocations.flatMap((invocation) =>
              invocation.usage.identity && invocation.model
                ? [[invocation.usage.identity, invocation.model] as const]
                : [],
            ),
          );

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

          for (const invocation of [...stepInvocations, ...genInvocations]) {
            const {usage, timestamp} = invocation;
            if (!timestamp || !isTokenBearing(usage)) continue;
            if (usage.identity && seenIdentities.has(usage.identity)) continue;
            if (usage.identity) seenIdentities.add(usage.identity);

            const model =
              modelsByIdentity.get(usage.identity ?? '') ??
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
