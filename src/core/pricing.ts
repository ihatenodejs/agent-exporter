import {findFallbackPrice} from './database/prices';

export const LITELLM_PRICING_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheWritePer1M: number;
  cacheReadPer1M: number;
}

export interface CachedModelPricing extends ModelPricing {
  model: string;
  providerName?: string;
  litellmModel?: string;
  updatedAt: number;
}

export interface CalculatedCost {
  totalCost: number;
  inputCost: number;
  outputCost: number;
  cacheWriteCost: number;
  cacheReadCost: number;
  providerName?: string;
  modelName?: string;
  source: 'litellm' | 'fallback' | 'none';
}

export interface LiteLlmRawEntry {
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_creation_input_token_cost?: unknown;
  cache_read_input_token_cost?: unknown;
  litellm_provider?: unknown;
  mode?: unknown;
}

const litellmPricingCache = new Map<string, CachedModelPricing>();

const PREFERRED_PROVIDER_PREFIXES = [
  'openai/',
  'anthropic/',
  'gemini/',
  'vertex_ai/',
  'xai/',
  'zai/',
  'deepseek/',
  'mistral/',
  'groq/',
  'cohere/',
  'together_ai/',
  'fireworks_ai/',
  'openrouter/',
];

const NON_TEXT_MODES = new Set([
  'image_generation',
  'audio_transcription',
  'audio_speech',
  'embedding',
  'rerank',
  'moderation',
]);

const toFiniteNonNegativeNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return null;
};

const toPer1M = (perToken: number): number =>
  Number((perToken * 1_000_000).toPrecision(12));

const isValidLiteLlmEntry = (entry: unknown): entry is LiteLlmRawEntry => {
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }
  const record = entry as LiteLlmRawEntry;
  return (
    toFiniteNonNegativeNumber(record.input_cost_per_token) !== null ||
    toFiniteNonNegativeNumber(record.output_cost_per_token) !== null
  );
};

const scoreCandidateKey = (key: string, entry: LiteLlmRawEntry): number => {
  let score = 0;
  const mode = typeof entry.mode === 'string' ? entry.mode : undefined;
  if (mode === 'chat' || mode === 'responses' || mode === 'completion') {
    score += 100;
  } else if (mode && NON_TEXT_MODES.has(mode)) {
    score -= 100;
  }

  const slashIndex = key.indexOf('/');
  if (slashIndex === -1) {
    score += 50;
  } else {
    const prefixIndex = PREFERRED_PROVIDER_PREFIXES.findIndex((prefix) =>
      key.startsWith(prefix),
    );
    if (prefixIndex !== -1) {
      score += 40 - prefixIndex;
    }
  }

  return score;
};

const pickBestLiteLlmKey = (
  data: Record<string, unknown>,
  candidates: string[],
): string | null => {
  let bestKey: string | null = null;
  let bestScore = -Infinity;

  for (const key of candidates) {
    const entry = data[key];
    if (!isValidLiteLlmEntry(entry)) {
      continue;
    }
    const score = scoreCandidateKey(key, entry);
    if (score > bestScore) {
      bestScore = score;
      bestKey = key;
    }
  }

  return bestKey;
};

const findLiteLlmKeyForModel = (
  data: Record<string, unknown>,
  allKeys: string[],
  model: string,
): string | null => {
  const trimmed = model.trim();
  if (!trimmed) {
    return null;
  }

  if (isValidLiteLlmEntry(data[trimmed])) {
    return trimmed;
  }

  const shortModel = trimmed.includes('/')
    ? trimmed.slice(trimmed.lastIndexOf('/') + 1)
    : trimmed;

  if (shortModel !== trimmed && isValidLiteLlmEntry(data[shortModel])) {
    return shortModel;
  }

  const lowerTrimmed = trimmed.toLowerCase();
  const lowerShort = shortModel.toLowerCase();

  const suffixMatches = allKeys.filter((key) => {
    const lowerKey = key.toLowerCase();
    return (
      lowerKey === lowerTrimmed ||
      lowerKey === lowerShort ||
      lowerKey.endsWith(`/${lowerTrimmed}`) ||
      lowerKey.endsWith(`/${lowerShort}`)
    );
  });

  const bestSuffix = pickBestLiteLlmKey(data, suffixMatches);
  if (bestSuffix) {
    return bestSuffix;
  }

  const bedrockMatches = allKeys.filter((key) => {
    const lowerKey = key.toLowerCase();
    return (
      lowerKey.endsWith(`.${lowerShort}-v1:0`) ||
      lowerKey.endsWith(`.${lowerShort}`)
    );
  });

  return pickBestLiteLlmKey(data, bedrockMatches);
};

/**
 * Extract CachedModelPricing entries from a raw LiteLLM pricing object
 * for only the models the user has used.
 */
export function resolveLiteLlmPricingForModels(
  litellmData: Record<string, unknown>,
  models: Iterable<string>,
  updatedAt = Date.now(),
): CachedModelPricing[] {
  const allKeys = Object.keys(litellmData);
  const resolved: CachedModelPricing[] = [];
  const seen = new Set<string>();

  for (const rawModel of models) {
    const model = rawModel.trim();
    if (!model || seen.has(model)) {
      continue;
    }
    seen.add(model);

    const matchedKey = findLiteLlmKeyForModel(litellmData, allKeys, model);
    if (!matchedKey) {
      continue;
    }

    const entry = litellmData[matchedKey];
    if (!isValidLiteLlmEntry(entry)) {
      continue;
    }

    const inputPer1M = toPer1M(
      toFiniteNonNegativeNumber(entry.input_cost_per_token) ?? 0,
    );
    const outputPer1M = toPer1M(
      toFiniteNonNegativeNumber(entry.output_cost_per_token) ?? 0,
    );
    const cacheWritePer1M = toPer1M(
      toFiniteNonNegativeNumber(entry.cache_creation_input_token_cost) ?? 0,
    );
    const cacheReadPer1M = toPer1M(
      toFiniteNonNegativeNumber(entry.cache_read_input_token_cost) ?? 0,
    );

    resolved.push({
      model,
      inputPer1M,
      outputPer1M,
      cacheWritePer1M,
      cacheReadPer1M,
      providerName:
        typeof entry.litellm_provider === 'string'
          ? entry.litellm_provider
          : undefined,
      litellmModel: matchedKey,
      updatedAt,
    });
  }

  return resolved;
}

/**
 * Replace the in-memory pricing cache with the provided entries.
 */
export function hydratePricingCache(
  entries: Iterable<CachedModelPricing>,
): void {
  litellmPricingCache.clear();
  for (const entry of entries) {
    litellmPricingCache.set(entry.model, entry);
  }
}

/**
 * Clear the in-memory pricing cache.
 */
export function clearPricingCache(): void {
  litellmPricingCache.clear();
}

/**
 * Return the number of models currently cached in memory.
 */
export function getCachedPricingCount(): number {
  return litellmPricingCache.size;
}

const getPricingProviderId = (providerId?: string): string | undefined => {
  if (providerId === 'oh-my-pi') {
    return undefined;
  }
  if (providerId === 'codex') {
    return 'openai';
  }
  return providerId;
};

const computeCostBreakdown = (
  pricing: ModelPricing,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
): Omit<CalculatedCost, 'providerName' | 'modelName' | 'source'> => {
  const inputCost = (inputTokens / 1_000_000) * pricing.inputPer1M;
  const outputCost = (outputTokens / 1_000_000) * pricing.outputPer1M;
  const cacheWriteCost =
    (cacheCreationTokens / 1_000_000) * pricing.cacheWritePer1M;
  const cacheReadCost = (cacheReadTokens / 1_000_000) * pricing.cacheReadPer1M;

  return {
    totalCost: inputCost + outputCost + cacheWriteCost + cacheReadCost,
    inputCost,
    outputCost,
    cacheWriteCost,
    cacheReadCost,
  };
};

export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  providerId?: string,
): number {
  return calculateDetailedCost(
    model,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    providerId,
  ).totalCost;
}

export function calculateDetailedCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  providerId?: string,
): CalculatedCost {
  if (!model || model.trim() === '') {
    return {
      inputCost: 0,
      outputCost: 0,
      cacheWriteCost: 0,
      cacheReadCost: 0,
      totalCost: 0,
      source: 'none',
    };
  }

  const cached =
    litellmPricingCache.get(model) ?? litellmPricingCache.get(model.trim());
  if (cached) {
    return {
      ...computeCostBreakdown(
        cached,
        inputTokens,
        outputTokens,
        cacheCreationTokens,
        cacheReadTokens,
      ),
      providerName: cached.providerName,
      modelName: cached.litellmModel ?? cached.model,
      source: 'litellm',
    };
  }

  const pricingProviderId = getPricingProviderId(providerId);
  const fallbackPrice = findFallbackPrice(model, pricingProviderId);
  if (fallbackPrice) {
    return {
      ...computeCostBreakdown(
        {
          inputPer1M: fallbackPrice.inputPer1M,
          outputPer1M: fallbackPrice.outputPer1M,
          cacheWritePer1M: fallbackPrice.cacheWritePer1M ?? 0,
          cacheReadPer1M: fallbackPrice.cacheReadPer1M ?? 0,
        },
        inputTokens,
        outputTokens,
        cacheCreationTokens,
        cacheReadTokens,
      ),
      providerName: fallbackPrice.provider,
      modelName: fallbackPrice.model,
      source: 'fallback',
    };
  }

  return {
    totalCost: 0,
    inputCost: 0,
    outputCost: 0,
    cacheWriteCost: 0,
    cacheReadCost: 0,
    source: 'none',
  };
}

export function getModelPricing(
  model: string,
  providerId?: string,
): ModelPricing | null {
  if (!model || model.trim() === '') {
    return null;
  }

  const cached =
    litellmPricingCache.get(model) ?? litellmPricingCache.get(model.trim());
  if (cached) {
    return {
      inputPer1M: cached.inputPer1M,
      outputPer1M: cached.outputPer1M,
      cacheWritePer1M: cached.cacheWritePer1M,
      cacheReadPer1M: cached.cacheReadPer1M,
    };
  }

  const pricingProviderId = getPricingProviderId(providerId);
  const fallbackPrice = findFallbackPrice(model, pricingProviderId);
  if (fallbackPrice) {
    return {
      inputPer1M: fallbackPrice.inputPer1M,
      outputPer1M: fallbackPrice.outputPer1M,
      cacheWritePer1M: fallbackPrice.cacheWritePer1M ?? 0,
      cacheReadPer1M: fallbackPrice.cacheReadPer1M ?? 0,
    };
  }

  return null;
}
