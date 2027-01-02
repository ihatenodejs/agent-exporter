import dayjs from 'dayjs';
import {z} from 'zod';

import {normalizeAndLogError} from '../core/error-utils';
import {buildCCUsageCommand} from '../core/harness-availability';
import {calculateCost} from '../core/pricing';
import {spawnCommandAndParseJson} from '../core/spawn-utils';
import {
  type UnifiedMessage,
  type UsageProviderAdapter,
  type UsageEntry,
} from '../core/types';

export const CCUsageModelBreakdownSchema = z.object({
  modelName: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheReadTokens: z.number(),
  cost: z.number(),
});

export const CCUsageDailySchema = z
  .object({
    date: z.string().min(1).optional(),
    period: z.string().min(1).optional(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheCreationTokens: z.number(),
    cacheReadTokens: z.number(),
    totalTokens: z.number(),
    totalCost: z.number(),
    modelsUsed: z.array(z.string()),
    modelBreakdowns: z.array(CCUsageModelBreakdownSchema),
  })
  .refine((entry) => Boolean(entry.date ?? entry.period), {
    error: 'Daily entry must include either date or period',
  })
  .transform(({date, period, ...rest}) => ({
    ...rest,
    date: date ?? period ?? '',
  }));

export const CCUsageTotalsSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheReadTokens: z.number(),
  totalCost: z.number(),
  totalTokens: z.number(),
});

export const CCUsageSectionSchema = z.object({
  daily: z.array(CCUsageDailySchema).optional(),
  totals: CCUsageTotalsSchema.optional(),
});

export const CCUsageExportSchema = z
  .object({
    daily: z.array(CCUsageDailySchema).optional(),
    totals: CCUsageTotalsSchema.optional(),
  })
  .catchall(CCUsageSectionSchema);

export type CCUsageExportData = z.infer<typeof CCUsageExportSchema>;

export const detectProviderFromModel = (modelName: string): string => {
  const lower = modelName.toLowerCase();

  if (lower.includes('claude')) {
    return 'anthropic';
  } else if (lower.includes('gpt') || lower.includes('openai')) {
    return 'openai';
  } else if (lower.includes('gemini')) {
    return 'google';
  } else if (lower.includes('qwen')) {
    return 'qwen';
  } else if (
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('haiku')
  ) {
    return 'anthropic';
  } else if (lower.includes('glm')) {
    return 'zhipu';
  } else if (lower.includes('mistral')) {
    return 'mistral';
  } else if (lower.includes('llama')) {
    return 'meta';
  } else if (lower.includes('cohere')) {
    return 'cohere';
  }

  return 'ccusage';
};

interface CollectedDailyEntry {
  entry: z.infer<typeof CCUsageDailySchema>;
  provider?: string;
}

/**
 * Collects all daily entries from CCUsage export data
 * Extracts entries from both the top-level daily array and nested sections
 */
function collectDailyEntries(
  ccusageData: CCUsageExportData,
): CollectedDailyEntry[] {
  const dailyEntries: CollectedDailyEntry[] = [];

  if (ccusageData.daily) {
    for (const entry of ccusageData.daily) {
      dailyEntries.push({entry});
    }
  }

  for (const [key, value] of Object.entries(ccusageData)) {
    if (key === 'daily' || key === 'totals') {
      continue;
    }

    const section = CCUsageSectionSchema.safeParse(value);
    if (section.success && section.data.daily) {
      for (const entry of section.data.daily) {
        dailyEntries.push({entry, provider: key});
      }
    }
  }

  return dailyEntries;
}

const RECOGNIZED_PRICING_PROVIDERS = new Set([
  'anthropic',
  'openai',
  'google',
  'qwen',
  'zhipu',
  'mistral',
  'meta',
  'cohere',
  'codex',
  'xai',
  'deepseek',
  'groq',
  'bedrock',
  'vertex_ai',
  'openrouter',
  'together_ai',
  'fireworks_ai',
]);

function resolvePricingProvider(
  groupProvider: string | undefined,
  modelName: string,
): string {
  if (
    groupProvider &&
    RECOGNIZED_PRICING_PROVIDERS.has(groupProvider.toLowerCase())
  ) {
    return groupProvider;
  }
  return detectProviderFromModel(modelName);
}

/**
 * Calculates cost with fallback - uses provided cost if > 0, otherwise calculates it
 */
function calculateCostOrUseFallback(
  existingCost: number,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  provider: string,
): number {
  return existingCost > 0
    ? existingCost
    : calculateCost(
        model,
        inputTokens,
        outputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        provider,
      );
}

interface NormalizedBreakdown {
  date: string;
  groupProvider?: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  cost: number;
  index: number;
}

function collectNormalizedBreakdowns(
  ccusageData: CCUsageExportData,
): NormalizedBreakdown[] {
  const results: NormalizedBreakdown[] = [];
  const dailyEntries = collectDailyEntries(ccusageData);

  for (const {entry: dailyEntry, provider: groupProvider} of dailyEntries) {
    const breakdowns = dailyEntry.modelBreakdowns;
    for (let i = 0; i < breakdowns.length; i++) {
      const breakdown = breakdowns[i];
      const provider =
        groupProvider ?? detectProviderFromModel(breakdown.modelName);
      const pricingProvider = resolvePricingProvider(
        groupProvider,
        breakdown.modelName,
      );
      const cost = calculateCostOrUseFallback(
        breakdown.cost,
        breakdown.modelName,
        breakdown.inputTokens,
        breakdown.outputTokens,
        breakdown.cacheCreationTokens,
        breakdown.cacheReadTokens,
        pricingProvider,
      );

      results.push({
        date: dailyEntry.date,
        groupProvider,
        provider,
        model: breakdown.modelName,
        inputTokens: breakdown.inputTokens,
        outputTokens: breakdown.outputTokens,
        cacheCreationTokens: breakdown.cacheCreationTokens,
        cacheReadTokens: breakdown.cacheReadTokens,
        cost,
        index: i,
      });
    }
  }

  return results;
}

export const convertCcUsageExportToMessages = (
  ccusageData: CCUsageExportData,
): UnifiedMessage[] => {
  return collectNormalizedBreakdowns(ccusageData).map((item) => {
    const messageId =
      item.groupProvider !== undefined
        ? `ccusage-grouped:${JSON.stringify([item.groupProvider, item.date, item.model, item.index])}`
        : `ccusage-${item.date}-${item.model}-${item.index}`;
    const sessionId =
      item.groupProvider !== undefined
        ? `ccusage-session-grouped:${JSON.stringify([item.groupProvider, item.date])}`
        : `ccusage-session-${item.date}`;

    return {
      id: messageId,
      sessionId,
      harness: 'ccusage',
      provider: item.provider,
      model: item.model,
      inputTokens: item.inputTokens,
      outputTokens: item.outputTokens,
      reasoningTokens: 0,
      cacheCreationTokens: item.cacheCreationTokens,
      cacheReadTokens: item.cacheReadTokens,
      cost: item.cost,
      timestamp: dayjs(`${item.date} 12:00:00`).valueOf(),
      date: item.date,
    };
  });
};

export const convertCcUsageExportToUsageEntries = (
  ccusageData: CCUsageExportData,
): UsageEntry[] => {
  return collectNormalizedBreakdowns(ccusageData).map((item) => ({
    date: item.date,
    harness: 'ccusage',
    provider: item.provider,
    model: item.model,
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    reasoningTokens: 0,
    cacheCreationTokens: item.cacheCreationTokens,
    cacheReadTokens: item.cacheReadTokens,
    totalCost: item.cost,
    entryCount: 1,
  }));
};

export class CCUsageAdapter implements UsageProviderAdapter {
  name = 'ccusage' as const;
  dataType = 'usage entries' as const;

  async fetchUsageEntries(): Promise<UsageEntry[]> {
    try {
      const command = buildCCUsageCommand(['daily', '--json']);
      const ccusageData = await spawnCommandAndParseJson(
        command,
        CCUsageExportSchema,
      );

      return convertCcUsageExportToUsageEntries(ccusageData);
    } catch (error: unknown) {
      throw normalizeAndLogError('to fetch CCUsage data', error);
    }
  }
}
