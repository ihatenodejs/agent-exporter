import {appendFile, readFile} from 'node:fs/promises';

/**
 * Read-only ruleset inventory and desired-state diff.
 *
 * The desired state below is the branch and tag protection this repository
 * expects: `dev` and `main` require the `Test & Build Gate` check from the
 * Actions app, release branches require conversation resolution, and release
 * tags cannot be updated or deleted after creation. The script only ever reads:
 * it lists rulesets with `gh api`, compares them against the desired state, and
 * prints the differences. It never creates, updates, or deletes a ruleset, and
 * it has no flag that would.
 *
 * Exit codes match `bun run deps:check`:
 *   0  live settings match the desired state
 *   1  the inventory could not be read
 *   2  drift: the live settings differ from the desired state
 */

/** GitHub's Actions app integration id, the source of every required check. */
export const ACTIONS_INTEGRATION_ID = 15368;

/** The single required status check for `dev` and `main`. */
export const GATE_CHECK_NAME = 'Test & Build Gate';

export type RulesetTarget = 'branch' | 'tag';

export interface DesiredStatusCheck {
  readonly context: string;
  readonly integrationId: number | undefined;
}

export type DesiredRule =
  | {readonly type: 'deletion'}
  | {readonly type: 'non_fast_forward'}
  | {readonly type: 'creation'}
  | {readonly type: 'update'}
  | {
      readonly type: 'required_status_checks';
      readonly checks: readonly DesiredStatusCheck[];
    }
  | {
      readonly type: 'pull_request';
      readonly requireConversationResolution: boolean;
      readonly requiredApprovingReviewCount: number;
    };

export interface DesiredRuleset {
  readonly name: string;
  readonly target: RulesetTarget;
  readonly include: readonly string[];
  readonly purpose: string;
  readonly rules: readonly DesiredRule[];
}

export interface LiveStatusCheck {
  readonly context: string;
  readonly integrationId: number | undefined;
}

export interface LiveRule {
  readonly type: string;
  readonly statusChecks: readonly LiveStatusCheck[];
  readonly requireConversationResolution: boolean | undefined;
}

export interface LiveRulesetSummary {
  readonly id: number;
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
}

export interface LiveRulesetDetail extends LiveRulesetSummary {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly rules: readonly LiveRule[];
}

export interface RulesetDifference {
  readonly ruleset: string;
  readonly message: string;
}

export interface RulesetReport {
  readonly passed: boolean;
  readonly differences: readonly RulesetDifference[];
  readonly notes: readonly string[];
  readonly markdown: string;
}

function pullRequestRule(requireConversationResolution: boolean): DesiredRule {
  return {
    type: 'pull_request',
    requireConversationResolution,
    requiredApprovingReviewCount: 0,
  };
}

function branchRuleset(name: string, include: string[]): DesiredRuleset {
  return {
    name,
    target: 'branch',
    include,
    purpose: 'integrate through pull requests only',
    rules: [
      {type: 'deletion'},
      {type: 'non_fast_forward'},
      {
        type: 'required_status_checks',
        checks: [
          {context: GATE_CHECK_NAME, integrationId: ACTIONS_INTEGRATION_ID},
        ],
      },
      pullRequestRule(true),
    ],
  };
}

export function buildDesiredRulesets(): DesiredRuleset[] {
  return [
    branchRuleset('branch-protection-dev', ['refs/heads/dev']),
    branchRuleset('branch-protection-main', ['refs/heads/main']),
    {
      name: 'release-branches',
      target: 'branch',
      include: ['refs/heads/release/dev', 'refs/heads/release/main'],
      purpose:
        'permanent release branches accept updates only via promotion and metadata sync',
      rules: [
        {type: 'deletion'},
        {type: 'non_fast_forward'},
        pullRequestRule(true),
      ],
    },
    {
      name: 'release-tags',
      target: 'tag',
      include: ['refs/tags/v*'],
      purpose: 'a published release tag is immutable once created',
      rules: [
        // Creation stays allowed so `release.yml` can cut a tag. Updating or
        // deleting an existing release tag is what must not happen.
        {type: 'update'},
        {type: 'deletion'},
      ],
    },
  ];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' ? value : undefined;
}

export function parseRulesetList(value: unknown): LiveRulesetSummary[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: readonly unknown[] = value;
  const summaries: LiveRulesetSummary[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record === undefined) {
      continue;
    }
    const id = readNumber(record, 'id');
    const name = readString(record, 'name');
    if (id === undefined || name === '') {
      continue;
    }
    summaries.push({
      id,
      name,
      target: readString(record, 'target'),
      enforcement: readString(record, 'enforcement'),
    });
  }
  return summaries;
}

/**
 * Flattens the page arrays returned by `gh api --paginate --slurp` and parses
 * every ruleset summary across all pages.
 */
export function parseRulesetListPages(value: unknown): LiveRulesetSummary[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const pages: readonly unknown[] = value;
  const flattened: unknown[] = [];
  for (const page of pages) {
    if (Array.isArray(page)) {
      const entries: readonly unknown[] = page;
      flattened.push(...entries);
    } else {
      flattened.push(page);
    }
  }
  return parseRulesetList(flattened);
}

function readStatusChecks(rule: Record<string, unknown>): LiveStatusCheck[] {
  const parameters = asRecord(rule.parameters);
  const checks = parameters?.required_status_checks;
  if (!Array.isArray(checks)) {
    return [];
  }
  const entries: readonly unknown[] = checks;
  const parsed: LiveStatusCheck[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record === undefined) {
      continue;
    }
    const context = readString(record, 'context');
    if (context === '') {
      continue;
    }
    parsed.push({context, integrationId: readNumber(record, 'integration_id')});
  }
  return parsed;
}

function readRules(record: Record<string, unknown>): LiveRule[] {
  const rules = record.rules;
  if (!Array.isArray(rules)) {
    return [];
  }
  const entries: readonly unknown[] = rules;
  const parsed: LiveRule[] = [];
  for (const entry of entries) {
    const rule = asRecord(entry);
    if (rule === undefined) {
      continue;
    }
    const type = readString(rule, 'type');
    if (type === '') {
      continue;
    }
    if (type === 'required_status_checks') {
      parsed.push({
        type,
        statusChecks: readStatusChecks(rule),
        requireConversationResolution: undefined,
      });
      continue;
    }
    if (type === 'pull_request') {
      const parameters = asRecord(rule.parameters);
      const resolution =
        parameters === undefined
          ? undefined
          : parameters.required_review_thread_resolution;
      parsed.push({
        type,
        statusChecks: [],
        requireConversationResolution:
          typeof resolution === 'boolean' ? resolution : undefined,
      });
      continue;
    }
    parsed.push({
      type,
      statusChecks: [],
      requireConversationResolution: undefined,
    });
  }
  return parsed;
}

function readRefPatterns(
  record: Record<string, unknown>,
  key: 'include' | 'exclude',
): string[] {
  const conditions = asRecord(record.conditions);
  const refName = asRecord(conditions?.ref_name);
  const patterns = refName?.[key];
  if (!Array.isArray(patterns)) {
    return [];
  }
  const entries: readonly unknown[] = patterns;
  return entries.filter((entry): entry is string => typeof entry === 'string');
}

export function parseRulesetDetail(value: unknown): LiveRulesetDetail {
  const record = asRecord(value);
  if (record === undefined) {
    throw new Error('a ruleset detail must be a JSON object');
  }
  return {
    id: readNumber(record, 'id') ?? 0,
    name: readString(record, 'name'),
    target: readString(record, 'target'),
    enforcement: readString(record, 'enforcement'),
    include: readRefPatterns(record, 'include'),
    exclude: readRefPatterns(record, 'exclude'),
    rules: readRules(record),
  };
}

/** Accepts `{rulesets: [...]}` or a bare array of ruleset details. */
export function parseRulesetInventory(value: unknown): LiveRulesetDetail[] {
  const record = asRecord(value);
  const entries = record?.rulesets ?? value;
  if (!Array.isArray(entries)) {
    return [];
  }
  const list: readonly unknown[] = entries;
  return list.map((entry) => parseRulesetDetail(entry));
}

function diffStatusChecks(
  rulesetName: string,
  rule: {readonly checks: readonly DesiredStatusCheck[]},
  actual: LiveRulesetDetail,
  differences: RulesetDifference[],
): void {
  const liveChecks = actual.rules
    .filter((candidate) => candidate.type === 'required_status_checks')
    .flatMap((candidate) => candidate.statusChecks);
  for (const check of rule.checks) {
    const match = liveChecks.find(
      (candidate) => candidate.context === check.context,
    );
    if (match === undefined) {
      differences.push({
        ruleset: rulesetName,
        message: `missing required status check "${check.context}"`,
      });
      continue;
    }
    if (
      check.integrationId !== undefined &&
      match.integrationId !== check.integrationId
    ) {
      const source = match.integrationId ?? 'unset';
      differences.push({
        ruleset: rulesetName,
        message: `required check "${check.context}" is bound to integration ${source}; expected the Actions app (${check.integrationId})`,
      });
    }
  }
}

function diffPullRequestRule(
  rulesetName: string,
  rule: {
    readonly requireConversationResolution: boolean;
    readonly requiredApprovingReviewCount: number;
  },
  actual: LiveRulesetDetail,
  differences: RulesetDifference[],
): void {
  const liveRule = actual.rules.find(
    (candidate) => candidate.type === 'pull_request',
  );
  if (liveRule === undefined) {
    differences.push({
      ruleset: rulesetName,
      message: 'missing rule "pull_request"',
    });
    return;
  }
  if (
    liveRule.requireConversationResolution !==
    rule.requireConversationResolution
  ) {
    differences.push({
      ruleset: rulesetName,
      message: `pull_request.required_review_thread_resolution is ${String(liveRule.requireConversationResolution)}; expected ${String(rule.requireConversationResolution)}`,
    });
  }
}

/**
 * GitHub ref patterns treat `*` as a single path segment and `**` as any
 * characters including `/`. Other glob syntax is matched literally instead of
 * guessing broader ruleset semantics.
 */
type RefPatternToken =
  | {readonly kind: 'literal'; readonly character: string}
  | {readonly kind: 'any'}
  | {readonly kind: 'segment'}
  | {readonly kind: 'recursive'};

function parseRefPattern(pattern: string): RefPatternToken[] {
  const tokens: RefPatternToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern.charAt(index);
    if (character === '*') {
      if (pattern.charAt(index + 1) === '*') {
        while (pattern.charAt(index + 1) === '*') {
          index += 1;
        }
        tokens.push({kind: 'recursive'});
      } else {
        tokens.push({kind: 'segment'});
      }
      continue;
    }
    if (character === '?') {
      tokens.push({kind: 'any'});
      continue;
    }
    tokens.push({kind: 'literal', character});
  }
  return tokens;
}

function refTokenNextIndex(
  token: RefPatternToken,
  index: number,
  character: string,
): number {
  switch (token.kind) {
    case 'literal':
      return token.character === character ? index + 1 : -1;
    case 'any':
      return character === '/' ? -1 : index + 1;
    case 'segment':
      return character === '/' ? -1 : index;
    case 'recursive':
      return index;
  }
}

/**
 * Reports whether two ref patterns can match a common ref. The comparison walks
 * both patterns together over a small representative alphabet instead of
 * testing a literal include string against a live exclusion glob.
 */
function refPatternsOverlap(left: string, right: string): boolean {
  if (left === '' || right === '') {
    return false;
  }
  const leftTokens = parseRefPattern(left);
  const rightTokens = parseRefPattern(right);
  const alphabet = new Set<string>(['/']);
  for (const token of [...leftTokens, ...rightTokens]) {
    if (token.kind === 'literal') {
      alphabet.add(token.character);
    }
  }
  for (let code = 0; ; code += 1) {
    const candidate = String.fromCharCode(code);
    if (candidate !== '/' && !alphabet.has(candidate)) {
      alphabet.add(candidate);
      break;
    }
  }

  const leftLength = leftTokens.length;
  const rightLength = rightTokens.length;
  const seen = new Set<number>();
  const pending: [number, number][] = [[0, 0]];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const [leftIndex, rightIndex] = entry;
    const key = leftIndex * (rightLength + 1) + rightIndex;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (leftIndex === leftLength && rightIndex === rightLength) {
      return true;
    }
    const hasLeftToken = leftIndex < leftLength;
    const hasRightToken = rightIndex < rightLength;
    if (hasLeftToken) {
      const leftToken = leftTokens[leftIndex];
      if (leftToken.kind === 'segment' || leftToken.kind === 'recursive') {
        pending.push([leftIndex + 1, rightIndex]);
      }
    }
    if (hasRightToken) {
      const rightToken = rightTokens[rightIndex];
      if (rightToken.kind === 'segment' || rightToken.kind === 'recursive') {
        pending.push([leftIndex, rightIndex + 1]);
      }
    }
    if (!hasLeftToken || !hasRightToken) {
      continue;
    }
    const leftToken = leftTokens[leftIndex];
    const rightToken = rightTokens[rightIndex];
    for (const character of alphabet) {
      const nextLeft = refTokenNextIndex(leftToken, leftIndex, character);
      const nextRight = refTokenNextIndex(rightToken, rightIndex, character);
      if (nextLeft !== -1 && nextRight !== -1) {
        pending.push([nextLeft, nextRight]);
      }
    }
  }
  return false;
}

function diffRule(
  rulesetName: string,
  rule: DesiredRule,
  actual: LiveRulesetDetail,
  differences: RulesetDifference[],
): void {
  switch (rule.type) {
    case 'required_status_checks':
      diffStatusChecks(rulesetName, rule, actual, differences);
      return;
    case 'pull_request':
      diffPullRequestRule(rulesetName, rule, actual, differences);
      return;
    case 'creation':
    case 'update':
    case 'deletion':
    case 'non_fast_forward':
      if (!actual.rules.some((candidate) => candidate.type === rule.type)) {
        differences.push({
          ruleset: rulesetName,
          message: `missing rule "${rule.type}"`,
        });
      }
      return;
  }
}

function buildMarkdown(
  differences: readonly RulesetDifference[],
  notes: readonly string[],
  passed: boolean,
): string {
  const lines = ['### Branch and tag rulesets', ''];
  if (passed) {
    lines.push('Live rulesets match the desired state.', '');
  } else {
    lines.push(
      'Live rulesets differ from the desired state. This report is read-only;',
      'apply the changes by hand in repository settings.',
      '',
      '| Ruleset | Difference |',
      '| --- | --- |',
      ...differences.map(
        (difference) => `| ${difference.ruleset} | ${difference.message} |`,
      ),
      '',
    );
  }
  if (notes.length > 0) {
    lines.push(
      'Additional live rules (not required by the desired state):',
      '',
    );
    lines.push(...notes.map((note) => `- ${note}`));
    lines.push('');
  }
  lines.push(`**Result:** ${passed ? 'IN SYNC' : 'DRIFT'}`);
  return lines.join('\n');
}

export function diffRulesets(
  desired: readonly DesiredRuleset[],
  live: readonly LiveRulesetDetail[],
): RulesetReport {
  const differences: RulesetDifference[] = [];
  const notes: string[] = [];

  for (const target of desired) {
    const actual = live.find((candidate) => candidate.name === target.name);
    if (actual === undefined) {
      differences.push({
        ruleset: target.name,
        message: `ruleset is missing; it should target ${target.target} refs ${target.include.join(', ')}`,
      });
      continue;
    }
    if (actual.enforcement !== 'active') {
      differences.push({
        ruleset: target.name,
        message: `enforcement is "${actual.enforcement}"; expected "active"`,
      });
    }
    if (actual.target !== target.target) {
      differences.push({
        ruleset: target.name,
        message: `target is "${actual.target}"; expected "${target.target}"`,
      });
    }
    for (const pattern of target.include) {
      if (!actual.include.includes(pattern)) {
        differences.push({
          ruleset: target.name,
          message: `missing ref include "${pattern}"`,
        });
      }
      for (const excluded of actual.exclude) {
        if (refPatternsOverlap(excluded, pattern)) {
          differences.push({
            ruleset: target.name,
            message: `ref exclude "${excluded}" removes required include "${pattern}"`,
          });
        }
      }
    }
    for (const rule of target.rules) {
      diffRule(target.name, rule, actual, differences);
    }
    const desiredTypes = new Set<string>(target.rules.map((rule) => rule.type));
    for (const rule of actual.rules) {
      if (!desiredTypes.has(rule.type)) {
        notes.push(`${target.name}: also has rule "${rule.type}"`);
      }
    }
  }

  const passed = differences.length === 0;
  return {
    passed,
    differences,
    notes,
    markdown: buildMarkdown(differences, notes, passed),
  };
}

export interface RulesetCliOptions {
  readonly repo: string | undefined;
  readonly input: string | undefined;
  readonly json: boolean;
  readonly help: boolean;
}

const MUTATING_FLAGS: readonly string[] = ['--apply', '--write', '--fix'];

export function parseRulesetArguments(
  argv: readonly string[],
): RulesetCliOptions {
  let repo: string | undefined;
  let input: string | undefined;
  let json = false;
  let help = false;
  let index = 0;

  while (index < argv.length) {
    const argument = argv.at(index);
    index += 1;
    if (argument === undefined) {
      break;
    }
    if (argument === '--help' || argument === '-h') {
      help = true;
      continue;
    }
    if (argument === '--json') {
      json = true;
      continue;
    }
    if (MUTATING_FLAGS.includes(argument)) {
      throw new Error(
        `${argument} is not supported: this script is read-only and never changes live rulesets`,
      );
    }
    if (argument === '--repo' || argument === '--input') {
      const value = argv.at(index);
      if (value === undefined) {
        throw new Error(`${argument} requires a value`);
      }
      index += 1;
      if (argument === '--repo') {
        repo = value;
      } else {
        input = value;
      }
      continue;
    }
    throw new Error(`unknown argument: ${argument}`);
  }

  return {repo, input, json, help};
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/rulesets.ts [options]

Reports how the live branch and tag rulesets differ from the desired state for
dev, main, release/dev, release/main, and v* tags. Read-only: it lists rulesets
with "gh api" and never creates, updates, or deletes anything.

Options:
  --repo <owner/name>  Repository to inspect (default: GITHUB_REPOSITORY, then
                       the current gh repository)
  --input <file>       Read a saved inventory instead of calling gh
  --json               Print the desired state as JSON and exit
  --help, -h           Print this help

Desired state:
  - dev and main require the "${GATE_CHECK_NAME}" check from the Actions app,
    block force pushes and deletion, and require conversation resolution
  - release/dev and release/main block force pushes and deletion
  - v* tags may be created but not updated or deleted

Exit codes:
  0  live settings match the desired state
  1  the inventory could not be read
  2  drift: live settings differ from the desired state
`);
}

async function runCommand(command: string, args: string[]): Promise<string> {
  const spawned = Bun.spawn([command, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(spawned.stdout).text(),
    new Response(spawned.stderr).text(),
    spawned.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed with exit code ${exitCode}: ${stderr.trim()}`,
    );
  }
  return stdout;
}

async function resolveRepository(
  explicit: string | undefined,
): Promise<string> {
  if (explicit !== undefined && explicit.trim() !== '') {
    return explicit.trim();
  }
  const fromEnvironment = process.env.GITHUB_REPOSITORY;
  if (fromEnvironment !== undefined && fromEnvironment.trim() !== '') {
    return fromEnvironment.trim();
  }
  const detectedOutput = await runCommand('gh', [
    'repo',
    'view',
    '--json',
    'nameWithOwner',
    '--jq',
    '.nameWithOwner',
  ]);
  const detected = detectedOutput.trim();
  if (detected === '') {
    throw new Error(
      'could not determine the repository; pass --repo <owner/name>',
    );
  }
  return detected;
}

async function fetchLiveInventory(
  explicitRepo: string | undefined,
): Promise<LiveRulesetDetail[]> {
  const repository = await resolveRepository(explicitRepo);
  const listPayload: unknown = JSON.parse(
    await runCommand('gh', [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repository}/rulesets`,
    ]),
  );
  const summaries = parseRulesetListPages(listPayload);
  const details: LiveRulesetDetail[] = [];
  for (const summary of summaries) {
    const detailPayload: unknown = JSON.parse(
      await runCommand('gh', [
        'api',
        `repos/${repository}/rulesets/${summary.id}`,
      ]),
    );
    details.push(parseRulesetDetail(detailPayload));
  }
  return details;
}

async function readInventoryFile(path: string): Promise<LiveRulesetDetail[]> {
  const contents = await readFile(path, 'utf8');
  const parsed: unknown = JSON.parse(contents);
  return parseRulesetInventory(parsed);
}

async function appendToStepSummary(markdown: string): Promise<void> {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath === undefined || summaryPath.trim() === '') {
    return;
  }
  await appendFile(summaryPath, `${markdown}\n`, 'utf8');
}

async function main(): Promise<number> {
  let options: RulesetCliOptions;
  try {
    options = parseRulesetArguments(Bun.argv.slice(2));
  } catch (error: unknown) {
    console.error(
      `rulesets: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  if (options.help) {
    printUsage();
    return 0;
  }

  const desired = buildDesiredRulesets();
  if (options.json) {
    console.log(JSON.stringify(desired, null, 2));
    return 0;
  }

  let live: LiveRulesetDetail[];
  try {
    live =
      options.input === undefined
        ? await fetchLiveInventory(options.repo)
        : await readInventoryFile(options.input);
  } catch (error: unknown) {
    console.error(
      `rulesets: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  const report = diffRulesets(desired, live);
  console.log(report.markdown);
  await appendToStepSummary(report.markdown);
  if (!report.passed) {
    console.error(
      `rulesets: ${report.differences.length} difference(s) from the desired state`,
    );
  }
  return report.passed ? 0 : 2;
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
