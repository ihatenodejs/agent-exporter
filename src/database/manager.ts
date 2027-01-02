import {type Database} from 'bun:sqlite';

import {aggregateMessagesByDailyUsage} from '../core/aggregator';
import {calculateCost, type CachedModelPricing} from '../core/pricing';
import {matchesProjectFilter} from '../core/project-utils';
import {type UnifiedMessage, type DailyUsage} from '../core/types';

interface MessageRow {
  id: string;
  session_id: string;
  harness: string | null;
  project: string | null;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  cost: number;
  timestamp: number;
  date: string;
}

interface SyncStateRow {
  last_sync_timestamp: number;
  last_message_id: string | null;
}

interface CostRow {
  id: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  cost: number;
}

interface ModelPricingRow {
  model: string;
  input_per_1m: number;
  output_per_1m: number;
  cache_write_per_1m: number;
  cache_read_per_1m: number;
  provider_name: string | null;
  litellm_model: string | null;
  updated_at: number;
}

const normalizeOptionalMetadata = (
  value: string | undefined | null,
): string | null => {
  if (value === undefined || value === null) {
    return null;
  }
  return value.trim().length > 0 ? value : null;
};

export class DatabaseManager {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  insertMessage(message: UnifiedMessage): void {
    const stmt = this.db.prepare(`
      INSERT INTO messages (
        id, session_id, harness, project, provider, model, input_tokens,
        output_tokens, reasoning_tokens, cache_creation_tokens,
        cache_read_tokens, cost, timestamp, date
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        harness = COALESCE(excluded.harness, messages.harness),
        project = COALESCE(excluded.project, messages.project),
        provider = excluded.provider,
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cost = excluded.cost,
        timestamp = excluded.timestamp,
        date = excluded.date
    `);

    stmt.run(
      message.id,
      message.sessionId,
      normalizeOptionalMetadata(message.harness),
      normalizeOptionalMetadata(message.project),
      message.provider,
      message.model,
      message.inputTokens,
      message.outputTokens,
      message.reasoningTokens,
      message.cacheCreationTokens,
      message.cacheReadTokens,
      message.cost,
      message.timestamp,
      message.date,
    );
  }

  insertMessages(messages: UnifiedMessage[]): void {
    this.db.run('BEGIN TRANSACTION');
    try {
      for (const msg of messages) {
        this.insertMessage(msg);
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
  }

  /**
   * Remove legacy usage-entry rows whose IDs did not include the provider segment
   * (`<adapter>-<date>-<model>-<i>`) so re-syncs replace them without duplicates.
   */
  deleteLegacyUsageMessages(adapterName: string, dates: string[]): number {
    const uniqueDates = [...new Set(dates)];
    if (uniqueDates.length === 0) {
      return 0;
    }

    const stmt = this.db.prepare(`
      DELETE FROM messages
      WHERE session_id = ? AND id LIKE ?
    `);

    let deletedCount = 0;
    this.db.run('BEGIN TRANSACTION');
    try {
      for (const date of uniqueDates) {
        const result = stmt.run(
          `${adapterName}-session-${date}`,
          `${adapterName}-${date}-%`,
        );
        deletedCount += result.changes;
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }

    return deletedCount;
  }

  private resolveMatchingProjects(projectFilter: string): string[] | null {
    const trimmedFilter = projectFilter.trim();
    if (!trimmedFilter) {
      return null;
    }

    const rows = this.db
      .prepare(
        `
        SELECT DISTINCT project
        FROM messages
        WHERE project IS NOT NULL AND TRIM(project) != ''
      `,
      )
      .all() as {project: string}[];

    return rows
      .map((row) => row.project)
      .filter((project) => matchesProjectFilter(project, trimmedFilter));
  }

  getMessagesByDateRange(
    startDate: string,
    endDate: string,
    provider?: string,
    project?: string,
  ): UnifiedMessage[] {
    const normalizedProvider = provider?.trim();
    const projectFilter = project?.trim();
    const matchingProjects = projectFilter
      ? this.resolveMatchingProjects(projectFilter)
      : null;
    if (matchingProjects?.length === 0) {
      return [];
    }

    const conditions = ['date >= ?', 'date <= ?'];
    const params: string[] = [startDate, endDate];
    if (normalizedProvider) {
      conditions.push('provider = ?');
      params.push(normalizedProvider);
    }
    if (matchingProjects) {
      conditions.push(
        `project IN (${matchingProjects.map(() => '?').join(', ')})`,
      );
      params.push(...matchingProjects);
    }

    const stmt = this.db.prepare(`
      SELECT * FROM messages
      WHERE ${conditions.join(' AND ')}
      ORDER BY timestamp ASC
    `);
    const rows = stmt.all(...params) as MessageRow[];
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      ...(row.harness ? {harness: row.harness} : {}),
      ...(row.project ? {project: row.project} : {}),
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      cacheCreationTokens: row.cache_creation_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cost: row.cost,
      timestamp: row.timestamp,
      date: row.date,
    }));
  }

  getDailyUsage(
    startDate: string,
    endDate: string,
    provider?: string,
    project?: string,
  ): DailyUsage[] {
    const messages = this.getMessagesByDateRange(
      startDate,
      endDate,
      provider,
      project,
    );
    return aggregateMessagesByDailyUsage(messages);
  }

  getMessageDateBounds(
    provider?: string,
    project?: string,
  ): {earliest: string; latest: string} | null {
    const normalizedProvider = provider?.trim();
    const projectFilter = project?.trim();
    const matchingProjects = projectFilter
      ? this.resolveMatchingProjects(projectFilter)
      : null;
    if (matchingProjects?.length === 0) {
      return null;
    }

    const conditions: string[] = [];
    const params: string[] = [];
    if (normalizedProvider) {
      conditions.push('provider = ?');
      params.push(normalizedProvider);
    }
    if (matchingProjects) {
      conditions.push(
        `project IN (${matchingProjects.map(() => '?').join(', ')})`,
      );
      params.push(...matchingProjects);
    }
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const row = this.db
      .prepare(
        `SELECT MIN(date) AS earliest, MAX(date) AS latest FROM messages ${whereClause}`,
      )
      .get(...params) as {earliest: string | null; latest: string | null};

    if (!row.earliest || !row.latest) return null;

    return {earliest: row.earliest, latest: row.latest};
  }

  getSyncState(
    provider: string,
  ): {lastSyncTimestamp: number; lastMessageId: string | null} | null {
    const stmt = this.db.prepare(`
      SELECT last_sync_timestamp, last_message_id
      FROM sync_state
      WHERE provider = ?
    `);

    const row = stmt.get(provider) as SyncStateRow | null;
    if (!row) return null;

    return {
      lastSyncTimestamp: row.last_sync_timestamp,
      lastMessageId: row.last_message_id,
    };
  }

  updateSyncState(
    provider: string,
    timestamp: number,
    lastMessageId: string,
  ): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO sync_state (provider, last_sync_timestamp, last_message_id)
      VALUES (?, ?, ?)
    `);

    stmt.run(provider, timestamp, lastMessageId);
  }

  isHarnessEnabled(name: string): boolean {
    const stmt = this.db.prepare(`
      SELECT enabled
      FROM harness_state
      WHERE name = ?
    `);

    const row = stmt.get(name) as {enabled: number} | null;
    return row?.enabled === 1;
  }

  setHarnessEnabled(name: string, enabled: boolean): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO harness_state (name, enabled)
      VALUES (?, ?)
    `);

    stmt.run(name, enabled ? 1 : 0);
  }

  getUsedModels(): string[] {
    const rows = this.db
      .prepare(
        `
        SELECT DISTINCT model
        FROM messages
        WHERE TRIM(model) != ''
      `,
      )
      .all() as {model: string}[];

    return rows.map((row) => row.model);
  }

  getCachedModelPricing(): CachedModelPricing[] {
    const rows = this.db
      .prepare(
        `
        SELECT model, input_per_1m, output_per_1m, cache_write_per_1m,
               cache_read_per_1m, provider_name, litellm_model, updated_at
        FROM model_pricing
      `,
      )
      .all() as ModelPricingRow[];

    return rows.map((row) => ({
      model: row.model,
      inputPer1M: row.input_per_1m,
      outputPer1M: row.output_per_1m,
      cacheWritePer1M: row.cache_write_per_1m,
      cacheReadPer1M: row.cache_read_per_1m,
      providerName: row.provider_name ?? undefined,
      litellmModel: row.litellm_model ?? undefined,
      updatedAt: row.updated_at,
    }));
  }

  getLastPricingSyncTimestamp(): number | null {
    const row = this.db
      .prepare(
        `
        SELECT last_sync_timestamp
        FROM pricing_sync_state
        WHERE id = 1
      `,
      )
      .get() as {last_sync_timestamp: number} | null;

    return row?.last_sync_timestamp ?? null;
  }

  replaceModelPricing(entries: CachedModelPricing[], syncedAt: number): void {
    const insertStmt = this.db.prepare(`
      INSERT INTO model_pricing (
        model, input_per_1m, output_per_1m, cache_write_per_1m,
        cache_read_per_1m, provider_name, litellm_model, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const syncStateStmt = this.db.prepare(`
      INSERT OR REPLACE INTO pricing_sync_state (id, last_sync_timestamp)
      VALUES (1, ?)
    `);

    this.db.run('BEGIN TRANSACTION');
    try {
      this.db.run('DELETE FROM model_pricing');
      for (const entry of entries) {
        insertStmt.run(
          entry.model,
          entry.inputPer1M,
          entry.outputPer1M,
          entry.cacheWritePer1M,
          entry.cacheReadPer1M,
          entry.providerName ?? null,
          entry.litellmModel ?? null,
          entry.updatedAt,
        );
      }
      syncStateStmt.run(syncedAt);
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
  }

  /**
   * Recalculate costs for all messages in the database
   * Useful when pricing data has been updated
   * @param recalculateAll - If true, recalculate costs for ALL messages, not just those with missing costs
   */
  recalculateCosts(recalculateAll = false): number {
    const stmt = this.db.prepare(`
      SELECT id, provider, model, input_tokens, output_tokens,
             cache_creation_tokens, cache_read_tokens, cost
      FROM messages
    `);

    const messages = stmt.all() as CostRow[];
    let updatedCount = 0;

    const updateStmt = this.db.prepare(`
      UPDATE messages
      SET cost = ?
      WHERE id = ?
    `);

    this.db.run('BEGIN TRANSACTION');
    try {
      for (const msg of messages) {
        // Skip messages that already have costs unless recalculateAll is true
        if (!recalculateAll && msg.cost > 0) {
          continue;
        }

        const newCost = calculateCost(
          msg.model,
          msg.input_tokens,
          msg.output_tokens,
          msg.cache_creation_tokens,
          msg.cache_read_tokens,
          msg.provider,
        );

        updateStmt.run(newCost, msg.id);
        updatedCount++;
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }

    return updatedCount;
  }

  close(): void {
    this.db.close();
  }
}
