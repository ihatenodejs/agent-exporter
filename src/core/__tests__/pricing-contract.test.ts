import {afterEach, describe, expect, it} from 'bun:test';

import {
  createTemporaryDatabasePath,
  removeTemporaryDatabasePath,
} from '../../__tests__/database-test-utils';
import {DatabaseManager} from '../../database/manager';
import {initializeDatabase} from '../../database/schema';
import {
  calculateCost,
  calculateDetailedCost,
  clearPricingCache,
  getCachedPricingCount,
  getModelPricing,
  hydratePricingCache,
  resolveLiteLlmPricingForModels,
} from '../pricing';
import {
  loadCachedPricing,
  PRICING_SYNC_INTERVAL_MS,
  syncPricingIfNeeded,
} from '../pricing-sync';

import type {CachedModelPricing} from '../pricing';

const createCachedPrice = (
  overrides: Partial<CachedModelPricing> & {model: string},
): CachedModelPricing => ({
  inputPer1M: 0,
  outputPer1M: 0,
  cacheWritePer1M: 0,
  cacheReadPer1M: 0,
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

const createFetch = (
  payload: unknown,
): {readonly fetchImpl: typeof fetch; readonly calls: () => number} => {
  let calls = 0;
  const fetchImpl = (() => {
    calls++;
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: {'content-type': 'application/json'},
      }),
    );
  }) as unknown as typeof fetch;
  return {fetchImpl, calls: () => calls};
};

afterEach(() => {
  clearPricingCache();
});

describe('cost components', () => {
  it('prices input, output, cache creation, and cache reads exactly', () => {
    hydratePricingCache([
      createCachedPrice({
        model: 'priced-model',
        inputPer1M: 3,
        outputPer1M: 15,
        cacheWritePer1M: 3.75,
        cacheReadPer1M: 0.3,
      }),
    ]);

    const detailed = calculateDetailedCost(
      'priced-model',
      1_000_000,
      500_000,
      200_000,
      400_000,
    );

    expect(detailed.inputCost).toBeCloseTo(3, 12);
    expect(detailed.outputCost).toBeCloseTo(7.5, 12);
    expect(detailed.cacheWriteCost).toBeCloseTo(0.75, 12);
    expect(detailed.cacheReadCost).toBeCloseTo(0.12, 12);
    expect(detailed.totalCost).toBeCloseTo(11.37, 12);
    expect(detailed.source).toBe('litellm');
    expect(detailed.modelName).toBe('priced-model');
  });

  it('charges unknown models nothing while still reporting the source', () => {
    hydratePricingCache([]);

    const detailed = calculateDetailedCost(
      'unlisted-synthetic-model',
      1_000_000,
      1_000_000,
      1_000_000,
      1_000_000,
    );

    expect(detailed).toEqual({
      totalCost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheWriteCost: 0,
      cacheReadCost: 0,
      source: 'none',
    });
    expect(getModelPricing('unlisted-synthetic-model')).toBeNull();
    expect(calculateCost('   ', 1000, 1000, 0, 0)).toBe(0);
  });

  it('treats explicitly zero-priced models as priced rather than unknown', () => {
    hydratePricingCache([createCachedPrice({model: 'free-model'})]);

    const detailed = calculateDetailedCost(
      'free-model',
      1_000_000,
      1_000_000,
      50,
      50,
    );

    expect(detailed.totalCost).toBe(0);
    expect(detailed.source).toBe('litellm');
  });

  it('keeps sub-cent arithmetic stable for single-token usage', () => {
    hydratePricingCache([
      createCachedPrice({
        model: 'precise-model',
        inputPer1M: 3,
        outputPer1M: 15,
        cacheWritePer1M: 3.75,
        cacheReadPer1M: 0.3,
      }),
    ]);

    expect(calculateCost('precise-model', 1, 1, 1, 1)).toBeCloseTo(
      0.00002205,
      12,
    );
    expect(calculateCost('precise-model', 0, 0, 0, 0)).toBe(0);
  });

  it('does not price reasoning tokens separately from output tokens', () => {
    hydratePricingCache([
      createCachedPrice({
        model: 'reasoning-model',
        inputPer1M: 2,
        outputPer1M: 8,
      }),
    ]);

    const withoutReasoning = calculateCost('reasoning-model', 1000, 500, 0, 0);
    const withMoreOutput = calculateCost('reasoning-model', 1000, 500, 0, 0);

    expect(withoutReasoning).toBe(withMoreOutput);
    expect(withoutReasoning).toBeCloseTo(0.006, 12);
  });
});

describe('stored reasoning tokens', () => {
  it('leaves recalculated costs unchanged when only reasoning tokens differ', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const manager = new DatabaseManager(initializeDatabase(databasePath));

    try {
      hydratePricingCache([
        createCachedPrice({
          model: 'reasoning-model',
          inputPer1M: 2,
          outputPer1M: 8,
          cacheWritePer1M: 1,
          cacheReadPer1M: 0.5,
        }),
      ]);

      manager.insertMessages([
        {
          id: 'reasoning-none',
          sessionId: 'session-a',
          provider: 'anthropic',
          model: 'reasoning-model',
          inputTokens: 1000,
          outputTokens: 500,
          reasoningTokens: 0,
          cacheCreationTokens: 100,
          cacheReadTokens: 200,
          cost: 0,
          timestamp: 1_709_632_800_000,
          date: '2024-03-05',
        },
        {
          id: 'reasoning-many',
          sessionId: 'session-a',
          provider: 'anthropic',
          model: 'reasoning-model',
          inputTokens: 1000,
          outputTokens: 500,
          reasoningTokens: 123_456,
          cacheCreationTokens: 100,
          cacheReadTokens: 200,
          cost: 0,
          timestamp: 1_709_632_800_000,
          date: '2024-03-05',
        },
      ]);

      expect(manager.recalculateCosts(true)).toBe(2);

      const [withoutReasoning, withReasoning] = manager.getMessagesByDateRange(
        '0001-01-01',
        '9999-12-31',
      );
      expect(withReasoning.cost).toBe(withoutReasoning.cost);
      expect(withoutReasoning.cost).toBeCloseTo(0.0062, 12);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(databasePath);
    }
  });
});

describe('LiteLLM normalization', () => {
  it('converts per-token costs to per-million with bounded precision', () => {
    const entries = resolveLiteLlmPricingForModels(
      {
        'tiny-model': {
          input_cost_per_token: 1.5e-7,
          output_cost_per_token: 2.5e-7,
          cache_creation_input_token_cost: 3.75e-7,
          cache_read_input_token_cost: 3e-8,
          litellm_provider: 'synthetic',
        },
        'long-model': {
          input_cost_per_token: 1.234_567_890_123_4e-7,
          output_cost_per_token: 0,
        },
      },
      ['tiny-model', 'long-model'],
      1234,
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      model: 'tiny-model',
      inputPer1M: 0.15,
      outputPer1M: 0.25,
      cacheWritePer1M: 0.375,
      cacheReadPer1M: 0.03,
      providerName: 'synthetic',
      litellmModel: 'tiny-model',
      updatedAt: 1234,
    });
    expect(entries[1].inputPer1M).toBe(0.123_456_789_012);
    expect(entries[1].outputPer1M).toBe(0);
    expect(entries[1].providerName).toBeUndefined();
  });

  it('resolves prefixed, upper-case, and padded model identifiers to one key', () => {
    const entries = resolveLiteLlmPricingForModels(
      {
        'gpt-4o-mini': {
          input_cost_per_token: 1e-6,
          output_cost_per_token: 2e-6,
        },
      },
      ['openai/gpt-4o-mini', 'GPT-4O-MINI', ' gpt-4o-mini '],
      1,
    );

    expect(entries.map((entry) => entry.model)).toEqual([
      'openai/gpt-4o-mini',
      'GPT-4O-MINI',
      'gpt-4o-mini',
    ]);
    expect(entries.map((entry) => entry.litellmModel)).toEqual([
      'gpt-4o-mini',
      'gpt-4o-mini',
      'gpt-4o-mini',
    ]);
    expect(entries.map((entry) => entry.inputPer1M)).toEqual([1, 1, 1]);
  });

  it('dedupes repeated and blank model requests', () => {
    const entries = resolveLiteLlmPricingForModels(
      {
        'gpt-4o-mini': {
          input_cost_per_token: 1e-6,
          output_cost_per_token: 2e-6,
        },
      },
      ['gpt-4o-mini', ' gpt-4o-mini ', '   ', '', 'gpt-4o-mini'],
      1,
    );

    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe('gpt-4o-mini');
  });

  it('ignores entries with only invalid costs', () => {
    const entries = resolveLiteLlmPricingForModels(
      {
        'negative-model': {
          input_cost_per_token: -1,
          output_cost_per_token: -2,
        },
        'string-model': {
          input_cost_per_token: 'one',
          output_cost_per_token: null,
        },
        'half-valid-model': {
          input_cost_per_token: 2e-6,
          output_cost_per_token: -1,
          cache_read_input_token_cost: 'free',
        },
        'missing-model': null,
      },
      ['negative-model', 'string-model', 'half-valid-model', 'missing-model'],
      1,
    );

    expect(entries.map((entry) => entry.model)).toEqual(['half-valid-model']);
    expect(entries[0].inputPer1M).toBe(2);
    expect(entries[0].outputPer1M).toBe(0);
    expect(entries[0].cacheReadPer1M).toBe(0);
  });

  it('looks up trimmed cache entries and ignores the provider hint for cached models', () => {
    hydratePricingCache([
      createCachedPrice({model: 'gpt-4o', inputPer1M: 2.5, outputPer1M: 10}),
    ]);

    expect(calculateCost(' gpt-4o ', 1_000_000, 0, 0, 0)).toBeCloseTo(2.5, 12);
    expect(calculateCost('gpt-4o', 1_000_000, 0, 0, 0, 'codex')).toBeCloseTo(
      2.5,
      12,
    );
    expect(calculateCost('gpt-4o', 1_000_000, 0, 0, 0, 'oh-my-pi')).toBeCloseTo(
      2.5,
      12,
    );
  });

  it('resolves fallback pricing regardless of provider hint', () => {
    hydratePricingCache([]);

    const expected = 0.435 + 0.87;
    expect(
      calculateCost('mimo-v2.5-pro', 1_000_000, 1_000_000, 0, 0),
    ).toBeCloseTo(expected, 12);
    expect(
      calculateCost('mimo-v2.5-pro', 1_000_000, 1_000_000, 0, 0, 'codex'),
    ).toBeCloseTo(expected, 12);
    expect(
      calculateCost('mimo-v2.5-pro', 1_000_000, 1_000_000, 0, 0, 'oh-my-pi'),
    ).toBeCloseTo(expected, 12);
    const fallbackDetail = calculateDetailedCost(
      'mimo-v2.5-pro',
      1_000_000,
      0,
      0,
      0,
      'codex',
    );
    expect(fallbackDetail.source).toBe('fallback');
    expect(fallbackDetail.modelName).toBe('mimo-v2.5-pro');
    expect(fallbackDetail.inputCost).toBeCloseTo(0.435, 12);
  });

  it('replaces the in-memory cache on every hydration', () => {
    hydratePricingCache([
      createCachedPrice({model: 'first-model'}),
      createCachedPrice({model: 'second-model'}),
    ]);
    expect(getCachedPricingCount()).toBe(2);

    hydratePricingCache([createCachedPrice({model: 'third-model'})]);
    expect(getCachedPricingCount()).toBe(1);
    expect(getModelPricing('first-model')).toBeNull();
    expect(getModelPricing('third-model')).not.toBeNull();
  });
});

describe('pricing sync staleness and failure handling', () => {
  it('refreshes only once the 20 minute window has elapsed', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const manager = new DatabaseManager(initializeDatabase(databasePath));

    try {
      const {fetchImpl, calls} = createFetch({
        'gpt-5': {input_cost_per_token: 1e-6, output_cost_per_token: 1e-5},
      });
      const t0 = 1_700_000_000_000;

      manager.insertMessage({
        id: 'sync-msg-1',
        sessionId: 'sync-session-1',
        provider: 'openai',
        model: 'gpt-5',
        inputTokens: 1,
        outputTokens: 1,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0,
        timestamp: t0,
        date: '2024-03-05',
      });

      await syncPricingIfNeeded(manager, ['gpt-5'], {now: t0, fetchImpl});
      expect(calls()).toBe(1);

      const justInsideWindow = await syncPricingIfNeeded(manager, [], {
        now: t0 + PRICING_SYNC_INTERVAL_MS - 1,
        fetchImpl,
      });
      expect(justInsideWindow).toEqual({
        synced: false,
        updatedModels: 0,
        warning: null,
      });
      expect(calls()).toBe(1);

      const atWindowEdge = await syncPricingIfNeeded(manager, [], {
        now: t0 + PRICING_SYNC_INTERVAL_MS,
        fetchImpl,
      });
      expect(atWindowEdge.synced).toBe(true);
      expect(calls()).toBe(2);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('keeps the previous sync timestamp and prices when a refresh fails', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const manager = new DatabaseManager(initializeDatabase(databasePath));

    try {
      const t0 = 1_700_000_000_000;
      manager.replaceModelPricing(
        [createCachedPrice({model: 'gpt-5', inputPer1M: 1.25, updatedAt: t0})],
        t0,
      );
      loadCachedPricing(manager);
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(1.25);

      const failingFetch = (() =>
        Promise.reject(
          new TypeError('network access is unavailable'),
        )) as unknown as typeof fetch;

      const failed = await syncPricingIfNeeded(manager, ['new-model'], {
        now: t0 + PRICING_SYNC_INTERVAL_MS,
        fetchImpl: failingFetch,
      });

      expect(failed.synced).toBe(false);
      expect(failed.warning).toBe(
        'Pricing sync failed (network access is unavailable); using cached prices',
      );
      expect(manager.getLastPricingSyncTimestamp()).toBe(t0);
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(1.25);

      const {fetchImpl, calls} = createFetch({
        'gpt-5': {input_cost_per_token: 3e-6},
      });
      const recovered = await syncPricingIfNeeded(manager, ['gpt-5'], {
        now: t0 + PRICING_SYNC_INTERVAL_MS + 1,
        fetchImpl,
      });

      expect(recovered.synced).toBe(true);
      expect(calls()).toBe(1);
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(3);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('rejects malformed pricing payloads and leaves the cache untouched', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const manager = new DatabaseManager(initializeDatabase(databasePath));

    try {
      const t0 = 1_700_000_000_000;
      manager.replaceModelPricing(
        [createCachedPrice({model: 'gpt-5', inputPer1M: 2, updatedAt: t0})],
        t0,
      );
      loadCachedPricing(manager);

      const arrayPayload = await syncPricingIfNeeded(manager, ['gpt-5'], {
        now: t0 + PRICING_SYNC_INTERVAL_MS,
        fetchImpl: createFetch([1, 2, 3]).fetchImpl,
      });
      expect(arrayPayload.synced).toBe(false);
      expect(arrayPayload.warning).toBe(
        'Pricing sync failed (invalid LiteLLM pricing JSON payload); using cached prices',
      );

      const nonJsonFetch = (() =>
        Promise.resolve(
          new Response('<html>not json</html>', {status: 200}),
        )) as unknown as typeof fetch;
      const textPayload = await syncPricingIfNeeded(manager, ['gpt-5'], {
        now: t0 + PRICING_SYNC_INTERVAL_MS,
        fetchImpl: nonJsonFetch,
      });
      expect(textPayload.synced).toBe(false);
      expect(textPayload.warning).toStartWith('Pricing sync failed (');

      expect(manager.getLastPricingSyncTimestamp()).toBe(t0);
      expect(manager.getCachedModelPricing()).toHaveLength(1);
      expect(getModelPricing('gpt-5')?.inputPer1M).toBe(2);
      expect(getCachedPricingCount()).toBe(1);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(databasePath);
    }
  });

  it('does not fetch when no models have ever been used', async () => {
    const databasePath = await createTemporaryDatabasePath();
    const manager = new DatabaseManager(initializeDatabase(databasePath));

    try {
      const {fetchImpl, calls} = createFetch({});

      const result = await syncPricingIfNeeded(manager, ['  ', ''], {
        fetchImpl,
      });

      expect(result).toEqual({
        synced: false,
        updatedModels: 0,
        warning: null,
      });
      expect(calls()).toBe(0);
    } finally {
      manager.close();
      await removeTemporaryDatabasePath(databasePath);
    }
  });
});
