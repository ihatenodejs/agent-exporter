import {
  hydratePricingCache,
  LITELLM_PRICING_URL,
  resolveLiteLlmPricingForModels,
} from './pricing';

import type {DatabaseManager} from '../database/manager';

export const PRICING_SYNC_INTERVAL_MS = 20 * 60 * 1000;
const PRICING_FETCH_TIMEOUT_MS = 15_000;
const MAX_WARNING_DETAIL_LENGTH = 120;

export interface PricingSyncOptions {
  readonly now?: number;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface PricingSyncResult {
  readonly synced: boolean;
  readonly updatedModels: number;
  readonly warning: string | null;
}

/**
 * Format a pricing sync error into a compact single-line detail string.
 */
export function formatPricingErrorDetail(error: unknown): string {
  let detail: string;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      detail = 'request timed out';
    } else {
      detail = error.message || error.name;
    }
  } else if (typeof error === 'string') {
    detail = error;
  } else {
    detail = 'unknown error';
  }

  const compact = detail.replace(/\s+/g, ' ').trim();
  if (!compact) {
    return 'unknown error';
  }
  if (compact.length <= MAX_WARNING_DETAIL_LENGTH) {
    return compact;
  }
  return `${compact.slice(0, MAX_WARNING_DETAIL_LENGTH - 1)}…`;
}

/**
 * Load cached pricing from SQLite into the in-memory pricing cache.
 */
export function loadCachedPricing(dbManager: DatabaseManager): void {
  hydratePricingCache(dbManager.getCachedModelPricing());
}

/**
 * Fetch and hydrate LiteLLM pricing for used models when a new model is
 * encountered or when 20 minutes have elapsed since the last pricing sync.
 */
export async function syncPricingIfNeeded(
  dbManager: DatabaseManager,
  incomingModels: Iterable<string>,
  options: PricingSyncOptions = {},
): Promise<PricingSyncResult> {
  const now = options.now ?? Date.now();
  const existingModels = new Set(dbManager.getUsedModels());
  const allUsedModels = new Set(existingModels);

  let hasNewModel = false;
  for (const rawModel of incomingModels) {
    const model = rawModel.trim();
    if (!model) {
      continue;
    }
    if (!existingModels.has(model)) {
      hasNewModel = true;
    }
    allUsedModels.add(model);
  }

  if (allUsedModels.size === 0) {
    return {synced: false, updatedModels: 0, warning: null};
  }

  const lastSync = dbManager.getLastPricingSyncTimestamp();
  const isStale =
    lastSync === null || now - lastSync >= PRICING_SYNC_INTERVAL_MS;

  if (!hasNewModel && !isStale) {
    return {synced: false, updatedModels: 0, warning: null};
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? PRICING_FETCH_TIMEOUT_MS;

  try {
    const response = await fetchImpl(LITELLM_PRICING_URL, {
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const statusText = response.statusText ? ` ${response.statusText}` : '';
      throw new Error(`HTTP ${response.status}${statusText}`);
    }

    const payload: unknown = await response.json();
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload)
    ) {
      throw new Error('invalid LiteLLM pricing JSON payload');
    }

    const entries = resolveLiteLlmPricingForModels(
      payload as Record<string, unknown>,
      allUsedModels,
      now,
    );

    dbManager.replaceModelPricing(entries, now);
    hydratePricingCache(entries);

    return {
      synced: true,
      updatedModels: entries.length,
      warning: null,
    };
  } catch (error: unknown) {
    return {
      synced: false,
      updatedModels: 0,
      warning: `Pricing sync failed (${formatPricingErrorDetail(error)}); using cached prices`,
    };
  }
}
