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
      name: 'openai',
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
    expect(summary.projectRows).toEqual([]);
  });

  it('keeps Oh My Pi OpenAI usage separate from Codex usage', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'omp-openai-1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'openai',
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.4,
        timestamp: Date.UTC(2026, 11, 10),
        date: '2026-12-10',
      },
      {
        id: 'codex-1',
        sessionId: 's2',
        harness: 'codex',
        provider: 'codex',
        model: 'gpt-5-codex',
        inputTokens: 2000,
        outputTokens: 200,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 1.2,
        timestamp: Date.UTC(2026, 11, 10),
        date: '2026-12-10',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.providerRows.map((row) => row.name)).toEqual([
      'codex',
      'openai',
    ]);
    expect(summary.providerRows[0]).toMatchObject({
      name: 'codex',
      messageCount: 1,
      totalTokens: 2200,
      totalCost: 1.2,
    });
    expect(summary.providerRows[1]).toMatchObject({
      name: 'openai',
      messageCount: 1,
      totalTokens: 1100,
      totalCost: 0.4,
    });
    expect(
      summary.harnessRows
        .find((row) => row.name === 'oh-my-pi')
        ?.providers.map((row) => row.name),
    ).toEqual(['openai']);
    expect(
      summary.harnessRows
        .find((row) => row.name === 'codex')
        ?.providers.map((row) => row.name),
    ).toEqual(['codex']);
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
        provider: 'Antigravity (account@example.com)',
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
      {
        id: 'ag-4',
        sessionId: 's4',
        harness: 'antigravity',
        provider: 'antigravity',
        model: 'gemini-3.8-flash',
        inputTokens: 50,
        outputTokens: 25,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.25,
        timestamp: Date.UTC(2026, 11, 5),
        date: '2026-12-05',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.providerRows.map((p) => p.name)).toEqual([
      'Antigravity (Local)',
      'Antigravity (account@example.com)',
    ]);
    expect(summary.providerRows[0]).toMatchObject({
      name: 'Antigravity (Local)',
      messageCount: 3,
      totalTokens: 525,
      totalCost: 1.75,
      activeDays: 3,
    });
    expect(summary.providerRows[1]).toMatchObject({
      name: 'Antigravity (account@example.com)',
      messageCount: 1,
      totalTokens: 75,
      totalCost: 0.25,
      activeDays: 1,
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

  it('aggregates projectRows across harnesses, providers, and models by canonical project path', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'p1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        project: '/repo/alpha',
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheCreationTokens: 10,
        cacheReadTokens: 20,
        cost: 0.5,
        timestamp: Date.UTC(2026, 11, 1),
        date: '2026-12-01',
      },
      {
        id: 'p2',
        sessionId: 's2',
        harness: 'opencode',
        provider: 'anthropic',
        model: 'claude-4',
        project: '/repo/alpha',
        inputTokens: 200,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.75,
        timestamp: Date.UTC(2026, 11, 2),
        date: '2026-12-02',
      },
      {
        id: 'p3',
        sessionId: 's3',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        project: '/repo/alpha',
        inputTokens: 50,
        outputTokens: 25,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.25,
        timestamp: Date.UTC(2026, 11, 2),
        date: '2026-12-02',
      },
      {
        id: 'p4',
        sessionId: 's4',
        harness: 'opencode',
        provider: 'opencode-go',
        model: 'gpt-4.1',
        project: '/repo/beta',
        inputTokens: 40,
        outputTokens: 20,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.1,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.projectRows.map((row) => row.name)).toEqual([
      '/repo/alpha',
      '/repo/beta',
    ]);
    expect(summary.projectRows[0]).toMatchObject({
      name: '/repo/alpha',
      messageCount: 3,
      inputTokens: 350,
      outputTokens: 175,
      cacheCreationTokens: 10,
      cacheReadTokens: 20,
      totalTokens: 555,
      totalCost: 1.5,
      activeDays: 2,
    });
    expect(summary.projectRows[1]).toMatchObject({
      name: '/repo/beta',
      messageCount: 1,
      totalTokens: 60,
      totalCost: 0.1,
      activeDays: 1,
    });
  });

  it('groups projects by exact stored path and ignores only blank paths', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'space-1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '/work/alpha',
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.5,
        timestamp: Date.UTC(2026, 11, 6),
        date: '2026-12-06',
      },
      {
        id: 'space-2',
        sessionId: 's2',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '/work/alpha ',
        inputTokens: 30,
        outputTokens: 20,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.25,
        timestamp: Date.UTC(2026, 11, 6),
        date: '2026-12-06',
      },
      {
        id: 'space-3',
        sessionId: 's3',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '   ',
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.1,
        timestamp: Date.UTC(2026, 11, 6),
        date: '2026-12-06',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.projectRows.map((row) => row.name)).toEqual([
      '/work/alpha',
      '/work/alpha ',
    ]);
    expect(summary.projectRows[0]).toMatchObject({
      name: '/work/alpha',
      messageCount: 1,
      totalTokens: 150,
      totalCost: 0.5,
    });
    expect(summary.projectRows[1]).toMatchObject({
      name: '/work/alpha ',
      messageCount: 1,
      totalTokens: 50,
      totalCost: 0.25,
    });
  });

  it('sorts projectRows by cost descending, then tokens descending', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'sort-1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '/repo/low-cost-high-tokens',
        inputTokens: 1000,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.2,
        timestamp: Date.UTC(2026, 11, 1),
        date: '2026-12-01',
      },
      {
        id: 'sort-2',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '/repo/tie-low-tokens',
        inputTokens: 10,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.5,
        timestamp: Date.UTC(2026, 11, 1),
        date: '2026-12-01',
      },
      {
        id: 'sort-3',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '/repo/tie-high-tokens',
        inputTokens: 500,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.5,
        timestamp: Date.UTC(2026, 11, 1),
        date: '2026-12-01',
      },
      {
        id: 'sort-4',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '/repo/top-cost',
        inputTokens: 1,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 1.0,
        timestamp: Date.UTC(2026, 11, 1),
        date: '2026-12-01',
      },
    ];

    const summary = computeUsageSummary(messages, []);

    expect(summary.projectRows.map((row) => row.name)).toEqual([
      '/repo/top-cost',
      '/repo/tie-high-tokens',
      '/repo/tie-low-tokens',
      '/repo/low-cost-high-tokens',
    ]);
  });

  it('omits messages with missing, empty, or whitespace-only project from projectRows', () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'omit-1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        inputTokens: 100,
        outputTokens: 10,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.4,
        timestamp: Date.UTC(2026, 11, 1),
        date: '2026-12-01',
      },
      {
        id: 'omit-2',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'm1',
        project: '',
        inputTokens: 200,
        outputTokens: 20,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.3,
        timestamp: Date.UTC(2026, 11, 2),
        date: '2026-12-02',
      },
      {
        id: 'omit-3',
        sessionId: 's2',
        harness: 'opencode',
        provider: 'anthropic',
        model: 'm2',
        project: '   ',
        inputTokens: 300,
        outputTokens: 30,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.75,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
    ];

    const dailyUsage: DailyUsage[] = [
      {
        date: '2026-12-01',
        inputTokens: 600,
        outputTokens: 60,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 660,
        totalCost: 1.45,
        modelsUsed: [],
        modelBreakdowns: [],
      },
    ];

    const summary = computeUsageSummary(messages, dailyUsage);

    expect(summary.projectRows).toEqual([]);
    expect(summary.messageCount).toBe(3);
    expect(summary.totals.totalCost).toBeCloseTo(1.45, 5);
    expect(summary.totals.totalTokens).toBe(660);
    expect(summary.harnessRows.map((row) => row.name)).toEqual([
      'opencode',
      'oh-my-pi',
    ]);
    expect(summary.harnessRows[1]).toMatchObject({
      name: 'oh-my-pi',
      messageCount: 2,
      totalTokens: 330,
      totalCost: 0.7,
      activeDays: 2,
    });
    expect(summary.providerRows.map((row) => row.name)).toEqual([
      'anthropic',
      'opencode-go',
    ]);
    expect(summary.providerRows[0]).toMatchObject({
      name: 'anthropic',
      messageCount: 1,
      totalTokens: 330,
      totalCost: 0.75,
    });
    expect(summary.modelRows.map((row) => row.name)).toEqual(['m2', 'm1']);
    expect(summary.modelRows[1]).toMatchObject({
      name: 'm1',
      messageCount: 2,
      totalTokens: 330,
      totalCost: 0.7,
      activeDays: 2,
    });
  });
});
