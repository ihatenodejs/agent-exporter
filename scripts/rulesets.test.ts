import {describe, expect, test} from 'bun:test';

import {
  ACTIONS_INTEGRATION_ID,
  GATE_CHECK_NAME,
  buildDesiredRulesets,
  diffRulesets,
  parseRulesetArguments,
  parseRulesetDetail,
  parseRulesetInventory,
  parseRulesetList,
  parseRulesetListPages,
  type LiveRulesetDetail,
} from './rulesets';

function detailFor(fields: Record<string, unknown>): LiveRulesetDetail {
  return parseRulesetDetail(fields);
}

const gateStatusRule = {
  type: 'required_status_checks',
  parameters: {
    required_status_checks: [
      {context: GATE_CHECK_NAME, integration_id: ACTIONS_INTEGRATION_ID},
    ],
  },
};

const conversationRule = {
  type: 'pull_request',
  parameters: {
    required_review_thread_resolution: true,
    required_approving_review_count: 0,
  },
};

function branchRulesetPayload(
  id: number,
  name: string,
  ref: string,
): Record<string, unknown> {
  return {
    id,
    name,
    target: 'branch',
    enforcement: 'active',
    conditions: {ref_name: {include: [ref], exclude: []}},
    rules: [
      {type: 'deletion'},
      {type: 'non_fast_forward'},
      gateStatusRule,
      conversationRule,
    ],
  };
}

function liveInventoryInSync(): LiveRulesetDetail[] {
  return [
    detailFor(
      branchRulesetPayload(1, 'branch-protection-dev', 'refs/heads/dev'),
    ),
    detailFor(
      branchRulesetPayload(2, 'branch-protection-main', 'refs/heads/main'),
    ),
    detailFor({
      id: 3,
      name: 'release-branches',
      target: 'branch',
      enforcement: 'active',
      conditions: {
        ref_name: {
          include: ['refs/heads/release/dev', 'refs/heads/release/main'],
          exclude: [],
        },
      },
      rules: [{type: 'deletion'}, {type: 'non_fast_forward'}, conversationRule],
    }),
    detailFor({
      id: 4,
      name: 'release-tags',
      target: 'tag',
      enforcement: 'active',
      conditions: {ref_name: {include: ['refs/tags/v*'], exclude: []}},
      rules: [{type: 'update'}, {type: 'deletion'}],
    }),
  ];
}

describe('buildDesiredRulesets', () => {
  const desired = buildDesiredRulesets();

  test('covers dev, main, the release branches, and release tags', () => {
    expect(desired.map((ruleset) => ruleset.name)).toEqual([
      'branch-protection-dev',
      'branch-protection-main',
      'release-branches',
      'release-tags',
    ]);
    const includes = desired.flatMap((ruleset) => ruleset.include);
    expect(includes).toEqual([
      'refs/heads/dev',
      'refs/heads/main',
      'refs/heads/release/dev',
      'refs/heads/release/main',
      'refs/tags/v*',
    ]);
  });

  test('requires the gate check from the Actions app on dev and main', () => {
    const [dev, main] = desired;
    for (const ruleset of [dev, main]) {
      const statusRule = ruleset.rules.find(
        (rule) => rule.type === 'required_status_checks',
      );
      expect(statusRule).toEqual({
        type: 'required_status_checks',
        checks: [
          {
            context: 'Test & Build Gate',
            integrationId: ACTIONS_INTEGRATION_ID,
          },
        ],
      });
    }
  });

  test('blocks force pushes and deletion on every branch ruleset', () => {
    for (const ruleset of desired.filter(
      (candidate) => candidate.target === 'branch',
    )) {
      const types = ruleset.rules.map((rule) => rule.type);
      expect(types).toContain('deletion');
      expect(types).toContain('non_fast_forward');
    }
  });

  test('requires conversation resolution before merging', () => {
    for (const ruleset of desired.filter(
      (candidate) => candidate.target === 'branch',
    )) {
      const pullRequest = ruleset.rules.find(
        (rule) => rule.type === 'pull_request',
      );
      expect(pullRequest).toEqual({
        type: 'pull_request',
        requireConversationResolution: true,
        requiredApprovingReviewCount: 0,
      });
    }
  });

  test('keeps tag creation allowed while blocking updates and deletion', () => {
    const tags = desired.find((ruleset) => ruleset.target === 'tag');
    expect(tags?.include).toEqual(['refs/tags/v*']);
    const types = tags?.rules.map((rule) => rule.type);
    expect(types).toContain('update');
    expect(types).toContain('deletion');
    expect(types).not.toContain('creation');
  });

  test('does not require the gate on release branches', () => {
    const release = desired.find(
      (ruleset) => ruleset.name === 'release-branches',
    );
    expect(
      release?.rules.some((rule) => rule.type === 'required_status_checks'),
    ).toBe(false);
  });
});

describe('parseRulesetList', () => {
  test('reads the list payload gh api returns', () => {
    const summaries = parseRulesetList([
      {
        id: 1,
        name: 'branch-protection-dev',
        target: 'branch',
        source_type: 'Repository',
        enforcement: 'active',
      },
      {id: 4, name: 'release-tags', target: 'tag', enforcement: 'evaluate'},
    ]);
    expect(summaries).toEqual([
      {
        id: 1,
        name: 'branch-protection-dev',
        target: 'branch',
        enforcement: 'active',
      },
      {id: 4, name: 'release-tags', target: 'tag', enforcement: 'evaluate'},
    ]);
  });

  test('skips entries without an id or name', () => {
    expect(parseRulesetList([{name: 'no-id'}, {id: 2}, null, 'text'])).toEqual(
      [],
    );
  });

  test('returns an empty list for a non-array payload', () => {
    expect(parseRulesetList({message: 'Not Found'})).toEqual([]);
  });
});

describe('parseRulesetListPages', () => {
  test('flattens slurped pages and keeps rulesets beyond item 30', () => {
    const firstPage = Array.from({length: 30}, (_, index) => ({
      id: index + 1,
      name: `ruleset-${index + 1}`,
      target: 'branch',
      enforcement: 'active',
    }));
    const secondPage = [
      {id: 31, name: 'release-tags', target: 'tag', enforcement: 'active'},
    ];
    const summaries = parseRulesetListPages([firstPage, secondPage]);
    expect(summaries).toHaveLength(31);
    expect(summaries.at(-1)).toEqual({
      id: 31,
      name: 'release-tags',
      target: 'tag',
      enforcement: 'active',
    });
  });

  test('handles an empty or unusable paginated payload', () => {
    expect(parseRulesetListPages([])).toEqual([]);
    expect(parseRulesetListPages({message: 'Not Found'})).toEqual([]);
  });
});

describe('parseRulesetDetail', () => {
  test('reads ref includes, status checks, and conversation resolution', () => {
    const detail = detailFor(branchRulesetPayload(1, 'dev', 'refs/heads/dev'));
    expect(detail.include).toEqual(['refs/heads/dev']);
    expect(detail.exclude).toEqual([]);
    expect(detail.enforcement).toBe('active');
    const statusRule = detail.rules.find(
      (rule) => rule.type === 'required_status_checks',
    );
    expect(statusRule?.statusChecks).toEqual([
      {context: GATE_CHECK_NAME, integrationId: ACTIONS_INTEGRATION_ID},
    ]);
    const pullRequest = detail.rules.find(
      (rule) => rule.type === 'pull_request',
    );
    expect(pullRequest?.requireConversationResolution).toBe(true);
  });

  test('reads ref excludes alongside includes', () => {
    const detail = detailFor({
      ...branchRulesetPayload(1, 'release-branches', 'refs/heads/release/dev'),
      conditions: {
        ref_name: {
          include: ['refs/heads/release/dev', 'refs/heads/release/main'],
          exclude: ['refs/heads/release/*', 'refs/tags/v*'],
        },
      },
    });
    expect(detail.exclude).toEqual(['refs/heads/release/*', 'refs/tags/v*']);
  });

  test('tolerates a ruleset without conditions or rules', () => {
    const detail = detailFor({id: 9, name: 'empty', target: 'branch'});
    expect(detail.include).toEqual([]);
    expect(detail.exclude).toEqual([]);
    expect(detail.rules).toEqual([]);
    expect(detail.enforcement).toBe('');
  });

  test('rejects a payload that is not an object', () => {
    expect(() => parseRulesetDetail([])).toThrow(
      'a ruleset detail must be a JSON object',
    );
  });
});

describe('parseRulesetInventory', () => {
  test('accepts a wrapped and a bare inventory', () => {
    const payload = branchRulesetPayload(
      1,
      'branch-protection-dev',
      'refs/heads/dev',
    );
    expect(parseRulesetInventory({rulesets: [payload]})).toHaveLength(1);
    expect(parseRulesetInventory([payload])).toHaveLength(1);
  });

  test('returns an empty list when nothing usable is present', () => {
    expect(parseRulesetInventory({rulesets: 'nope'})).toEqual([]);
  });
});

describe('diffRulesets', () => {
  test('reports a match when live settings equal the desired state', () => {
    const report = diffRulesets(buildDesiredRulesets(), liveInventoryInSync());
    expect(report.passed).toBe(true);
    expect(report.differences).toEqual([]);
    expect(report.markdown).toContain('**Result:** IN SYNC');
  });

  test('reports a missing ruleset', () => {
    const live = liveInventoryInSync().filter(
      (ruleset) => ruleset.name !== 'release-tags',
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-tags',
        message: 'ruleset is missing; it should target tag refs refs/tags/v*',
      },
    ]);
  });

  test('reports a ruleset that is not enforced', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-main'
        ? {...ruleset, enforcement: 'evaluate'}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {
        ruleset: 'branch-protection-main',
        message: 'enforcement is "evaluate"; expected "active"',
      },
    ]);
  });

  test('reports a missing gate check', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-dev'
        ? {
            ...ruleset,
            rules: ruleset.rules.filter(
              (rule) => rule.type !== 'required_status_checks',
            ),
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'branch-protection-dev',
        message: 'missing required status check "Test & Build Gate"',
      },
    ]);
  });

  test('reports a gate check bound to a different integration', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-main'
        ? {
            ...ruleset,
            rules: [
              {
                type: 'required_status_checks',
                statusChecks: [{context: GATE_CHECK_NAME, integrationId: 1234}],
                requireConversationResolution: undefined,
              },
              ...ruleset.rules.filter(
                (rule) => rule.type !== 'required_status_checks',
              ),
            ],
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences[0]?.message).toContain(
      'is bound to integration 1234',
    );
    expect(report.differences[0]?.message).toContain('Actions app');
  });

  test('reports a gate check with no integration bound', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-dev'
        ? {
            ...ruleset,
            rules: [
              {
                type: 'required_status_checks',
                statusChecks: [
                  {context: GATE_CHECK_NAME, integrationId: undefined},
                ],
                requireConversationResolution: undefined,
              },
              ...ruleset.rules.filter(
                (rule) => rule.type !== 'required_status_checks',
              ),
            ],
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences[0]?.message).toContain('integration unset');
  });

  test('reports a missing force push block', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-branches'
        ? {
            ...ruleset,
            rules: ruleset.rules.filter(
              (rule) => rule.type !== 'non_fast_forward',
            ),
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-branches',
        message: 'missing rule "non_fast_forward"',
      },
    ]);
  });

  test('reports a missing deletion block', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {
            ...ruleset,
            rules: ruleset.rules.filter((rule) => rule.type !== 'deletion'),
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {ruleset: 'release-tags', message: 'missing rule "deletion"'},
    ]);
  });

  test('reports conversation resolution being turned off', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-dev'
        ? {
            ...ruleset,
            rules: ruleset.rules.map((rule) =>
              rule.type === 'pull_request'
                ? {...rule, requireConversationResolution: false}
                : rule,
            ),
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {
        ruleset: 'branch-protection-dev',
        message:
          'pull_request.required_review_thread_resolution is false; expected true',
      },
    ]);
  });

  test('reports a missing pull request rule', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-branches'
        ? {
            ...ruleset,
            rules: ruleset.rules.filter((rule) => rule.type !== 'pull_request'),
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {ruleset: 'release-branches', message: 'missing rule "pull_request"'},
    ]);
  });

  test('reports a missing ref include', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-branches'
        ? {...ruleset, include: ['refs/heads/release/dev']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-branches',
        message: 'missing ref include "refs/heads/release/main"',
      },
    ]);
  });

  test('reports an exclude pattern that removes required release branches', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-branches'
        ? {...ruleset, exclude: ['refs/heads/release/*']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-branches',
        message:
          'ref exclude "refs/heads/release/*" removes required include "refs/heads/release/dev"',
      },
      {
        ruleset: 'release-branches',
        message:
          'ref exclude "refs/heads/release/*" removes required include "refs/heads/release/main"',
      },
    ]);
  });

  test('reports an exact exclude that removes a protected branch', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-dev'
        ? {...ruleset, exclude: ['refs/heads/dev']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'branch-protection-dev',
        message:
          'ref exclude "refs/heads/dev" removes required include "refs/heads/dev"',
      },
    ]);
  });

  test('reports a ** exclude pattern that removes a required include', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {...ruleset, exclude: ['refs/tags/**']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-tags',
        message:
          'ref exclude "refs/tags/**" removes required include "refs/tags/v*"',
      },
    ]);
  });

  test('reports a concrete tag exclude that removes required wildcard tags', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {...ruleset, exclude: ['refs/tags/v1.2.3']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-tags',
        message:
          'ref exclude "refs/tags/v1.2.3" removes required include "refs/tags/v*"',
      },
    ]);
  });

  test('reports a tag glob exclude that removes required wildcard tags', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {...ruleset, exclude: ['refs/tags/v1.*']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(false);
    expect(report.differences).toEqual([
      {
        ruleset: 'release-tags',
        message:
          'ref exclude "refs/tags/v1.*" removes required include "refs/tags/v*"',
      },
    ]);
  });

  test('accepts a tag exclude pattern for a disjoint prefix', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {...ruleset, exclude: ['refs/tags/other*']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(true);
    expect(report.differences).toEqual([]);
  });

  test('accepts an exclude pattern that does not overlap required includes', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'branch-protection-main'
        ? {...ruleset, exclude: ['refs/heads/feature/*']}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(true);
    expect(report.differences).toEqual([]);
  });

  test('reports a tag ruleset that targets branches', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {...ruleset, target: 'branch'}
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.differences).toEqual([
      {ruleset: 'release-tags', message: 'target is "branch"; expected "tag"'},
    ]);
  });

  test('treats extra live rules as notes, not failures', () => {
    const live = liveInventoryInSync().map((ruleset) =>
      ruleset.name === 'release-tags'
        ? {
            ...ruleset,
            rules: [
              ...ruleset.rules,
              {
                type: 'creation',
                statusChecks: [],
                requireConversationResolution: undefined,
              },
            ],
          }
        : ruleset,
    );
    const report = diffRulesets(buildDesiredRulesets(), live);
    expect(report.passed).toBe(true);
    expect(report.notes).toEqual(['release-tags: also has rule "creation"']);
  });

  test('renders a drift table in the summary', () => {
    const report = diffRulesets(buildDesiredRulesets(), []);
    expect(report.markdown).toContain('| Ruleset | Difference |');
    expect(report.markdown).toContain('**Result:** DRIFT');
    expect(report.markdown).toContain('apply the changes by hand');
  });
});

describe('parseRulesetArguments', () => {
  test('defaults to a read-only report', () => {
    expect(parseRulesetArguments([])).toEqual({
      repo: undefined,
      input: undefined,
      json: false,
      help: false,
    });
  });

  test('parses the documented options', () => {
    expect(parseRulesetArguments(['--repo', 'owner/repo']).repo).toBe(
      'owner/repo',
    );
    expect(parseRulesetArguments(['--input', 'inventory.json']).input).toBe(
      'inventory.json',
    );
    expect(parseRulesetArguments(['--json']).json).toBe(true);
    expect(parseRulesetArguments(['-h']).help).toBe(true);
  });

  test('refuses every mutating flag', () => {
    for (const flag of ['--apply', '--write', '--fix']) {
      expect(() => parseRulesetArguments([flag])).toThrow(
        `${flag} is not supported: this script is read-only and never changes live rulesets`,
      );
    }
  });

  test('rejects unknown arguments and missing values', () => {
    expect(() => parseRulesetArguments(['--merge'])).toThrow(
      'unknown argument: --merge',
    );
    expect(() => parseRulesetArguments(['--repo'])).toThrow(
      '--repo requires a value',
    );
  });
});
