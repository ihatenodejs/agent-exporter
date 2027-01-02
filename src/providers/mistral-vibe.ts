import {existsSync, readdirSync, readFileSync, statSync} from 'fs';
import {homedir} from 'os';
import {join, resolve} from 'path';

import dayjs from 'dayjs';

import {normalizeAndLogError} from '../core/error-utils';
import {calculateCost} from '../core/pricing';
import {type MessagesProviderAdapter, type UnifiedMessage} from '../core/types';

export const MISTRAL_VIBE_PROVIDER = 'Mistral Vibe';

export interface MistralVibeSource {
  readonly provider: string;
  readonly sessionsPath: string;
}

export interface DiscoverMistralVibeSourcesOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

interface VibeUsage {
  readonly input_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly cached_input_tokens?: unknown;
  readonly cache_write_tokens?: unknown;
  readonly reasoning_tokens?: unknown;
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly cachedInputTokens?: unknown;
  readonly cacheWriteTokens?: unknown;
  readonly reasoningTokens?: unknown;
}

interface VibeMeta {
  readonly session_id?: unknown;
  readonly start_time?: unknown;
  readonly end_time?: unknown;
  readonly config?: {
    readonly active_model?: unknown;
    readonly model_name?: unknown;
  } | null;
}

interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
}

interface ParsedActionUsage extends TokenUsage {
  readonly actionId: string;
}

export interface MistralVibeAdapterOptions {
  readonly env?: NodeJS.ProcessEnv;
}

const CONFIG_MODEL_SECTIONS: Readonly<Record<string, true | undefined>> = {
  '': true,
  default: true,
  defaults: true,
  general: true,
  llm: true,
  model: true,
  models: true,
  session: true,
  vibe: true,
  agent: true,
};

const CONFIG_MODEL_KEY_PRIORITY: Readonly<Record<string, number | undefined>> =
  {
    default_model: 0,
    active_model: 1,
    model_name: 2,
    model: 3,
  };

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function findStateFile(
  sessionDir: string,
  fileName: string,
): string | undefined {
  const preferredCandidates = [
    join(sessionDir, fileName),
    join(sessionDir, 'current', fileName),
    join(sessionDir, 'current-generation', fileName),
    join(sessionDir, 'generations', 'current', fileName),
  ];
  for (const candidate of preferredCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  const visit = (dir: string, depth: number): string | undefined => {
    if (depth <= 0) return undefined;
    let directoryNames: string[];
    try {
      directoryNames = readdirSync(dir, {withFileTypes: true})
        .filter(
          (entry) =>
            entry.isDirectory() &&
            entry.name !== 'journal' &&
            !entry.name.startsWith('.'),
        )
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      return undefined;
    }
    for (const directoryName of directoryNames) {
      const candidate = join(dir, directoryName, fileName);
      if (existsSync(candidate)) return candidate;
    }
    for (const directoryName of directoryNames) {
      const candidate = visit(join(dir, directoryName), depth - 1);
      if (candidate) return candidate;
    }
    return undefined;
  };

  return visit(sessionDir, 2);
}

function normalizeUsage(usage: VibeUsage): TokenUsage | undefined {
  const rawInput = toNonNegativeInt(usage.input_tokens ?? usage.inputTokens);
  const cacheReadTokens = toNonNegativeInt(
    usage.cached_input_tokens ?? usage.cachedInputTokens,
  );
  const cacheCreationTokens = toNonNegativeInt(
    usage.cache_write_tokens ?? usage.cacheWriteTokens,
  );
  const inputTokens = Math.max(
    0,
    rawInput - cacheReadTokens - cacheCreationTokens,
  );
  const outputTokens = toNonNegativeInt(
    usage.output_tokens ?? usage.outputTokens,
  );
  const reasoningTokens = toNonNegativeInt(
    usage.reasoning_tokens ?? usage.reasoningTokens,
  );

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0 &&
    cacheCreationTokens === 0 &&
    cacheReadTokens === 0
  ) {
    return undefined;
  }

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationTokens,
    cacheReadTokens,
  };
}

function readVibeConfigDefaultModel(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const vibeHome = env.VIBE_HOME?.trim();
  if (!vibeHome) return undefined;

  const configPath = join(vibeHome, 'config.toml');
  if (!existsSync(configPath)) return undefined;

  let content: string;
  try {
    content = readFileSync(configPath, 'utf8');
  } catch {
    return undefined;
  }

  let section = '';
  let best: {priority: number; value: string} | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase();
      continue;
    }

    const pairMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!pairMatch) continue;
    const key = pairMatch[1].toLowerCase();
    const priority = CONFIG_MODEL_KEY_PRIORITY[key];
    if (priority === undefined) continue;
    if (key === 'model' && !CONFIG_MODEL_SECTIONS[section]) continue;

    const rawValue = pairMatch[2].trim();
    const quote = rawValue[0];
    const value =
      (quote === '"' || quote === "'") &&
      rawValue.length >= 2 &&
      rawValue.endsWith(quote)
        ? rawValue.slice(1, -1)
        : rawValue;
    const trimmedValue = value.trim();
    if (!trimmedValue) continue;

    if (!best || priority < best.priority) {
      best = {priority, value: trimmedValue};
    }
  }

  return best?.value;
}

function parseRuntimeStateModel(sessionDir: string): string | undefined {
  const statePath = findStateFile(sessionDir, 'runtime-state.json');
  const state = statePath ? readJsonObject(statePath) : undefined;
  const metadata = state?.session_metadata;
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    return undefined;
  }

  const activeModel = (metadata as Record<string, unknown>).active_model;
  return typeof activeModel === 'string' && activeModel.trim().length > 0
    ? activeModel.trim()
    : undefined;
}

function parseProjectionTokenUsage(sessionDir: string): TokenUsage | undefined {
  const statePath = findStateFile(sessionDir, 'projection-state.json');
  const state = statePath ? readJsonObject(statePath) : undefined;
  const session = state?.session;
  if (
    typeof session !== 'object' ||
    session === null ||
    Array.isArray(session)
  ) {
    return undefined;
  }

  const tokenUsage = (session as Record<string, unknown>).tokenUsage;
  if (
    typeof tokenUsage !== 'object' ||
    tokenUsage === null ||
    Array.isArray(tokenUsage)
  ) {
    return undefined;
  }

  return normalizeUsage(tokenUsage);
}

function toNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function extractActionIdFromEntryId(entryId: unknown): string | undefined {
  if (typeof entryId !== 'string') return undefined;
  if (entryId.startsWith('assistant-')) {
    return entryId.slice('assistant-'.length);
  }
  if (entryId.startsWith('reasoning-')) {
    const withoutPrefix = entryId.slice('reasoning-'.length);
    const lastDash = withoutPrefix.lastIndexOf('-');
    return lastDash > 0 ? withoutPrefix.slice(0, lastDash) : withoutPrefix;
  }
  return undefined;
}

function parseSessionMeta(sessionDir: string): {
  sessionId?: string;
  model?: string;
  fallbackTimestamp?: number;
} {
  const metaPath = join(sessionDir, 'meta.json');
  if (!existsSync(metaPath)) return {};

  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as VibeMeta;
    const sessionId =
      typeof parsed.session_id === 'string' && parsed.session_id.trim()
        ? parsed.session_id.trim()
        : undefined;
    const config =
      typeof parsed.config === 'object' && parsed.config !== null
        ? parsed.config
        : undefined;
    const activeModel =
      typeof config?.active_model === 'string' && config.active_model.trim()
        ? config.active_model.trim()
        : undefined;
    const modelName =
      typeof config?.model_name === 'string' && config.model_name.trim()
        ? config.model_name.trim()
        : undefined;
    const fallbackTimestamp =
      parseTimestampMs(parsed.end_time) ?? parseTimestampMs(parsed.start_time);

    return {
      sessionId,
      model: activeModel ?? modelName,
      fallbackTimestamp,
    };
  } catch {
    return {};
  }
}

function parseJournalFiles(journalDir: string): {
  actions: ParsedActionUsage[];
  timestampsByActionId: Map<string, number>;
} {
  const actions: ParsedActionUsage[] = [];
  const timestampsByActionId = new Map<string, number>();

  if (!existsSync(journalDir)) {
    return {actions, timestampsByActionId};
  }

  const journalFiles = readdirSync(journalDir, {withFileTypes: true})
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort();

  for (const fileName of journalFiles) {
    const filePath = join(journalDir, fileName);
    const content = readFileSync(filePath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let record: Record<string, unknown>;
      try {
        record = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const payload =
        typeof record.payload === 'object' && record.payload !== null
          ? (record.payload as Record<string, unknown>)
          : undefined;
      if (!payload) continue;

      if (record.type === 'action_result') {
        const actionId =
          typeof payload.action_id === 'string' && payload.action_id.trim()
            ? payload.action_id.trim()
            : undefined;
        const outerResult =
          typeof payload.result === 'object' && payload.result !== null
            ? (payload.result as Record<string, unknown>)
            : undefined;
        const innerResult =
          typeof outerResult?.result === 'object' && outerResult.result !== null
            ? (outerResult.result as Record<string, unknown>)
            : undefined;
        const usage =
          typeof innerResult?.usage === 'object' && innerResult.usage !== null
            ? (innerResult.usage as VibeUsage)
            : undefined;

        if (!actionId || !usage) continue;

        const normalized = normalizeUsage(usage);
        if (!normalized) continue;

        actions.push({actionId, ...normalized});
      } else if (record.type === 'projection_delta') {
        const deltas = Array.isArray(payload.delta) ? payload.delta : [];
        for (const delta of deltas) {
          if (typeof delta !== 'object' || delta === null) continue;
          const entry = (delta as Record<string, unknown>).entry;
          if (typeof entry !== 'object' || entry === null) continue;
          const entryRecord = entry as Record<string, unknown>;
          const actionId = extractActionIdFromEntryId(entryRecord.id);
          const createdAt = parseTimestampMs(entryRecord.createdAt);
          if (
            actionId &&
            createdAt !== undefined &&
            !timestampsByActionId.has(actionId)
          ) {
            timestampsByActionId.set(actionId, createdAt);
          }
        }
      }
    }
  }

  return {actions, timestampsByActionId};
}

function latestActionTimestamp(
  actions: readonly ParsedActionUsage[],
  timestampsByActionId: ReadonlyMap<string, number>,
): number | undefined {
  let latest: number | undefined;
  for (const action of actions) {
    const timestamp = timestampsByActionId.get(action.actionId);
    if (
      timestamp !== undefined &&
      (latest === undefined || timestamp > latest)
    ) {
      latest = timestamp;
    }
  }
  if (latest !== undefined) return latest;

  for (const timestamp of timestampsByActionId.values()) {
    if (latest === undefined || timestamp > latest) latest = timestamp;
  }
  return latest;
}

/**
 * Discover Mistral Vibe unified session directories across `VIBE_HOME` and
 * the default `~/.vibe/logs/session/unified` location (shared by `vibe` CLI
 * and T3 Code's `vibe-acp`).
 */
export function discoverMistralVibeSources(
  options: DiscoverMistralVibeSourcesOptions = {},
): MistralVibeSource[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const candidates: string[] = [];

  const vibeHome = env.VIBE_HOME?.trim();
  if (vibeHome) {
    candidates.push(join(vibeHome, 'logs', 'session', 'unified'));
  }
  candidates.push(join(home, '.vibe', 'logs', 'session', 'unified'));

  const sources: MistralVibeSource[] = [];
  const seenPaths = new Set<string>();

  for (const candidate of candidates) {
    const normalized = resolve(candidate);
    if (seenPaths.has(normalized) || !isDirectory(normalized)) continue;
    seenPaths.add(normalized);
    sources.push({
      provider: MISTRAL_VIBE_PROVIDER,
      sessionsPath: normalized,
    });
  }

  return sources;
}

export class MistralVibeAdapter implements MessagesProviderAdapter {
  name = 'mistral-vibe' as const;
  dataType = 'messages' as const;
  private readonly sources: readonly MistralVibeSource[] | undefined;
  private readonly options: MistralVibeAdapterOptions;

  constructor(
    sourcesOrPath?: string | readonly MistralVibeSource[],
    options: MistralVibeAdapterOptions = {},
  ) {
    this.options = options;
    if (typeof sourcesOrPath === 'string') {
      this.sources = [
        {
          provider: MISTRAL_VIBE_PROVIDER,
          sessionsPath: sourcesOrPath,
        },
      ];
    } else if (sourcesOrPath !== undefined) {
      this.sources = sourcesOrPath;
    }
  }

  fetchMessages(): Promise<UnifiedMessage[]> {
    const sources = this.sources ?? discoverMistralVibeSources();
    const messages: UnifiedMessage[] = [];
    const seenActionIds = new Set<string>();
    const seenSessionUsageIds = new Set<string>();
    const env = this.options.env ?? process.env;
    let configModel: string | undefined;
    let configModelLoaded = false;

    for (const source of sources) {
      if (!existsSync(source.sessionsPath)) continue;

      let sessionDirs: string[];
      try {
        sessionDirs = readdirSync(source.sessionsPath, {withFileTypes: true})
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort();
      } catch (error: unknown) {
        throw normalizeAndLogError(
          `to read Mistral Vibe sessions path ${source.sessionsPath}`,
          error,
        );
      }

      for (const dirName of sessionDirs) {
        const sessionDir = join(source.sessionsPath, dirName);
        try {
          const meta = parseSessionMeta(sessionDir);
          const sessionId = meta.sessionId ?? dirName;
          let model = parseRuntimeStateModel(sessionDir) ?? meta.model;
          if (!model) {
            if (!configModelLoaded) {
              configModel = readVibeConfigDefaultModel(env);
              configModelLoaded = true;
            }
            model = configModel ?? 'mistral-vibe-unknown';
          }
          const projectionUsage = parseProjectionTokenUsage(sessionDir);
          const {actions, timestampsByActionId} = parseJournalFiles(
            join(sessionDir, 'journal'),
          );

          if (projectionUsage) {
            const timestamp =
              meta.fallbackTimestamp ??
              latestActionTimestamp(actions, timestampsByActionId);
            if (timestamp !== undefined) {
              const sessionUsageId = `session:${sessionId}:usage`;
              if (!seenSessionUsageIds.has(sessionUsageId)) {
                seenSessionUsageIds.add(sessionUsageId);
                messages.push({
                  id: sessionUsageId,
                  sessionId,
                  harness: this.name,
                  provider: source.provider,
                  model,
                  inputTokens: projectionUsage.inputTokens,
                  outputTokens: projectionUsage.outputTokens,
                  reasoningTokens: projectionUsage.reasoningTokens,
                  cacheCreationTokens: projectionUsage.cacheCreationTokens,
                  cacheReadTokens: projectionUsage.cacheReadTokens,
                  cost: calculateCost(
                    model,
                    projectionUsage.inputTokens,
                    projectionUsage.outputTokens,
                    projectionUsage.cacheCreationTokens,
                    projectionUsage.cacheReadTokens,
                    'mistral-vibe',
                  ),
                  timestamp,
                  date: dayjs(timestamp).format('YYYY-MM-DD'),
                });
              }
            }
            continue;
          }

          for (const action of actions) {
            if (seenActionIds.has(action.actionId)) continue;
            const timestamp =
              timestampsByActionId.get(action.actionId) ??
              meta.fallbackTimestamp;
            if (timestamp === undefined) continue;

            seenActionIds.add(action.actionId);
            messages.push({
              id: action.actionId,
              sessionId,
              harness: this.name,
              provider: source.provider,
              model,
              inputTokens: action.inputTokens,
              outputTokens: action.outputTokens,
              reasoningTokens: action.reasoningTokens,
              cacheCreationTokens: action.cacheCreationTokens,
              cacheReadTokens: action.cacheReadTokens,
              cost: calculateCost(
                model,
                action.inputTokens,
                action.outputTokens,
                action.cacheCreationTokens,
                action.cacheReadTokens,
                'mistral-vibe',
              ),
              timestamp,
              date: dayjs(timestamp).format('YYYY-MM-DD'),
            });
          }
        } catch (error: unknown) {
          normalizeAndLogError(
            `to import Mistral Vibe session ${sessionDir}`,
            error,
          );
        }
      }
    }

    return Promise.resolve(messages);
  }
}
