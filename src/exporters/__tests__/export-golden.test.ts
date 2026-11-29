import {mkdtemp, readFile, rm} from 'fs/promises';
import {tmpdir} from 'os';
import {join} from 'path';

import {describe, expect, it} from 'bun:test';

import {DatabaseManager} from '../../database/manager';
import {initializeDatabase} from '../../database/schema';
import {CCUsageExporter} from '../ccusage';
import {JSONExporter} from '../json';

import type {CCUsageExport, UnifiedMessage} from '../../core/types';

const fixtureRoot = join(import.meta.dir, '..', '__fixtures__');

const readGolden = async (name: string): Promise<string> => {
  const text = await readFile(join(fixtureRoot, name), 'utf8');
  return text.replace(/\n$/, '');
};

const readSeedMessages = async (): Promise<UnifiedMessage[]> =>
  JSON.parse(
    await readFile(join(fixtureRoot, 'messages.json'), 'utf8'),
  ) as UnifiedMessage[];

interface SeededExport {
  readonly ccusage: string;
  readonly grouped: string;
}

/**
 * Runs both exporters against a temporary database seeded with the golden
 * fixture messages. Nothing deck-wide is touched: the database lives in a
 * throwaway directory.
 */
const runExporters = async (
  messages: UnifiedMessage[],
): Promise<SeededExport> => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-exporter-golden-'));
  try {
    const manager = new DatabaseManager(
      initializeDatabase(join(directory, 'golden.db')),
    );
    try {
      manager.insertMessages(messages);
      return {
        ccusage: new CCUsageExporter(manager).exportToString(),
        grouped: new JSONExporter(manager).exportToString(),
      };
    } finally {
      manager.close();
    }
  } finally {
    await rm(directory, {force: true, recursive: true});
  }
};

describe('export goldens', () => {
  it('matches the CCUsage golden byte for byte', async () => {
    const output = await runExporters(await readSeedMessages());

    expect(output.ccusage).toBe(await readGolden('ccusage.golden.txt'));
  });

  it('matches the provider-grouped JSON golden byte for byte', async () => {
    const output = await runExporters(await readSeedMessages());

    expect(output.grouped).toBe(await readGolden('json.golden.txt'));
  });

  it('matches the empty database golden and keeps zeroed totals', async () => {
    const output = await runExporters([]);

    expect(output.ccusage).toBe(await readGolden('ccusage-empty.golden.txt'));
    expect(JSON.parse(output.grouped)).toEqual({});
  });

  it('is deterministic across repeated exports and reordered inserts', async () => {
    const messages = await readSeedMessages();
    const first = await runExporters(messages);
    const second = await runExporters(messages);
    const reordered = await runExporters([...messages].reverse());

    expect(second.ccusage).toBe(first.ccusage);
    expect(second.grouped).toBe(first.grouped);
    expect(reordered.ccusage).toBe(first.ccusage);
    expect(reordered.grouped).toBe(first.grouped);
  });

  it('serializes stable field names and JSON types', async () => {
    const output = await runExporters(await readSeedMessages());
    const parsed = JSON.parse(output.ccusage) as CCUsageExport;

    expect(Object.keys(parsed)).toEqual(['daily', 'totals']);
    expect(Object.keys(parsed.totals)).toEqual([
      'inputTokens',
      'outputTokens',
      'cacheCreationTokens',
      'cacheReadTokens',
      'totalCost',
      'totalTokens',
    ]);
    expect(Object.keys(parsed.daily[0])).toEqual([
      'date',
      'inputTokens',
      'outputTokens',
      'cacheCreationTokens',
      'cacheReadTokens',
      'totalTokens',
      'totalCost',
      'modelsUsed',
      'modelBreakdowns',
    ]);
    expect(Object.keys(parsed.daily[0].modelBreakdowns[0])).toEqual([
      'modelName',
      'inputTokens',
      'outputTokens',
      'cacheCreationTokens',
      'cacheReadTokens',
      'cost',
    ]);

    for (const value of Object.values(parsed.totals)) {
      expect(typeof value).toBe('number');
    }
    expect(parsed.daily.map((day) => day.date)).toEqual([
      '2024-03-05',
      '2024-03-06',
    ]);
    expect(Array.isArray(parsed.daily[0].modelsUsed)).toBe(true);
  });

  it('groups by the stored date across a midnight boundary without bleeding tokens', async () => {
    const run = await runExporters(await readSeedMessages());
    const parsed = JSON.parse(run.ccusage) as CCUsageExport;

    const fifthOfMarch = parsed.daily.find((day) => day.date === '2024-03-05');
    const sixthOfMarch = parsed.daily.find((day) => day.date === '2024-03-06');

    expect(fifthOfMarch?.inputTokens).toBe(3000);
    expect(fifthOfMarch?.cacheReadTokens).toBe(200);
    expect(sixthOfMarch?.inputTokens).toBe(10);
    expect(sixthOfMarch?.totalTokens).toBe(15);
    expect(parsed.totals.inputTokens).toBe(
      (fifthOfMarch?.inputTokens ?? 0) + (sixthOfMarch?.inputTokens ?? 0),
    );
  });

  it('uses the persisted date column even when the timestamp is on another day', async () => {
    const mismatched: UnifiedMessage = {
      id: 'golden-mismatched-date',
      sessionId: 'golden-session-mismatched',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cost: 0.5,
      timestamp: 1_709_632_800_000,
      date: '2030-01-01',
    };

    const run = await runExporters([mismatched]);
    const parsed = JSON.parse(run.ccusage) as CCUsageExport;

    expect(parsed.daily.map((day) => day.date)).toEqual(['2030-01-01']);
  });

  it('writes the golden payload to an explicit output path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-exporter-write-'));
    try {
      const manager = new DatabaseManager(
        initializeDatabase(join(directory, 'write.db')),
      );
      try {
        manager.insertMessages(await readSeedMessages());
        const outputPath = join(directory, 'usage.json');

        const written = await new CCUsageExporter(manager).export({outputPath});

        expect(written).toBe(outputPath);
        const content = await readFile(written, 'utf8');
        expect(content.replace(/\n$/, '')).toBe(
          await readGolden('ccusage.golden.txt'),
        );
      } finally {
        manager.close();
      }
    } finally {
      await rm(directory, {force: true, recursive: true});
    }
  });
});
