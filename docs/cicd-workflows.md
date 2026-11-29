# CI/CD Workflows

This document describes the GitHub Actions workflows in Agent Exporter, the
gates they enforce, and the identity each one runs as.

## Overview

Every workflow is defined under `.github/workflows/` and pins each external
action to a full commit SHA. The Bun version comes from `.bun-version` through
`bun-version-file`, and Node.js is pinned per job so a runner image change
cannot silently move the release toolchain.

| Workflow                | File                          | Trigger                                      | Writes?                            |
| ----------------------- | ----------------------------- | -------------------------------------------- | ---------------------------------- |
| Verify                  | `verify.yml`                  | pull request, push to `dev`/`main`, manual   | No                                 |
| Open pull request       | `open-pull-request.yml`       | push to `dev`, manual                        | Opens one pull request             |
| Promote Release         | `promote-release.yml`         | manual, from `main`                          | Moves a release branch             |
| Release                 | `release.yml`                 | push to `release/main`/`release/dev`, manual | Tags, publishes, opens a backmerge |
| Verify Release Identity | `verify-release-identity.yml` | manual, from `main`                          | No                                 |

## Verify (`verify.yml`)

Deterministic verification for every branch that can reach a release.

Jobs:

- `changes` — classifies the changed paths for a pull request and reports
  whether the change set is documentation only.
- `quality` — `bun run audit`, plus the Conventional Commits check on the pull
  request title.
- `tests` — `bun test`. The isolated `release-tooling` package is installed
  first so the version planner tests actually run instead of skipping.
- `native_build` — `bun run build` and a smoke of the compiled binary.
- `package_smoke` — `bun run package:smoke` on `ubuntu-latest`,
  `macos-latest`, and `windows-latest` with `fail-fast: false`.
- `gate` — the required `Test & Build Gate` status check.

The docs-only fast path only applies to `pull_request` events. A push or a
manual dispatch always runs the full suite, and the classifier is deliberately
narrow: any non-Markdown change, rename, workflow edit, or dependency change
takes the full path.

### Test & Build Gate

`Test & Build Gate` is the single required status check for `dev` and `main`
branch protection. The job runs no verification itself: it reads the upstream
job results and fails closed, so a cancelled job, an unexpected skip, or a
missing result can never be mistaken for success. The only accepted skip is the
documented docs-only fast path, which requires a detector run that succeeded and
reported a documentation-only change set. The evaluation logic lives in
`scripts/ci-gate.ts` and is covered by `bun test`.

## Open pull request (`open-pull-request.yml`)

Keeps exactly one rolling `dev` -> `main` pull request open so `dev` is always
one review away from a release. It authenticates as the pull request app, because
a pull request opened with `GITHUB_TOKEN` does not trigger other workflows and
`Test & Build Gate` would never run on it. The workflow never merges.

## Promote Release (`promote-release.yml`)

The only supported way to move a protected release branch. It runs from `main`
as the release app and validates four things before it writes: the channel
pairing, that the source branch head is the commit the caller named, that
`Test & Build Gate` succeeded for exactly that commit, and that the target has
not moved in the meantime. The merge is never forced, so nothing is discarded,
and a promotion that adds no commit is a no-op. The logic lives in
`scripts/promote-release.ts`.

`release-publication` is shared with the Release workflow, so a promotion and the
publication it triggers never overlap.

## Release (`release.yml`)

Publishes from `release/main` (`stable`, npm `latest`) or `release/dev` (`dev`,
npm `dev`, GitHub prerelease). A manual dispatch must name one of those two refs
and one of two modes:

- `candidate` — plan, package, verify, and publish the current branch head.
- `retry` — resume a run that stopped partway. It requires `original_run_id` and
  `manifest_hash`, never selects a version again, and re-downloads the artifacts
  of the run it names.

Phases:

| Job                 | What it does                                                                                                                                                                                                                      | Runs when                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `plan_and_verify`   | installs the root and `release-tooling` dependencies, runs `bun run audit`, resolves the channel, validates dispatch input, and plans the next version and its notes from a dry-run engine                                        | always                                                  |
| `prepare_artifacts` | packages one npm tarball, the native matrix, `SHA256SUMS.txt`, and `release-manifest.json` into an empty directory and uploads `release-artifacts-<run_id>-<run_attempt>`; on a retry it downloads the named run's bundle instead | when a release is planned                               |
| `smoke_tarball`     | installs the exact `.tgz` with `scripts/package-smoke.ts --tarball` on Linux, macOS, and Windows; never repacks                                                                                                                   | when a release is planned                               |
| `smoke_native`      | extracts the archive for its own runner architecture, then runs `--version`, `--help`, and an in-memory JSON export                                                                                                               | when a release is planned                               |
| `release_gate`      | re-reads every upstream result and fails closed; publishes `publish=true` only for a green pipeline that has a release to publish                                                                                                 | always                                                  |
| `publish`           | validates the manifest and `SHA256SUMS.txt` on disk, then resumes or completes the publication, and attests the published artifacts                                                                                               | green gate, `RELEASE_ENABLED == 'true'`, release branch |

Verification and packaging run whether or not publication is enabled. Publication
is off unless the repository variable `RELEASE_ENABLED` is exactly `true`, so the
whole pipeline can be exercised while every write stays disabled.

The publish job:

- runs in the `release-publication` environment with `contents: read`,
  `id-token: write`, and `attestations: write`;
- restores no dependency cache;
- mints a release app token for tags, releases, and the backmerge pull request;
- publishes the prepared tarball to npm over OIDC trusted publishing, so no npm
  token is stored anywhere;
- records the generated `package.json` version and `CHANGELOG.md` fragment on the
  release branch and opens an idempotent backmerge pull request to `dev`.

`scripts/release-publish.ts` derives the remaining work from the remote tag, the
npm registry, and the GitHub release, in this order: tag, draft release with
assets, npm publish, release finalization, metadata. A resumed run does only what
is still missing. Nothing it does can move a tag, unpublish a version, or replace
published bytes; a mismatch is a hard stop.

Native runners: `ubuntu-latest` builds `linux-x64`, `ubuntu-24.04-arm` builds
`linux-arm64`, `macos-15` builds `darwin-arm64`, `macos-15-intel` builds
`darwin-x64`, and `windows-latest` builds `windows-x64`. If a plan does not offer
`macos-15-intel`, substitute `macos-13` without changing the target mapping, and
record the substitution in the pull request.

## Verify Release Identity (`verify-release-identity.yml`)

A read-only inspection run from `main`. It confirms that the release app is
installed on the repository, detects whether the pull request app is configured,
reports ruleset drift with `scripts/rulesets.ts`, records the pinned toolchain,
and prints the public npm state.

It never pushes a tag or branch, never creates a release, and never publishes.
One claim stays explicitly unproven: npm OIDC trusted publishing cannot be
observed until the first authorized publish, because only the publish job can
exercise that binding. The cutover runbook in
[`release-cutover.md`](./release-cutover.md) sequences that step.

## Configuration

| Name                      | Kind                | Used by                                                             | Purpose                                               |
| ------------------------- | ------------------- | ------------------------------------------------------------------- | ----------------------------------------------------- |
| `RELEASE_ENABLED`         | repository variable | `release.yml`                                                       | Publication switch; off unless exactly `true`         |
| `RELEASE_APP_ID`          | secret              | `promote-release.yml`, `release.yml`, `verify-release-identity.yml` | Release app id                                        |
| `RELEASE_APP_PRIVATE_KEY` | secret              | same as above                                                       | Release app private key                               |
| `PR_APP_ID`               | secret              | `open-pull-request.yml`, `verify-release-identity.yml`              | Pull request app id                                   |
| `PR_APP_PRIVATE_KEY`      | secret              | same as above                                                       | Pull request app private key                          |
| `release-publication`     | environment         | `release.yml`                                                       | Holds the npm OIDC binding and any required reviewers |

The release app needs `Contents: write` and `Pull requests: write`. The pull
request app needs `Contents: read` and `Pull requests: write`. Branch rulesets
list the release app as a bypass actor so promotions and metadata commits are the
only writes those branches accept.

## Local Equivalents

| CI step                        | Local command                                                           |
| ------------------------------ | ----------------------------------------------------------------------- |
| `quality`                      | `bun run audit`                                                         |
| `tests`, including the planner | `(cd release-tooling && bun install --frozen-lockfile)` then `bun test` |
| `native_build`                 | `bun run build`                                                         |
| `package_smoke`                | `bun run package:smoke`                                                 |
| full pull request verification | `bun run audit:full`                                                    |
| ruleset drift                  | `bun run scripts/rulesets.ts --repo <owner/name>`                       |
| identity and npm state         | `verify-release-identity.yml` from `main`                               |
