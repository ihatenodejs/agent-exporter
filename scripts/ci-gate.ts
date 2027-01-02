import {appendFile} from 'node:fs/promises';

/**
 * Deterministic CI gate for the `Test & Build Gate` job.
 *
 * Every upstream job result is passed in through the environment. This module
 * turns those results into a single pass/fail decision plus a Markdown summary
 * for `$GITHUB_STEP_SUMMARY`. It fails closed: a cancelled job, an unexpected
 * skip, a missing result, or a changed-files detector that did not complete all
 * fail the gate. The only skip the gate accepts is a documented docs-only skip,
 * which requires a detector run that succeeded and reported a documentation-only
 * change set.
 *
 * The module is also the source of the Conventional Commits check applied to
 * pull request titles and the changed-path classifier used for the optional
 * docs-only fast path. All three pieces are pure so `bun test` covers them.
 */

export const GATE_JOB_IDS = [
  'quality',
  'tests',
  'native_build',
  'package_smoke_linux',
  'package_smoke_macos',
  'package_smoke_windows',
] as const;

export type GateJobId = (typeof GATE_JOB_IDS)[number];

/** The job that lists changed paths and decides whether a fast path is legal. */
export const DETECTOR_JOB_ID = 'changes';

export type JobResult =
  'success' | 'failure' | 'cancelled' | 'skipped' | 'unknown';

const JOB_RESULTS: readonly JobResult[] = [
  'success',
  'failure',
  'cancelled',
  'skipped',
  'unknown',
];

const JOB_ENV_KEYS: Readonly<Record<GateJobId, string>> = {
  quality: 'GATE_QUALITY_RESULT',
  tests: 'GATE_TESTS_RESULT',
  native_build: 'GATE_NATIVE_BUILD_RESULT',
  package_smoke_linux: 'GATE_PACKAGE_SMOKE_LINUX_RESULT',
  package_smoke_macos: 'GATE_PACKAGE_SMOKE_MACOS_RESULT',
  package_smoke_windows: 'GATE_PACKAGE_SMOKE_WINDOWS_RESULT',
};

export interface GateJobState {
  readonly id: GateJobId;
  readonly result: JobResult;
}

export interface DetectorState {
  readonly result: JobResult;
  readonly docsOnly: boolean;
}

export type GateVerdict = 'pass' | 'fail' | 'expected skip';

export interface GateRow {
  readonly id: string;
  readonly result: JobResult;
  readonly verdict: GateVerdict;
}

export interface GateEvaluation {
  readonly passed: boolean;
  readonly rows: readonly GateRow[];
  readonly failures: readonly string[];
  readonly markdown: string;
}

export interface GateInput {
  readonly jobs: readonly GateJobState[];
  readonly detector: DetectorState;
}

export function parseJobResult(value: string | undefined): JobResult {
  const normalized = (value ?? '').trim().toLowerCase();
  for (const candidate of JOB_RESULTS) {
    if (candidate === normalized) {
      return candidate;
    }
  }
  return 'unknown';
}

export function parseBooleanish(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

function classifyJob(
  jobId: GateJobId,
  result: JobResult,
  docsOnlyConfirmed: boolean,
): GateVerdict {
  switch (result) {
    case 'success':
      return 'pass';
    case 'skipped':
      return docsOnlyConfirmed && jobId !== 'quality'
        ? 'expected skip'
        : 'fail';
    case 'failure':
    case 'cancelled':
    case 'unknown':
      return 'fail';
  }
}

function describeJobFailure(job: GateJobState): string {
  switch (job.result) {
    case 'success':
      return `${job.id}: passed`;
    case 'failure':
      return `${job.id}: failed`;
    case 'cancelled':
      return `${job.id}: was cancelled before it finished`;
    case 'skipped':
      return `${job.id}: was skipped without an expected documentation-only skip`;
    case 'unknown':
      return `${job.id}: reported no usable result`;
  }
}

function buildMarkdown(
  rows: readonly GateRow[],
  failures: readonly string[],
  passed: boolean,
): string {
  const lines = [
    '### Test & Build Gate',
    '',
    '| Check | Result | Gate |',
    '| --- | --- | --- |',
    ...rows.map((row) => `| ${row.id} | ${row.result} | ${row.verdict} |`),
    '',
    `**Result:** ${passed ? 'PASSED' : 'FAILED'}`,
  ];
  if (failures.length > 0) {
    lines.push('', 'Blocking findings:', '');
    lines.push(...failures.map((failure) => `- ${failure}`));
  }
  return lines.join('\n');
}

export function evaluateGate(
  jobs: readonly GateJobState[],
  detector: DetectorState,
): GateEvaluation {
  const failures: string[] = [];
  const rows: GateRow[] = [];

  const detectorSucceeded = detector.result === 'success';
  const docsOnlyConfirmed = detectorSucceeded && detector.docsOnly;

  if (!detectorSucceeded) {
    failures.push(
      `${DETECTOR_JOB_ID}: the changed-files detector did not succeed (result: ${detector.result}); the gate fails closed rather than guessing`,
    );
  }

  for (const job of jobs) {
    const verdict = classifyJob(job.id, job.result, docsOnlyConfirmed);
    rows.push({id: job.id, result: job.result, verdict});
    if (verdict === 'fail') {
      failures.push(describeJobFailure(job));
    }
  }

  const substantiveExecutions = jobs.filter(
    (job) => job.result !== 'skipped',
  ).length;
  if (!docsOnlyConfirmed && substantiveExecutions === 0) {
    failures.push(
      'gate: no substantive job executed; a full verification must run at least one required job',
    );
  }

  const passed = failures.length === 0;
  return {
    passed,
    rows,
    failures,
    markdown: buildMarkdown(rows, failures, passed),
  };
}

export function readGateInput(
  env: Readonly<Record<string, string | undefined>>,
): GateInput {
  const jobs = GATE_JOB_IDS.map((id) => ({
    id,
    result: parseJobResult(env[JOB_ENV_KEYS[id]]),
  }));
  const detector: DetectorState = {
    result: parseJobResult(env.GATE_CHANGES_RESULT),
    docsOnly: parseBooleanish(env.GATE_CHANGES_DOCS_ONLY),
  };
  return {jobs, detector};
}

/**
 * Pull request titles follow the same contract as the `commit-msg` hook:
 * Conventional Commits, with `Merge ...`, `Revert ...`, fixup/squash/amend
 * markers, and a bare `v<semver>` accepted as documented exceptions.
 */
const TITLE_EXCEPTION_PREFIXES: readonly string[] = [
  'Merge ',
  'Revert ',
  'fixup! ',
  'squash! ',
  'amend! ',
];

const CONVENTIONAL_TITLE_PATTERN =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._/-]+\))?!?: .+$/;

const RELEASE_TAG_TITLE_PATTERN =
  /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface TitleValidation {
  readonly valid: boolean;
  readonly reason: string;
}

export function validatePullRequestTitle(title: string): TitleValidation {
  const subject = title.trim();
  if (subject === '') {
    return {valid: false, reason: 'pull request title is empty'};
  }
  for (const prefix of TITLE_EXCEPTION_PREFIXES) {
    if (subject.startsWith(prefix)) {
      return {valid: true, reason: `allowed exception: ${prefix.trim()}`};
    }
  }
  if (CONVENTIONAL_TITLE_PATTERN.test(subject)) {
    return {valid: true, reason: 'conventional commit subject'};
  }
  if (RELEASE_TAG_TITLE_PATTERN.test(subject)) {
    return {valid: true, reason: 'release tag subject'};
  }
  return {
    valid: false,
    reason: `pull request title "${subject}" does not follow Conventional Commits; expected "<type>(<scope>): <summary>" with type one of feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert, or an allowed exception ("Merge ...", "Revert ...", "fixup! ...", "squash! ...", "amend! ...", "v<semver>")`,
  };
}

/**
 * The docs-only fast path is deliberately narrow. Anything outside a Markdown
 * file under `docs/` or a root documentation file takes the full path, so a
 * rename, a workflow edit, or a lockfile change can never hide behind it.
 */
const DOCUMENTATION_ROOT_FILES: readonly string[] = [
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'LICENSE.md',
  'README.md',
];

const DOCUMENTATION_EXTENSIONS: readonly string[] = ['.md', '.mdx'];

export interface ChangedPathClassification {
  readonly docsOnly: boolean;
  readonly reason: string;
  readonly consideredPaths: number;
}

function isDocumentationPath(candidate: string): boolean {
  const normalized = candidate.trim().replace(/^\.\//, '');
  if (normalized === '') {
    return false;
  }
  const hasDocumentationExtension = DOCUMENTATION_EXTENSIONS.some((extension) =>
    normalized.endsWith(extension),
  );
  if (!hasDocumentationExtension) {
    return false;
  }
  if (normalized.startsWith('docs/')) {
    return true;
  }
  return DOCUMENTATION_ROOT_FILES.includes(normalized);
}

export function classifyChangedPaths(
  paths: readonly string[],
): ChangedPathClassification {
  const considered = paths
    .map((path) => path.trim())
    .filter((path) => path !== '');
  if (considered.length === 0) {
    return {
      docsOnly: false,
      reason: 'no changed paths were reported; running the full suite',
      consideredPaths: 0,
    };
  }
  const nonDocumentation = considered.filter(
    (path) => !isDocumentationPath(path),
  );
  if (nonDocumentation.length === 0) {
    return {
      docsOnly: true,
      reason: `all ${considered.length} changed path(s) are documentation`,
      consideredPaths: considered.length,
    };
  }
  return {
    docsOnly: false,
    reason: `${nonDocumentation.length} of ${considered.length} changed path(s) are not documentation (first: ${nonDocumentation[0]})`,
    consideredPaths: considered.length,
  };
}

export type GateCommand = 'gate' | 'title' | 'changes';

export interface GateCliOptions {
  readonly command: GateCommand;
  readonly title: string | undefined;
  readonly help: boolean;
}

const GATE_COMMANDS: readonly string[] = ['gate', 'title', 'changes'];

function isGateCommand(value: string): value is GateCommand {
  return GATE_COMMANDS.includes(value);
}

export function parseGateArguments(argv: readonly string[]): GateCliOptions {
  let command: GateCommand = 'gate';
  let title: string | undefined;
  let help = false;
  let index = 0;

  if (argv.length > 0) {
    const first = argv.at(0);
    if (first === '--help' || first === '-h') {
      help = true;
      index = 1;
    } else if (first !== undefined && isGateCommand(first)) {
      command = first;
      index = 1;
    }
  }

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
    if (argument === '--title' || argument === '-t') {
      const value = argv.at(index);
      if (value === undefined) {
        throw new Error('--title requires a value');
      }
      title = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${argument}`);
  }

  return {command, title, help};
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/ci-gate.ts <command> [options]

Commands:
  gate     Evaluate required job results from the environment (default)
  title    Validate a pull request title against Conventional Commits
  changes  Classify changed paths read from standard input

Options:
  --title <text>  Pull request title to validate (title command)
  --help, -h      Print this help

Environment for the gate command:
  GATE_CHANGES_RESULT                Result of the changed-files detector job
  GATE_CHANGES_DOCS_ONLY             "true" when the detector confirmed docs-only
  GATE_QUALITY_RESULT                Result of the quality job
  GATE_TESTS_RESULT                  Result of the tests job
  GATE_NATIVE_BUILD_RESULT           Result of the native build job
  GATE_PACKAGE_SMOKE_LINUX_RESULT    Result of the Linux package smoke job
  GATE_PACKAGE_SMOKE_MACOS_RESULT    Result of the macOS package smoke job
  GATE_PACKAGE_SMOKE_WINDOWS_RESULT  Result of the Windows package smoke job
  GITHUB_STEP_SUMMARY                Appended with the Markdown gate table when set

Exit codes:
  0  the gate passed, or the requested command succeeded
  1  the gate failed, or the requested command failed
`);
}

async function appendToStepSummary(markdown: string): Promise<void> {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath === undefined || summaryPath.trim() === '') {
    return;
  }
  await appendFile(summaryPath, `${markdown}\n`, 'utf8');
}

async function appendGitHubOutput(name: string, value: string): Promise<void> {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath === undefined || outputPath.trim() === '') {
    console.log(`${name}=${value}`);
    return;
  }
  await appendFile(outputPath, `${name}=${value}\n`, 'utf8');
}

async function runGate(): Promise<number> {
  const input = readGateInput(process.env);
  const evaluation = evaluateGate(input.jobs, input.detector);
  console.log(evaluation.markdown);
  for (const failure of evaluation.failures) {
    console.error(`ci-gate: ${failure}`);
  }
  await appendToStepSummary(evaluation.markdown);
  return evaluation.passed ? 0 : 1;
}

function runTitle(title: string | undefined): number {
  if (title === undefined) {
    console.error('ci-gate: --title is required for the title command');
    return 1;
  }
  const validation = validatePullRequestTitle(title);
  if (validation.valid) {
    console.log(`ci-gate: pull request title accepted (${validation.reason})`);
    return 0;
  }
  console.error(`ci-gate: ${validation.reason}`);
  return 1;
}

async function runChanges(): Promise<number> {
  const raw = await Bun.stdin.text();
  const classification = classifyChangedPaths(raw.split('\n'));
  await appendGitHubOutput(
    'docs_only',
    classification.docsOnly ? 'true' : 'false',
  );
  await appendGitHubOutput('reason', classification.reason);
  const summary = classification.docsOnly
    ? 'documentation-only change set'
    : 'full verification required';
  console.log(`ci-gate: ${summary} (${classification.reason})`);
  return 0;
}

async function main(): Promise<number> {
  let options: GateCliOptions;
  try {
    options = parseGateArguments(Bun.argv.slice(2));
  } catch (error: unknown) {
    console.error(
      `ci-gate: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  if (options.help) {
    printUsage();
    return 0;
  }

  switch (options.command) {
    case 'gate':
      return await runGate();
    case 'title':
      return runTitle(options.title);
    case 'changes':
      return await runChanges();
  }
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
