# .github Agent Notes

Scope: GitHub Actions workflows, Dependabot policy, and the operational rules
that apply to everything under `.github/`.

## Contents

- `workflows/quality-checks.yml` — lint, format, type check, tests, native
  build, and the cross-platform `package:smoke` matrix.
- `workflows/release.yml` — release automation triggered from `main`.
- `dependabot.yml` — grouped npm and GitHub Actions updates targeting `dev`.
- `AGENTS.md` — this file.

## Workflow Rules

- Keep every external action pinned to a released tag (for example
  `actions/checkout@v5`). `bun run audit` validates that each step has exactly
  one of `run` or `uses`, that every job declares `runs-on`, and that external
  action references carry a version.
- The audit's workflow check is a schema and YAML validation pass, not a
  substitute for actionlint. Install actionlint locally when you change
  workflow logic; the audit skips it gracefully when it is missing.
- Keep the Bun setup aligned with the repository pin in `.bun-version`. When you
  change the workflow's `bun-version` input, change the pin in the same pull
  request.
- Never add secrets to workflow files. Repository or environment secrets are
  referenced as `${{ secrets.NAME }}` and configured in repository settings.
  Workflows must not echo a secret or write it to an artifact.
- CI is the only place release tags are produced. Do not add a step that
  pushes to a protected branch, force pushes, or publishes a package from a
  pull request.

## Dependabot Policy

- `npm` and `github-actions` both target `dev` on a weekly schedule.
- Minor and patch updates arrive grouped; major updates arrive individually for
  deliberate review.
- Intentional holds live in `HELD_DEPENDENCIES` in `scripts/deps.ts` and must be
  mirrored here under `ignore`. `bun run deps:check` is the read-only local
  equivalent; `bun run deps:update` is the explicit upgrade path.
- Review generated pull requests like any other change: `bun run audit:full`
  must pass before merge.

## Branch Workflow

- `dev` receives feature, fix, and chore work.
- `main` receives release merges only.
- `release/dev` and `release/main` are short-lived version bump branches that
  merge back into their parent.
- Pull requests target `dev` unless they are release work.

## Secrets and Data Hygiene

- Never commit a token, key, credential-shaped fixture, or real usage export
  into `.github/`. The repository audit scans this directory and withholds
  matched values from its output.
- Synthetic credential-shaped strings need the `audit:allow-secret` marker on
  the same line.
- Do not run real harness syncs, publish packages, or mutate remote state from
  an agent session working in this directory.

## Pull Request Discipline

- One concern per pull request: a workflow change, a Dependabot policy change,
  and a dependency bump belong in separate pull requests.
- Run `bun run audit:full` before opening the pull request and paste the result.
- Commit messages follow Conventional Commits (`ci:` for workflow changes,
  `chore:` for Dependabot policy).
- Do not push to remote branches, tag releases, or publish unless the task
  explicitly authorizes it.
