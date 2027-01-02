# .github Agent Notes

Scope: GitHub Actions workflows, Dependabot policy, and the operational rules
that apply to everything under `.github/`.

## Contents

- `workflows/verify.yml` — quality, tests, native build, and the per-OS
  `package:smoke` jobs, collapsed into the single `Test & Build Gate` check.
- `workflows/open-pull-request.yml` — keeps one rolling `dev` -> `main` pull
  request open; it never merges.
- `workflows/promote-release.yml` — the only supported way to move
  `release/dev` or `release/main`, run as the release app.
- `workflows/release.yml` — gated publication from a release branch, with an
  explicit `RELEASE_ENABLED` switch and a resume path.
- `workflows/verify-release-identity.yml` — read-only inspection of the release
  app, the pull request app, the live rulesets, and the public npm state.
- `dependabot.yml` — grouped Bun and GitHub Actions updates targeting `dev`.
- `AGENTS.md` — this file.

## Workflow Rules

- Keep every external action pinned to a full commit SHA with the released
  version in a trailing comment, for example
  `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`. A tag
  can be moved; a SHA cannot. `bun run audit` validates that each step has
  exactly one of `run` or `uses`, that every job declares `runs-on`, and that
  every external action reference carries its `@` pin.
- Dependabot updates the pinned SHA and the version comment together. Review
  the resolved SHA against the release notes before merging, and never replace
  a pin with a floating tag to make a red workflow green.
- A green pull request does not exercise `release.yml`, which only runs on a
  release branch. A pin bump or step change there is proven by the next release
  run, so verify the changed step during that release rather than treating CI
  as coverage.
- The audit's workflow check is a schema and YAML validation pass, not a
  substitute for actionlint. Install actionlint locally when you change
  workflow logic; the audit skips it gracefully when it is missing.
- Keep the Bun setup aligned with the repository pin in `.bun-version` through
  `bun-version-file: .bun-version`. Never hardcode a Bun version in a workflow.
- Check out with `persist-credentials: false` unless the job is expected to
  push. Jobs that write use the release app token explicitly and nothing else.
- Never add secrets to workflow files. Repository or environment secrets are
  referenced as `${{ secrets.NAME }}` and configured in repository settings.
  Workflows must not echo a secret or write it to an artifact.
- CI is the only place release tags are produced. Do not add a step that
  pushes to a protected branch, force pushes, or publishes a package from a
  pull request.
- `release-tooling` is a separate package with its own lockfile. A job that
  plans a version installs it explicitly with
  `(cd release-tooling && bun install --frozen-lockfile)`; without it the
  planner tests skip and the release pipeline has nothing to plan with.

## Release Publication Rules

- `release.yml` only triggers on a push to `release/main` or `release/dev`, plus
  a manual dispatch guarded to those two refs. A dispatch on any other ref is
  rejected before any job can write.
- Every publication job is gated twice: `Test & Build Gate` results are
  re-read by the `Release gate` job, which fails closed, and the repository
  variable `RELEASE_ENABLED` must be exactly `true`. Verification, packaging,
  and smoke still run while the switch is off; only publication is suppressed.
- The publish job runs in the `release-publication` environment, uses the
  release app identity, and holds `id-token: write` for npm OIDC. Provenance
  attestation runs in the candidate-only `attest_artifacts` job in the
  producing run; retries reuse that attestation instead of minting a new one.
  The publish job never restores a dependency cache.
- Publication never rebuilds an artifact. The per-run bundle named
  `release-artifacts-<run_id>-<run_attempt>` is uploaded once and downloaded
  everywhere else; a retry names the original run and the manifest hash so the
  same bytes are resumed rather than a new version being selected.
- `scripts/release-publish.ts` never moves or deletes a tag, never unpublishes
  a version, and never replaces published bytes. A mismatch is a hard stop that
  needs a human, not a retry.

## Dependabot Policy

- `bun` and `github-actions` both target `dev` on a weekly schedule.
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
- `release/main` and `release/dev` only move through `promote-release.yml`. Do
  not push to them by hand.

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
