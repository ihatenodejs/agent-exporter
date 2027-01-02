import {LOCAL_ANTIGRAVITY_PROVIDER} from '../providers/antigravity';
import {MISTRAL_VIBE_PROVIDER} from '../providers/mistral-vibe';
import {generateCCUsageExport} from './aggregator';

import type {CCUsageExport, DailyUsage, UnifiedMessage} from './types';

const PROVIDER_ALIASES = new Map<string, string>([
  ['google-antigravity', LOCAL_ANTIGRAVITY_PROVIDER],
  ['antigravity', LOCAL_ANTIGRAVITY_PROVIDER],
  ['mistral', MISTRAL_VIBE_PROVIDER],
  ['mistral-vibe', MISTRAL_VIBE_PROVIDER],
]);

const getCanonicalProviderName = (provider: string): string => {
  const alias = PROVIDER_ALIASES.get(provider.toLowerCase());
  return alias ?? provider;
};

export interface AggregatedUsageRow {
  name: string;
  messageCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  totalCost: number;
  activeDays: number;
}

export interface HarnessUsageRow extends AggregatedUsageRow {
  providers: AggregatedUsageRow[];
}

export interface UsageSummary {
  totals: CCUsageExport['totals'];
  harnessRows: HarnessUsageRow[];
  projectRows: AggregatedUsageRow[];
  providerRows: AggregatedUsageRow[];
  modelRows: AggregatedUsageRow[];
  messageCount: number;
  activeDays: number;
  totalDays: number;
  averageDailyCost: number;
  averageDailyTokens: number;
}

function createEmptyRow(name: string): AggregatedUsageRow {
  return {
    name,
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    totalCost: 0,
    activeDays: 0,
  };
}

function finalizeRow(row: AggregatedUsageRow): void {
  row.totalTokens =
    row.inputTokens +
    row.outputTokens +
    row.cacheCreationTokens +
    row.cacheReadTokens;
}

function accumulateMessage(
  row: AggregatedUsageRow,
  message: UnifiedMessage,
): void {
  row.messageCount += 1;
  row.inputTokens += Number.isFinite(message.inputTokens)
    ? message.inputTokens
    : 0;
  row.outputTokens += Number.isFinite(message.outputTokens)
    ? message.outputTokens
    : 0;
  row.cacheCreationTokens += Number.isFinite(message.cacheCreationTokens)
    ? message.cacheCreationTokens
    : 0;
  row.cacheReadTokens += Number.isFinite(message.cacheReadTokens)
    ? message.cacheReadTokens
    : 0;
  row.totalCost += Number.isFinite(message.cost) ? message.cost : 0;
}

function trackMessageInMap(
  usageMap: Map<string, AggregatedUsageRow>,
  dayTracker: Map<string, Set<string>>,
  key: string,
  message: UnifiedMessage,
): void {
  let row = usageMap.get(key);
  if (row === undefined) {
    row = createEmptyRow(key);
    usageMap.set(key, row);
    dayTracker.set(key, new Set());
  }

  accumulateMessage(row, message);

  if (message.date) {
    dayTracker.get(key)?.add(message.date);
  }
}

function mapToSortedRows(
  usageMap: Map<string, AggregatedUsageRow>,
  dayTracker: Map<string, Set<string>>,
): AggregatedUsageRow[] {
  const rows = Array.from(usageMap.values());
  for (const row of rows) {
    finalizeRow(row);
    const dates = dayTracker.get(row.name);
    if (dates) {
      row.activeDays = dates.size;
    }
  }
  rows.sort((a, b) => {
    if (b.totalCost === a.totalCost) {
      return b.totalTokens - a.totalTokens;
    }
    return b.totalCost - a.totalCost;
  });
  return rows;
}

export function computeUsageSummary(
  messages: UnifiedMessage[],
  dailyUsage: DailyUsage[],
): UsageSummary {
  const harnessMap = new Map<string, AggregatedUsageRow>();
  const harnessDayTracker = new Map<string, Set<string>>();
  const harnessProvidersMap = new Map<
    string,
    {
      usage: Map<string, AggregatedUsageRow>;
      days: Map<string, Set<string>>;
    }
  >();
  const providerMap = new Map<string, AggregatedUsageRow>();
  const modelMap = new Map<string, AggregatedUsageRow>();
  const projectMap = new Map<string, AggregatedUsageRow>();
  const providerDayTracker = new Map<string, Set<string>>();
  const modelDayTracker = new Map<string, Set<string>>();
  const projectDayTracker = new Map<string, Set<string>>();

  for (const message of messages) {
    const providerName = getCanonicalProviderName(message.provider);
    const modelName = message.model;
    const harnessName = message.harness?.trim();
    const projectName = message.project;

    trackMessageInMap(providerMap, providerDayTracker, providerName, message);
    trackMessageInMap(modelMap, modelDayTracker, modelName, message);

    if (projectName && projectName.trim().length > 0) {
      trackMessageInMap(projectMap, projectDayTracker, projectName, message);
    }

    if (harnessName) {
      trackMessageInMap(harnessMap, harnessDayTracker, harnessName, message);

      let harnessProviders = harnessProvidersMap.get(harnessName);
      if (harnessProviders === undefined) {
        harnessProviders = {
          usage: new Map(),
          days: new Map(),
        };
        harnessProvidersMap.set(harnessName, harnessProviders);
      }
      trackMessageInMap(
        harnessProviders.usage,
        harnessProviders.days,
        providerName,
        message,
      );
    }
  }

  const harnessRows: HarnessUsageRow[] = mapToSortedRows(
    harnessMap,
    harnessDayTracker,
  ).map((row) => {
    const providersEntry = harnessProvidersMap.get(row.name);
    return {
      ...row,
      providers: providersEntry
        ? mapToSortedRows(providersEntry.usage, providersEntry.days)
        : [],
    };
  });
  const providerRows = mapToSortedRows(providerMap, providerDayTracker);
  const modelRows = mapToSortedRows(modelMap, modelDayTracker);
  const projectRows = mapToSortedRows(projectMap, projectDayTracker);

  const exportData = generateCCUsageExport(dailyUsage);
  const totals = exportData.totals;

  const totalDays = dailyUsage.length;
  const activeDays = dailyUsage.filter((day) => day.totalCost > 0).length;

  const averageDailyCost = totalDays > 0 ? totals.totalCost / totalDays : 0;
  const averageDailyTokens = totalDays > 0 ? totals.totalTokens / totalDays : 0;

  return {
    totals,
    harnessRows,
    projectRows,
    providerRows,
    modelRows,
    messageCount: messages.length,
    activeDays,
    totalDays,
    averageDailyCost,
    averageDailyTokens,
  };
}
