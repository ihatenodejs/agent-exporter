import {existsSync, readdirSync, readFileSync} from 'fs';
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
}

interface VibeMeta {
  readonly session_id?: unknown;
  readonly start_time?: unknown;
  readonly end_time?: unknown;
  readonly config?: {
    readonly active_model?: unknown;
    readonly model_name?: unknown;
  };
}

interface ParsedActionUsage {
  readonly actionId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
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
    const activeModel =
      typeof parsed.config?.active_model === 'string' &&
      parsed.config.active_model.trim()
        ? parsed.config.active_model.trim()
        : undefined;
    const modelName =
      typeof parsed.config?.model_name === 'string' &&
      parsed.config.model_name.trim()
        ? parsed.config.model_name.trim()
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

        const rawInput = toNonNegativeInt(usage.input_tokens);
        const cacheReadTokens = toNonNegativeInt(usage.cached_input_tokens);
        const cacheCreationTokens = toNonNegativeInt(usage.cache_write_tokens);
        const inputTokens = Math.max(
          0,
          rawInput - cacheReadTokens - cacheCreationTokens,
        );
        const outputTokens = toNonNegativeInt(usage.output_tokens);
        const reasoningTokens = toNonNegativeInt(usage.reasoning_tokens);

        if (
          inputTokens === 0 &&
          outputTokens === 0 &&
          reasoningTokens === 0 &&
          cacheCreationTokens === 0 &&
          cacheReadTokens === 0
        ) {
          continue;
        }

        actions.push({
          actionId,
          inputTokens,
          outputTokens,
          reasoningTokens,
          cacheCreationTokens,
          cacheReadTokens,
        });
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
    if (seenPaths.has(normalized) || !existsSync(normalized)) continue;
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

  constructor(sourcesOrPath?: string | readonly MistralVibeSource[]) {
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
          const model = meta.model ?? 'mistral-vibe-unknown';
          const {actions, timestampsByActionId} = parseJournalFiles(
            join(sessionDir, 'journal'),
          );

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
