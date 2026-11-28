import {afterEach, describe, expect, it} from 'bun:test';

import {
  createTemporaryDatabasePath,
  removeTemporaryDatabasePath,
} from '../../__tests__/database-test-utils';
import {DatabaseManager} from '../../database/manager';
import {initializeDatabase} from '../../database/schema';
import {findFallbackPrice} from '../database/prices';
import {
  calculateCost,
  calculateDetailedCost,
  clearPricingCache,
  getCachedPricingCount,
  getModelPricing,
  hydratePricingCache,
  resolveLiteLlmPricingForModels,
  type CachedModelPricing,
} from '../pricing';
import {
  formatPricingErrorDetail,
  loadCachedPricing,
  PRICING_SYNC_INTERVAL_MS,
  syncPricingIfNeeded,
} from '../pricing-sync';

afterEach(() => {
  clearPricingCache();
});

const createCachedPrice = (
  overrides: Partial<CachedModelPricing> & {model: string},
): CachedModelPricing => ({
  inputPer1M: 1,
  outputPer1M: 2,
  cacheWritePer1M: 0,
  cacheReadPer1M: 0,
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

describe('calculateCost', () => {
  it('uses hydrated LiteLLM pricing data and includes cache costs', () => {
    hydratePricingCache([
      createCachedPrice({
        model: 'gpt-4',
        providerName: 'openai',
        litellmModel: 'gpt-4',
        inputPer1M: 30,
        outputPer1M: 60,
        cacheWritePer1M: 2,
        cacheReadPer1M: 1,
      }),
    ]);

    const total = calculateCost(
      'gpt-4',
      1_000_000,
      500_000,
      500_000,
      250_000,
      'openai',
    );

    expect(total).toBeCloseTo(61.25, 5);
  });

  it('uses fallback database pricing when model is absent from LiteLLM cache', () => {
    const total = calculateCost('coder-model', 1_000_000, 1_000_000, 0, 0);
    expect(total).toBeCloseTo(6.0, 5);
  });

  it('supports regex pattern matching for versioned fallback models', () => {
    expect(
      calculateCost('mimo-v2.5-20260101', 1_000_000, 1_000_000, 0, 1_000_000),
    ).toBeCloseTo(0.4228, 5);
    expect(
      calculateCost(
        'mimo-v2.5-pro-20260101',
        1_000_000,
        1_000_000,
        0,
        1_000_000,
      ),
    ).toBeCloseTo(1.3086, 5);
  });

  it('returns 0 for unknown, empty, and whitespace-only models', () => {
    expect(calculateCost('unknown-model', 1000, 1000, 0, 0)).toBe(0);
    expect(calculateCost('', 1_000_000, 1_000_000, 0, 1_000_000)).toBe(0);
    expect(calculateCost('   ', 1_000_000, 1_000_000, 0, 1_000_000)).toBe(0);
  });

  it('calculates fallback pricing across case and prefix variants', () => {
    expect(
      calculateCost('CODER-MODEL', 1_000_000, 1_000_000, 0, 0),
    ).toBeCloseTo(6.0, 5);
    expect(
      calculateCost('qwen/qwen3-coder-30b', 1_000_000, 1_000_000, 0, 0),
    ).toBeCloseTo(0.31, 5);
  });
});

describe('calculateDetailedCost', () => {
  it('returns litellm breakdown when model is cached', () => {
    hydratePricingCache([
      createCachedPrice({
        model: 'gpt-4o',
        providerName: 'openai',
        litellmModel: 'gpt-4o',
        inputPer1M: 2.5,
        outputPer1M: 10,
        cacheWritePer1M: 4,
        cacheReadPer1M: 0.5,
      }),
    ]);

    const cost = calculateDetailedCost(
      'gpt-4o',
      1_000_000,
      500_000,
      250_000,
      500_000,
      'openai',
    );

    expect(cost.inputCost).toBeCloseTo(2.5, 5);
    expect(cost.outputCost).toBeCloseTo(5.0, 5);
    expect(cost.cacheWriteCost).toBeCloseTo(1.0, 5);
    expect(cost.cacheReadCost).toBeCloseTo(0.25, 5);
    expect(cost.totalCost).toBeCloseTo(8.75, 5);
    expect(cost.providerName).toBe('openai');
    expect(cost.modelName).toBe('gpt-4o');
    expect(cost.source).toBe('litellm');
  });

  it('returns fallback breakdown when model is not cached', () => {
    const cost = calculateDetailedCost('coder-model', 1_000_000, 500_000, 0, 0);

    expect(cost).toEqual({
      totalCost: 3.5,
      inputCost: 1.0,
      outputCost: 2.5,
      cacheWriteCost: 0,
      cacheReadCost: 0,
      providerName: undefined,
      modelName: 'coder-model',
      source: 'fallback',
    });
  });

  it('returns none breakdown for unknown or empty models', () => {
    expect(calculateDetailedCost('unknown-model', 500, 500, 0, 0)).toEqual({
      totalCost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheWriteCost: 0,
      cacheReadCost: 0,
      source: 'none',
    });
    expect(calculateDetailedCost('', 1000, 1000, 0, 0).source).toBe('none');
    expect(calculateDetailedCost('   ', 1000, 1000, 0, 0).source).toBe('none');
  });
});

describe('getModelPricing', () => {
  it('returns cached LiteLLM rates or fallback rates', () => {
    hydratePricingCache([
      createCachedPrice({
        model: 'gpt-4',
        inputPer1M: 30,
        outputPer1M: 60,
        cacheWritePer1M: 0,
        cacheReadPer1M: 15,
      }),
    ]);

    expect(getModelPricing('gpt-4', 'openai')).toEqual({
      inputPer1M: 30,
      outputPer1M: 60,
      cacheWritePer1M: 0,
      cacheReadPer1M: 15,
    });

    expect(getModelPricing('coder-model')).toEqual({
      inputPer1M: 1.0,
      outputPer1M: 5.0,
      cacheWritePer1M: 0,
      cacheReadPer1M: 0,
    });

    expect(getModelPricing('unknown-model')).toBeNull();
    expect(getModelPricing('')).toBeNull();
    expect(getModelPricing('   ')).toBeNull();
  });
});

describe('resolveLiteLlmPricingForModels', () => {
  it('extracts only used models and matches exact, prefixed, and Bedrock keys', () => {
    const litellmPayload = {
      sample_spec: {input_cost_per_token: 'not-a-number'},
      'gpt-5': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1.25e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 1.25e-7,
      },
      'xai/grok-4.3': {
        litellm_provider: 'xai',
        mode: 'chat',
        input_cost_per_token: 3e-6,
        output_cost_per_token: 1.5e-5,
      },
      'anthropic.claude-opus-4-1-20250805-v1:0': {
        litellm_provider: 'bedrock',
        mode: 'chat',
        input_cost_per_token: 1.5e-5,
        output_cost_per_token: 7.5e-5,
        cache_creation_input_token_cost: 1.875e-5,
        cache_read_input_token_cost: 1.5e-6,
      },
      'unused/huge-model': {
        litellm_provider: 'other',
        mode: 'chat',
        input_cost_per_token: 1e-4,
        output_cost_per_token: 2e-4,
      },
    };

    const resolved = resolveLiteLlmPricingForModels(
      litellmPayload,
      ['gpt-5', 'grok-4.3', 'claude-opus-4-1-20250805', 'missing-model'],
      12345,
    );

    expect(resolved).toEqual([
      {
        model: 'gpt-5',
        inputPer1M: 1.25,
        outputPer1M: 10,
        cacheWritePer1M: 0,
        cacheReadPer1M: 0.125,
        providerName: 'openai',
        litellmModel: 'gpt-5',
        updatedAt: 12345,
      },
      {
        model: 'grok-4.3',
        inputPer1M: 3,
        outputPer1M: 15,
        cacheWritePer1M: 0,
        cacheReadPer1M: 0,
        providerName: 'xai',
        litellmModel: 'xai/grok-4.3',
        updatedAt: 12345,
      },
      {
        model: 'claude-opus-4-1-20250805',
        inputPer1M: 15,
        outputPer1M: 75,
        cacheWritePer1M: 18.75,
        cacheReadPer1M: 1.5,
        providerName: 'bedrock',
        litellmModel: 'anthropic.claude-opus-4-1-20250805-v1:0',
        updatedAt: 12345,
      },
    ]);
  });
});

describe('syncPricingIfNeeded', () => {
  it('fetches on new model or after 20 minutes, invalidates old cache, and hydrates used models', async () => {
    const dbPath = await createTemporaryDatabasePath();
    const db = initializeDatabase(dbPath);
    const manager = new DatabaseManager(db);

    try {
      manager.insertMessage({
        id: 'msg-1',
        sessionId: 'session-1',
        provider: 'openai',
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 500,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0,
        timestamp: 1_700_000_000_000,
        date: '2026-04-12',
      });

      let fetchCalls = 0;
      const mockFetch = (() => {
        fetchCalls++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              'gpt-5': {
                litellm_provider: 'openai',
                mode: 'chat',
                input_cost_per_token: fetchCalls === 1 ? 1e-6 : 2e-6,
                output_cost_per_token: 1e-5,
              },
              'claude-sonnet-4-6': {
                litellm_provider: 'anthropic',
                mode: 'chat',
                input_cost_per_token: 3e-6,
                output_cost_per_token: 1.5e-5,
              },
            }),
            {status: 200},
          ),
        );
      }) as unknown as typeof fetch;

      const t0 = 1_700_000_000_000;
      const firstResult = await syncPricingIfNeeded(manager, ['gpt-5'], {
        now: t0,
        fetchImpl: mockFetch,
      });
      expect(firstResult).toEqual({
        synced: true,
        updatedModels: 1,
        warning: null,
      });
      expect(fetchCalls).toBe(1);
      expect(getCachedPricingCount()).toBe(1);
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(1);

      // Within 20 minutes and no new model -> should not fetch
      const skippedResult = await syncPricingIfNeeded(manager, ['gpt-5'], {
        now: t0 + 5 * 60 * 1000,
        fetchImpl: mockFetch,
      });
      expect(skippedResult).toEqual({
        synced: false,
        updatedModels: 0,
        warning: null,
      });
      expect(fetchCalls).toBe(1);

      // New model arrives within 20 minutes -> should fetch and hydrate both used models
      const newModelResult = await syncPricingIfNeeded(
        manager,
        ['claude-sonnet-4-6'],
        {
          now: t0 + 10 * 60 * 1000,
          fetchImpl: mockFetch,
        },
      );
      expect(newModelResult).toEqual({
        synced: true,
        updatedModels: 2,
        warning: null,
      });
      expect(fetchCalls).toBe(2);
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(2);
      expect(getModelPricing('claude-sonnet-4-6')?.inputPer1M).toBe(3);

      // Simulate restart: clear memory, reload from SQLite
      clearPricingCache();
      expect(getCachedPricingCount()).toBe(0);
      loadCachedPricing(manager);
      expect(getCachedPricingCount()).toBe(2);

      // After 20 minutes -> should fetch again
      const staleResult = await syncPricingIfNeeded(manager, [], {
        now: t0 + 10 * 60 * 1000 + PRICING_SYNC_INTERVAL_MS,
        fetchImpl: mockFetch,
      });
      expect(staleResult.synced).toBe(true);
      expect(fetchCalls).toBe(3);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(dbPath);
    }
  });

  it('preserves cached pricing and returns a compact warning on fetch failure', async () => {
    const dbPath = await createTemporaryDatabasePath();
    const db = initializeDatabase(dbPath);
    const manager = new DatabaseManager(db);

    try {
      const t0 = 1_700_000_000_000;
      manager.replaceModelPricing(
        [
          createCachedPrice({
            model: 'gpt-5',
            inputPer1M: 1.25,
            outputPer1M: 10,
            updatedAt: t0,
          }),
        ],
        t0,
      );
      loadCachedPricing(manager);

      const failingFetch = (() =>
        Promise.resolve(
          new Response('Service Unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
          }),
        )) as unknown as typeof fetch;

      const result = await syncPricingIfNeeded(manager, ['new-model'], {
        now: t0 + 1000,
        fetchImpl: failingFetch,
      });

      expect(result.synced).toBe(false);
      expect(result.warning).toBe(
        'Pricing sync failed (HTTP 503 Service Unavailable); using cached prices',
      );
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(1.25);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(dbPath);
    }
  });

  it('formats error details compactly', () => {
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    expect(formatPricingErrorDetail(timeoutErr)).toBe('request timed out');
    expect(formatPricingErrorDetail(new Error('  line1\n\nline2  '))).toBe(
      'line1 line2',
    );
  });
});

describe('findFallbackPrice', () => {
  it('prefers the longest containing match over broader models', () => {
    const price = findFallbackPrice('mimo-v2.5-pro-20260101');
    expect(price?.model).toBe('mimo-v2.5-pro');
  });

  it('matches case-insensitively when identifying containing models', () => {
    const price = findFallbackPrice('CODER-MODEL');
    expect(price?.model).toBe('coder-model');
  });

  it('retains reverse-containment compatibility for abbreviated identifiers', () => {
    const price = findFallbackPrice('qwen3-coder-30b');
    expect(price?.model).toBe('qwen/qwen3-coder-30b');
  });

  it('returns null for empty, whitespace, and unknown queries', () => {
    expect(findFallbackPrice('')).toBeNull();
    expect(findFallbackPrice('   ')).toBeNull();
    expect(findFallbackPrice('unknown-model-xyz')).toBeNull();
  });
});
