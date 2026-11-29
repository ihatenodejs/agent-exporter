Agent Exporter is a CLI tool for tracking and analyzing LLM usage costs across multiple AI agent providers (Oh My Pi, OpenCode, Claude Code/CCUsage, Codex). It uses SQLite for storage, calculates costs using cached LiteLLM pricing data with a fallback pricing database, and exports data in various formats.

## Development Commands

<!-- BEGIN CRITICAL VERIFICATION INSTRUCTION -->

**Required post-change verification:**

After making any repository changes, agents MUST run:

```bash
bun run check
```

`check` is an alias for `audit`. Before opening a pull request, also run
`bun run audit:full`.

<!-- END CRITICAL VERIFICATION INSTRUCTION -->

The audit contract is non-mutating. Only `bun run format` and `bun run
lint:fix` write files; every other command below is safe to run in place.

| Command                 | Purpose                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun run audit`         | format check, lint, type check, tests, workflow/Markdown/YAML/JSON validation, conflict markers, oversized files, credential patterns, `.bun-version` parity |
| `bun run audit:full`    | `audit` plus `build` and `package:smoke` for PR-grade verification                                                                                           |
| `bun run check`         | alias for `bun run audit`                                                                                                                                    |
| `bun run test`          | Bun test suite                                                                                                                                               |
| `bun run typecheck`     | `tsc --noEmit`                                                                                                                                               |
| `bun run lint`          | ESLint with `--max-warnings=0`                                                                                                                               |
| `bun run lint:fix`      | ESLint with `--fix` (mutating)                                                                                                                               |
| `bun run format:check`  | Prettier check                                                                                                                                               |
| `bun run format`        | Prettier write (mutating)                                                                                                                                    |
| `bun run deps:check`    | read-only dependency freshness report; exits 2 when actionable updates exist                                                                                 |
| `bun run deps:update`   | refresh dependencies and lockfile, then re-run the audit (mutating)                                                                                          |
| `bun run install-hooks` | point `core.hooksPath` at `.githooks`                                                                                                                        |
| `bun run build`         | compile the native binary to `dist/agent-exporter`                                                                                                           |
| `bun run start`         | run the compiled binary (requires `bun run build` first)                                                                                                     |
| `bun run package:smoke` | pack the CLI and install it into a throwaway consumer                                                                                                        |

**Run in development:**

```bash
bun run dev <command> [args]
# Example: bun run dev sync --provider opencode
```

**Link for local testing:**

```bash
bun link
# Then use: agent-exporter <command>
```

## Architecture

### Core Data Flow

1. **Providers** (src/providers/) fetch raw usage data from each platform
2. **DatabaseManager** (src/database/) stores unified messages in SQLite
3. **Pricing** (src/core/pricing.ts, src/core/pricing-sync.ts) resolves cached LiteLLM pricing → fallback database → $0
4. **Exporters** (src/exporters/) transform data into output formats
5. **CLI** (src/cli.ts) orchestrates everything via Commander.js

### Key Patterns

**Provider Adapters**: Each provider implements one member of the `ProviderAdapter` union:

- `MessagesProviderAdapter`: `name`, `dataType: 'messages'`, and `fetchMessages(): Promise<UnifiedMessage[]>`
- `UsageProviderAdapter`: `name`, `dataType: 'usage entries'`, and `fetchUsageEntries(): Promise<UsageEntry[]>`

**Normalized Data**: Message providers return `UnifiedMessage[]` with standardized token counts (input, output, reasoning, cache creation/read), cost, and metadata. Usage providers return `UsageEntry[]`.

**Pricing Resolution**:

1. Primary: Cached LiteLLM pricing (`model_pricing` table in SQLite), fetched on demand when a sync encounters a new model or 20 minutes have elapsed since the last pricing sync
2. Fallback: `src/core/database/prices.ts` for exact and regex-matched custom prices
3. Default: $0 for unknown models

**Database Schema**: Single `messages` table with indexed fields (date, provider, model, session_id) and `sync_state` table for tracking last sync per provider.

**Utility Functions & DRY Principles**: The codebase follows DRY (Don't Repeat Yourself) principles with centralized utilities:

- Error handling via `normalizeAndLogError()` in error-utils.ts
- File system operations via `getDirectories()`, `getFiles()`, `readJsonFile()` in fs-utils.ts
- Command execution via `spawnCommandAndParseJson()` in spawn-utils.ts
- Date validation via `validateAndResolveDateRange()` in date-utils.ts
- Daily aggregation via `aggregateMessagesByDailyUsage()` in aggregator.ts
- Factory functions via `createEmptyDailyUsage()` and `createEmptyModelBreakdown()` in aggregator.ts
- UI formatting via formatters in ui/formatters.ts

### Important Files

**Core:**

- **src/cli.ts** - CLI commands using Commander.js and Ink for UI rendering
- **src/core/types.ts** - TypeScript interfaces and Zod schemas
- **src/core/pricing.ts** - Cost calculation logic with LiteLLM pricing resolution
- **src/core/pricing-sync.ts** - On-demand LiteLLM pricing fetch, cache invalidation, and hydration
- **src/core/aggregator.ts** - Daily usage aggregation logic and factory functions
- **src/core/date-utils.ts** - Date validation, period parsing, and range utilities
- **src/core/error-utils.ts** - Centralized error handling and normalization
- **src/core/fs-utils.ts** - File system utilities (directory/file reading, JSON parsing)
- **src/core/spawn-utils.ts** - Command execution with JSON parsing and validation

**Database:**

- **src/database/manager.ts** - SQLite operations (CRUD, aggregations, cost recalculation)
- **src/database/schema.ts** - Database initialization and schema

**Providers & Exporters:**

- **src/providers/** - Provider adapters for each platform
- **src/exporters/** - CCUsage and JSON export formats

**UI:**

- **src/ui/** - Ink React components for terminal UI (stats display)
- **src/ui/formatters.ts** - Number formatters and color utilities for consistent UI formatting

## Adding New Providers

1. Create `src/providers/your-provider.ts` implementing `MessagesProviderAdapter` or `UsageProviderAdapter`
2. Transform source data to `UnifiedMessage[]` or `UsageEntry[]`, respectively
3. Use utility functions for common operations (see below)
4. Add the harness name and adapter factory to `HARNESS_NAMES` and `createProviderAdapter` in `src/cli.ts`
5. Update the provider list in README.md

Example structure:

```typescript
import {normalizeAndLogError} from '../core/error-utils';
import {join} from 'path';
import {getDirectories, readJsonFile} from '../core/fs-utils';
import {spawnCommandAndParseJson} from '../core/spawn-utils';
import {calculateCost} from '../core/pricing';
import type {MessagesProviderAdapter, UnifiedMessage} from '../core/types';

export class YourProviderAdapter implements MessagesProviderAdapter {
  name = 'your-provider' as const;
  dataType = 'messages' as const;

  async fetchMessages(): Promise<UnifiedMessage[]> {
    try {
      // File-based provider pseudocode (use this block as the method body):
      {
        const sessionPath = join(this.dataPath, 'sessions');
        const unifiedMessages: UnifiedMessage[] = [];
        for (const sessionDir of getDirectories(sessionPath)) {
          const filePath = join(sessionPath, sessionDir, 'session.json');
          const data = await readJsonFile(filePath);
          const cost = calculateCost(
            data.model,
            data.inputTokens,
            data.outputTokens,
            data.cacheCreationTokens,
            data.cacheReadTokens,
            data.provider,
          );
          unifiedMessages.push(
            /* transform data and cost into a UnifiedMessage */
          );
        }
        return unifiedMessages;
      }

      // Command-based provider pseudocode (use this block as the method body):
      {
        const data = await spawnCommandAndParseJson(
          ['command', '--json'],
          YourSchema,
        );
        const unifiedMessages = data.map(/* transform each result */);
        return unifiedMessages;
      }
    } catch (error: unknown) {
      throw normalizeAndLogError('to fetch YourProvider data', error);
    }
  }
}
```

**Best Practices:**

- Use `normalizeAndLogError()` for consistent error handling in catch blocks
- Use `getDirectories()`, `getFiles()`, `readJsonFile()` for file system operations
- Use `spawnCommandAndParseJson()` for executing CLI commands with JSON output
- Use `calculateCost()` for cost calculations with automatic fallback to custom pricing

## Adding Custom Model Prices

Edit `src/core/database/prices.ts` to add models not in LiteLLM:

```typescript
export const FALLBACK_PRICES: FallbackModelPrice[] = [
  {
    model: 'your-model-name',
    modelPattern: /^your-model-name.*$/i, // Optional; match versioned/case variants
    provider: 'provider-id',
    inputPer1M: 1.0, // Cost per 1M input tokens
    outputPer1M: 2.0, // Cost per 1M output tokens
    cacheWritePer1M: 1.25,
    cacheReadPer1M: 0.1,
    notes: 'Optional description',
  },
];
```

## Database Location

Default: `~/.agent-exporter.db`
Override with `-d, --db <path>` on any command

## UI Components

Uses Ink (React for CLIs) for interactive stats display. Main component: `src/ui/stats-app.tsx`

## Date Handling

- Uses dayjs for date manipulation
- All dates stored as YYYY-MM-DD strings
- Supports periods: daily, weekly, monthly, yearly
- Custom ranges via --start and --end flags

## Repository Tooling

- **Runtime pin:** `.bun-version` pins Bun `1.4.5`. `engines.bun` stays at
  `>=1.3.14` for consumers, and `@types/bun` tracks the pin. The audit fails
  when the pin, the engines floor, and the types drift apart.
- **Audit contract:** `bun run audit` runs every check and never rewrites
  files. Mutating commands stay behind explicit `format` and `lint:fix`.
- **Hygiene checks:** workflow schema validation (no actionlint install
  required), Markdown lint for `docs/`, `README.md`, `AGENTS.md`, and
  `.github/AGENTS.md`, YAML/JSON parsing, merge conflict markers, files above
  512 KiB, credential patterns, and `.bun-version` parity.
- **Credential scanning:** findings report the file, line, and rule only; the
  matched value is never printed. A line containing `audit:allow-secret` is
  skipped, which is how synthetic fixtures opt out.
- **Hooks:** `bun run install-hooks` sets `core.hooksPath` to `.githooks`, and
  `bun install` triggers the same installer through `prepare`. The installer
  skips when `.git` is absent (npm consumers), when `CI=true` or
  `AGENT_EXPORTER_SKIP_HOOKS=1`, and inside a linked worktree. It refuses to
  overwrite an existing custom hooks path unless you pass `--force`, and
  `--strict` turns that conflict into an exit code. `pre-commit` checks staged
  content only and never rewrites or stages files. `commit-msg` enforces
  Conventional Commits (`Merge ...`, `Revert ...`, `fixup! ...`, `squash! ...`,
  and a bare `v<semver>` are allowed). `pre-push` runs `bun run audit`.

## Branch Workflow

- `dev` is the integration branch; feature, fix, and chore work merges there.
- `main` is the release branch; only release merges land there.
- `release/dev` and `release/main` are short-lived release branches used for a
  version bump; each merges back into its parent branch.
- Release tags are cut from `main`. Never push directly to `main`, and never
  force push a shared branch.

## Tests and Synthetic Fixtures

- Tests live in `src/**/__tests__/**` and run with `bun test`.
- Fixtures live in `src/**/__fixtures__/**` and hold synthetic data only: no
  real usage exports, no real credentials, no absolute paths outside the repo.
- Database tests use `:memory:` or a temporary directory, never the default
  `~/.agent-exporter.db`.
- Provider tests must not call live harnesses or the network; stub the adapter
  or point it at a fixture directory.

## Secrets and Data Hygiene

- Never commit tokens, API keys, private keys, or real usage data.
- Providers read credentials from the environment variables documented in
  `docs/providers.md`; do not hardcode them in sources or fixtures.
- Synthetic credential-shaped strings in fixtures need the `audit:allow-secret`
  marker on the same line.
- Do not run real harness syncs, publish packages, or mutate remote state from
  an agent session.

## Pull Request Discipline

- One concern per pull request, targeting `dev`.
- Run `bun run audit:full` before opening the pull request and paste the result
  in the description.
- Keep commits conventional and focused; do not commit `dist/`, generated
  artifacts, or unrelated lockfile churn.
- Do not push to remote branches, tag releases, or publish unless the task
  explicitly authorizes it.

<!-- antislop:start -->

## antislop

For UI, copy, people, mobile layout, or code comments work, read these installed skill files directly (use these paths even if a same-named global skill exists):

- Core filter, always on: `antislop`: `.agents/skills/antislop/SKILL.md`
- UI / visual: `antislop-ui`: `.agents/skills/antislop-ui/SKILL.md`
- Code comments: `antislop-code`: `.agents/skills/antislop-code/SKILL.md`
  Before starting, follow the core's "Two Usage Modes" section in strict order: explicit session instruction first, then global preference, then ask. A session instruction always wins. For a resolved mode, say `antislop active: <mode> (session override).` or `antislop active: <mode> (global preference).` once before presenting findings or making edits, using the actual mode and source. Acknowledging the user's request without naming the source does not replace this notice.
  Only an explicit choice of antislop during or after selects a session mode. A request to review, audit, or avoid file edits does not select a mode; read the global preference in that case. Another skill's mode does not select antislop's mode.
  If the mode is unresolved, ask during/after and end the response; wait for the answer before any UI review, planning, or concept. For read-only tasks, put the active-mode notice only at the start of the final answer, never in progress messages. For editing tasks, announce before the first edit and omit it from the final answer.
  To update antislop later: `npx antislop-ai --update`, or run `npx antislop-ai` and pick Overwrite them.

<!-- antislop:end -->
