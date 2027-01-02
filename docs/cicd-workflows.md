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
- `package_smoke_linux`, `package_smoke_macos`, `package_smoke_windows` —
  `bun run package:smoke` on `ubuntu-latest`, `macos-latest`, and
  `windows-latest`, one explicit job per OS so the gate sees each leg.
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
as the release app and validates the channel pairing, that the source branch
head is the commit the caller named, that `Test & Build Gate` succeeded for
exactly that commit from the Actions app, and that the fetched source ref still
equals the reviewed SHA. It merges that exact commit without force and checks
that the target has not moved before pushing, so nothing is discarded and a
promotion that adds no commit is a no-op. The logic lives in
`scripts/promote-release.ts`.

`release-publication` is shared with the Release workflow, so a promotion and the
publication it triggers never overlap, and pending runs queue behind the active
one instead of replacing it.

## Release (`release.yml`)

Publishes from `release/main` (`stable`, npm `latest`) or `release/dev` (`dev`,
npm `dev`, GitHub prerelease). A manual dispatch must name one of those two refs
and one of two modes:

- `candidate` — plan, package, attest, verify, and publish the current branch
  head.
- `retry` — resume a run that stopped partway. It requires `original_run_id`,
  `original_run_attempt`, and `manifest_hash` from the producing candidate run,
  never selects a version again, re-downloads the artifacts of the run it names,
  and reuses that candidate's provenance attestation without minting a new one.
  The release gate verifies through the Actions API that the named original run
  attempt has a successful `attest_artifacts` job before publishing; a missing,
  skipped, failed, or unverifiable attestation stops the retry.

Candidate jobs download artifacts by the producing job's artifact output rather
than their own `github.run_attempt`, so a partial re-run still uses the bundle
produced by the successful producer attempt.

Phases:

| Job                 | What it does                                                                                                                                                                                                                                         | Runs when                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `plan_and_verify`   | installs the root and `release-tooling` dependencies, runs `bun run audit`, resolves the channel, validates dispatch input, and plans the next version and its notes from a dry-run engine                                                           | always                                                  |
| `prepare_artifacts` | packages one npm tarball, the native matrix, `SHA256SUMS.txt`, and `release-manifest.json` into an empty directory and uploads the producer-owned `release-artifacts-<run_id>-<run_attempt>`; on a retry it downloads the named run's bundle instead | when a release is planned                               |
| `attest_artifacts`  | downloads the produced bundle by the producer's artifact name and attests its provenance in candidate mode; a retry reuses the candidate run's attestation without minting a new one                                                                 | when a release is planned and the mode is candidate     |
| `smoke_tarball`     | installs the exact `.tgz` with `scripts/package-smoke.ts --tarball` on Linux, macOS, and Windows; never repacks                                                                                                                                      | when a release is planned                               |
| `smoke_native`      | extracts the archive for its own runner architecture, then runs `--version`, `--help`, and an in-memory JSON export                                                                                                                                  | when a release is planned                               |
| `release_gate`      | re-reads every upstream result and fails closed; requires successful attestation for candidates and publishes `publish=true` only for a green pipeline that has a release to publish                                                                 | always                                                  |
| `publish`           | validates the manifest and `SHA256SUMS.txt` on disk, then resumes or completes the publication                                                                                                                                                       | green gate, `RELEASE_ENABLED == 'true'`, release branch |

Verification, packaging, and attestation run whether or not publication is
enabled. Publication is off unless the repository variable `RELEASE_ENABLED` is
exactly `true`, so the whole pipeline can be exercised while every write stays
disabled.

The `attest_artifacts` job runs only for a candidate run and in its own run,
binding provenance to the run that produced the artifacts; a retry reuses that
attestation and never mints one under the retry run ID. It downloads the bundle
by the producing job's artifact output and holds `contents: read`,
`actions: read`, `id-token: write`, and `attestations: write`. In retry mode,
`release_gate` inspects the named original run attempt's `attest_artifacts` job
through the Actions API (`actions: read`) and fails closed unless it completed
successfully.

The publish job:

- runs in the `release-publication` environment with `contents: read`,
  `actions: read`, and `id-token: write`;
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
`darwin-x64`, and `windows-latest` builds `windows-x64`. These are the supported
runner images; the retired `macos-13` runner is not used, and the matrix and
this list must stay in agreement.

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
request app needs `Contents: read` and `Pull requests: write`. The
`release/dev` and `release/main` branch rulesets list the release app as a
bypass actor so promotions and metadata commits are the only writes those
branches accept. The `v*` tag ruleset needs no release app bypass: it allows tag
creation and blocks only updates and deletes.

## Local Equivalents

| CI step                        | Local command                                                           |
| ------------------------------ | ----------------------------------------------------------------------- |
| `quality`                      | `bun run audit`                                                         |
| `tests`, including the planner | `(cd release-tooling && bun install --frozen-lockfile)` then `bun test` |
| `native_build`                 | `bun run build`                                                         |
| package smoke jobs             | `bun run package:smoke`                                                 |
| full pull request verification | `bun run audit:full`                                                    |
| ruleset drift                  | `bun run scripts/rulesets.ts --repo <owner/name>`                       |
| identity and npm state         | `verify-release-identity.yml` from `main`                               |
