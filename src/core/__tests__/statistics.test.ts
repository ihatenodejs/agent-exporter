import {describe, expect, it} from 'bun:test';

import {computeUsageSummary} from '../statistics';

import type {DailyUsage, UnifiedMessage} from '../types';

describe('computeUsageSummary', () => {
  it('aggregates message usage and merges it with daily summaries', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'm1',
        sessionId: 's1',
        provider: 'openai',
        model: 'gpt-4',
        inputTokens: 100,
        outputTokens: 60,
        reasoningTokens: 0,
        cacheCreationTokens: 5,
        cacheReadTokens: 0,
        cost: 0.25,
        timestamp: Date.UTC(2024, 0, 1),
        date: '2024-01-01',
      },
      {
        id: 'm2',
        sessionId: 's1',
        provider: 'openai',
        model: 'gpt-4',
        inputTokens: 70,
        outputTokens: 40,
        reasoningTokens: 0,
        cacheCreationTokens: 5,
        cacheReadTokens: 0,
        cost: 0.25,
        timestamp: Date.UTC(2024, 0, 2),
        date: '2024-01-02',
      },
      {
        id: 'm3',
        sessionId: 's2',
        provider: 'anthropic',
        model: 'claude-3',
        inputTokens: 80,
        outputTokens: 60,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.75,
        timestamp: Date.UTC(2024, 0, 3),
        date: '2024-01-03',
      },
      {
        id: 'm4',
        sessionId: 's3',
        provider: 'openai',
        model: 'gpt-4.1',
        inputTokens: 40,
        outputTokens: 20,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 10,
        cost: 0.25,
        timestamp: Date.UTC(2024, 0, 3),
        date: '2024-01-03',
      },
    ];

    const dailyUsage: DailyUsage[] = [
      {
        date: '2024-01-01',
        inputTokens: 150,
        outputTokens: 100,
        cacheCreationTokens: 10,
        cacheReadTokens: 5,
        totalTokens: 265,
        totalCost: 1.2,
        modelsUsed: ['openai:gpt-4'],
        modelBreakdowns: [],
      },
      {
        date: '2024-01-02',
        inputTokens: 80,
        outputTokens: 40,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 120,
        totalCost: 0,
        modelsUsed: [],
        modelBreakdowns: [],
      },
      {
        date: '2024-01-03',
        inputTokens: 60,
        outputTokens: 50,
        cacheCreationTokens: 5,
        cacheReadTokens: 0,
        totalTokens: 115,
        totalCost: 0.9,
        modelsUsed: ['anthropic:claude-3'],
        modelBreakdowns: [],
      },
    ];

    const summary = computeUsageSummary(messages, dailyUsage);

    expect(summary.messageCount).toBe(4);
    expect(summary.totals.totalCost).toBeCloseTo(2.1, 5);
    expect(summary.totals.totalTokens).toBe(500);
    expect(summary.activeDays).toBe(2);
    expect(summary.totalDays).toBe(3);
    expect(summary.averageDailyCost).toBeCloseTo(0.7, 5);
    expect(summary.averageDailyTokens).toBeCloseTo(166.6667, 4);

    expect(summary.providerRows).toHaveLength(2);
    expect(summary.providerRows[0]).toMatchObject({
      name: 'codex',
      messageCount: 3,
      inputTokens: 210,
      outputTokens: 120,
      cacheCreationTokens: 10,
      cacheReadTokens: 10,
      totalTokens: 350,
      totalCost: 0.75,
    });
    expect(summary.providerRows[1]).toMatchObject({
      name: 'anthropic',
      messageCount: 1,
      totalTokens: 140,
      totalCost: 0.75,
    });

    expect(summary.modelRows.map((row) => row.name)).toEqual([
      'claude-3',
      'gpt-4',
      'gpt-4.1',
    ]);
    expect(summary.modelRows[1]).toMatchObject({
      name: 'gpt-4',
      messageCount: 2,
      totalTokens: 280,
      totalCost: 0.5,
    });
    expect(summary.harnessRows).toEqual([]);
  });

  it('aggregates harness totals and per-harness provider breakdowns', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'h1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        inputTokens: 1000,
        outputTokens: 200,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 500,
        cost: 0.3,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
      {
        id: 'h2',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'openai-codex',
        model: 'gpt-6.1-terra',
        inputTokens: 500,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 1.2,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
      {
        id: 'h3',
        sessionId: 's2',
        harness: 'opencode',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        inputTokens: 200,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.1,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.harnessRows.map((row) => row.name)).toEqual([
      'oh-my-pi',
      'opencode',
    ]);
    expect(summary.harnessRows[0]).toMatchObject({
      name: 'oh-my-pi',
      messageCount: 2,
      totalTokens: 2300,
      totalCost: 1.5,
      activeDays: 1,
    });
    expect(summary.harnessRows[0]?.providers.map((p) => p.name)).toEqual([
      'openai-codex',
      'opencode-go',
    ]);
    expect(summary.providerRows.map((p) => p.name)).toEqual([
      'openai-codex',
      'opencode-go',
    ]);
    expect(summary.providerRows[1]).toMatchObject({
      name: 'opencode-go',
      messageCount: 2,
      totalCost: 0.4,
    });
  });

  it('groups google-antigravity and legacy antigravity under Antigravity (Local)', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'ag-1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'google-antigravity',
        model: 'gemini-3.8-flash',
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.5,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
      {
        id: 'ag-2',
        sessionId: 's2',
        harness: 'antigravity',
        provider: 'Antigravity (Local)',
        model: 'gemini-3.8-flash',
        inputTokens: 200,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 1.0,
        timestamp: Date.UTC(2026, 11, 4),
        date: '2026-12-04',
      },
      {
        id: 'ag-3',
        sessionId: 's3',
        harness: 'antigravity',
        provider: 'Antigravity (goomsha123@gmail.com)',
        model: 'gemini-4-hydrogen',
        inputTokens: 50,
        outputTokens: 25,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.25,
        timestamp: Date.UTC(2026, 11, 4),
        date: '2026-12-04',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.providerRows.map((p) => p.name)).toEqual([
      'Antigravity (Local)',
      'Antigravity (goomsha123@gmail.com)',
    ]);
    expect(summary.providerRows[0]).toMatchObject({
      name: 'Antigravity (Local)',
      messageCount: 2,
      totalTokens: 450,
      totalCost: 1.5,
      activeDays: 2,
    });
  });

  it('groups mistral from oh-my-pi and mistral-vibe under Mistral Vibe', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'mv-1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'mistral',
        model: 'mistral-large-4-0',
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.4,
        timestamp: Date.UTC(2026, 11, 8),
        date: '2026-12-08',
      },
      {
        id: 'mv-2',
        sessionId: 's2',
        harness: 'mistral-vibe',
        provider: 'Mistral Vibe',
        model: 'deepseek-v4-1-flash-1017',
        inputTokens: 200,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.6,
        timestamp: Date.UTC(2026, 11, 9),
        date: '2026-12-09',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.providerRows).toHaveLength(1);
    expect(summary.providerRows[0]).toMatchObject({
      name: 'Mistral Vibe',
      messageCount: 2,
      totalTokens: 450,
      totalCost: 1.0,
      activeDays: 2,
    });
  });
});
