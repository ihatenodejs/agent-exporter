import dayjs from 'dayjs';
import {z} from 'zod';

import {normalizeAndLogError} from '../core/error-utils';
import {resolveCCUsageCommand} from '../core/harness-availability';
import {calculateCost} from '../core/pricing';
import {spawnCommandAndParseJson} from '../core/spawn-utils';
import {type UsageProviderAdapter, type UsageEntry} from '../core/types';

const CodexModelSchema = z.object({
  inputTokens: z.number(),
  cacheCreationTokens: z.number().default(0),
  cacheReadTokens: z.number().default(0),
  outputTokens: z.number(),
  reasoningOutputTokens: z.number().default(0),
  totalTokens: z.number(),
  isFallback: z.boolean().optional(),
});

const CodexDailySchema = z.object({
  date: z.string(),
  inputTokens: z.number(),
  cacheCreationTokens: z.number().default(0),
  cacheReadTokens: z.number().default(0),
  outputTokens: z.number(),
  reasoningOutputTokens: z.number().default(0),
  totalTokens: z.number(),
  costUSD: z.number(),
  models: z.record(z.string(), CodexModelSchema),
});

const CodexExportSchema = z.object({
  daily: z.array(CodexDailySchema),
  totals: z.object({
    inputTokens: z.number(),
    cacheCreationTokens: z.number().default(0),
    cacheReadTokens: z.number().default(0),
    outputTokens: z.number(),
    reasoningOutputTokens: z.number().default(0),
    totalTokens: z.number(),
    costUSD: z.number(),
  }),
});

function normalizeCodexDate(rawDate: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    return rawDate;
  }

  const parsed = dayjs(rawDate);
  if (!parsed.isValid()) {
    throw new Error(`Invalid Codex date: ${rawDate}`);
  }

  return parsed.format('YYYY-MM-DD');
}

export class CodexAdapter implements UsageProviderAdapter {
  name = 'codex' as const;
  dataType = 'usage entries' as const;

  async fetchUsageEntries(): Promise<UsageEntry[]> {
    const usageEntries: UsageEntry[] = [];

    try {
      const executable = resolveCCUsageCommand();
      if (!executable) {
        throw new Error('ccusage or bunx must be available on PATH');
      }

      const command =
        executable === 'ccusage'
          ? ['ccusage', 'codex', 'daily', '--json']
          : ['bunx', 'ccusage', 'codex', 'daily', '--json'];

      const codexData = await spawnCommandAndParseJson(
        command,
        CodexExportSchema,
        {env: {LOG_LEVEL: '0', NO_COLOR: '1'}},
      );

      for (const dailyEntry of codexData.daily) {
        const modelEntries = Object.entries(dailyEntry.models);
        const date = normalizeCodexDate(dailyEntry.date);

        const totalTokensForDay = modelEntries.reduce(
          (sum, [, data]) => sum + data.totalTokens,
          0,
        );

        for (const [modelName, modelData] of modelEntries) {
          const cost =
            dailyEntry.costUSD > 0
              ? totalTokensForDay > 0
                ? (modelData.totalTokens / totalTokensForDay) *
                  dailyEntry.costUSD
                : dailyEntry.costUSD / modelEntries.length
              : calculateCost(
                  modelName,
                  modelData.inputTokens,
                  modelData.outputTokens,
                  modelData.cacheCreationTokens,
                  modelData.cacheReadTokens,
                  'codex',
                );

          usageEntries.push({
            date,
            provider: 'codex',
            model: modelName,
            inputTokens: modelData.inputTokens,
            outputTokens: modelData.outputTokens,
            reasoningTokens: modelData.reasoningOutputTokens,
            cacheCreationTokens: modelData.cacheCreationTokens,
            cacheReadTokens: modelData.cacheReadTokens,
            totalCost: cost,
            entryCount: 1, // Each entry represents aggregated usage for that model/day
          });
        }
      }
    } catch (error: unknown) {
      throw normalizeAndLogError('to fetch Codex data', error);
    }

    return usageEntries;
  }
}
