# Release Cutover and Rollback

This runbook is the owner-facing sequence for moving publication from the legacy
release workflow to the gated pipeline in `.github/workflows/release.yml`, and for
undoing that move. Follow it in order: several steps depend on the previous one
having landed, and two of them (creating the release branches and applying the
rulesets) are order-sensitive.

Throughout, publication is controlled by one repository variable,
`RELEASE_ENABLED`. Verification, packaging, and smoke always run; only the publish
job is suppressed while the switch is off.

## Prerequisites

- Owner access to the repository settings: variables, secrets, environments,
  rulesets, and Actions.
- Owner access to the `agent-exporter` package on npmjs.com.
- Two GitHub Apps installed on the repository:
  - release app — `Contents: write`, `Pull requests: write`, `Checks: read`;
  - pull request app — `Contents: read`, `Pull requests: write`.
- The cutover pull request merged into `dev`.

## 1. Disable publication before anything else

1. Create the repository variable `RELEASE_ENABLED` with the value `false`
   (Settings -> Secrets and variables -> Actions -> Variables).
2. Disable the legacy Release workflow: Actions -> Release -> "..." ->
   Disable workflow. `main` still carries the old `release.yml` until the
   cutover reaches it, and that workflow tags and publishes from a merged pull
   request without any gate.

Nothing else in this runbook can publish while the switch is `false`.

## 2. Merge the cutover

1. Merge the cutover pull request into `dev`; `Test & Build Gate` must be green.
2. Merge the rolling `dev` -> `main` pull request. Confirm that Actions now lists
   the new Release workflow and that the disabled legacy entry is gone.
3. Re-enable the Release workflow (Actions -> Release -> "..." -> Enable
   workflow) while `RELEASE_ENABLED` is still `false`. GitHub can retain the
   disabled state for the same workflow filename after the file changes, so
   enabling it explicitly here is required before any release run can start.

## 3. Bootstrap the release branches

Create both branches before applying the rulesets, because the rulesets block
every direct write:

1. `release/main` from `main`.
2. `release/dev` from `dev`.

From then on those branches only move through Promote Release, which runs as the
release app. Do not push to them by hand and never force push them.

## 4. Create the release environments and install the identities

1. Settings -> Environments -> New environment: `release-promotion`, restricted
   to the `main` branch only.
2. Settings -> Environments -> New environment: `release-publication`, with the
   owner (or a release reviewer team) as a required reviewer and restricted to
   the `release/main` and `release/dev` branches.
3. Store `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as environment secrets
   on **both** `release-promotion` and `release-publication` (never as
   repository-wide secrets, so unreviewed feature branches cannot access the
   release app key).
4. Store `PR_APP_ID` and `PR_APP_PRIVATE_KEY` as repository secrets (used only
   by `open-pull-request.yml` on `dev`).
5. Confirm both apps are installed on this repository only, and that the release
   app is listed as a bypass actor on the release branch rulesets
   (`release/dev`, `release/main`). It does not need a bypass on the `v*` tag
   ruleset: that ruleset permits tag creation and blocks only updates and
   deletes.

Do not store an npm token. Publication authenticates through OIDC trusted
publishing; a token would silently reintroduce the long-lived credential this
cutover removes.

## 6. Apply the rulesets

1. Print the desired state: `bun run scripts/rulesets.ts --json`.
2. Apply it in Settings -> Rules -> Rulesets:
   - `dev` and `main` require the `Test & Build Gate` check from the Actions
     app, block force pushes and deletion, and require conversation resolution;
   - `release/dev` and `release/main` block force pushes and deletion, with the
     release app listed as a bypass actor so promotions and metadata commits can
     land;
   - `v*` tags may be created but never updated or deleted; the release app does
     not need a bypass here.
3. Confirm there is no drift: `bun run scripts/rulesets.ts --repo <owner/name>`
   exits `0`. Exit code `2` means drift; fix the live settings, not the script.

## 7. Verify the identity

1. Actions -> Verify Release Identity -> Run workflow, from `main`.
2. The run must be green, must report the release app as installed, and must
   report no ruleset drift.
3. Read the summary. Two claims are deliberately recorded as unproven: the
   registry-side OIDC binding, and the pull request app when its secrets are
   absent.

## 8. Exercise the pipeline with publication disabled

1. Run Release directly in `candidate` mode on `release/dev` (Actions -> Release
   -> Run workflow, ref `release/dev`, `mode: candidate`). Do not rely on a
   promotion to trigger this first dry run: when `release/dev` already matches
   `dev`, the promotion is a no-op, pushes nothing, and triggers no Release run.
2. Watch the run: `plan_and_verify`, `prepare_artifacts`, `attest_artifacts`,
   `smoke_tarball`, `smoke_native`, and `release_gate` must all pass, and the
   `publish` job must be skipped because `RELEASE_ENABLED` is `false`.
3. Read the plan output in the run summary and confirm the version and notes are
   what you expect.

Use a `release/dev` candidate for the first real publication: it publishes a
prerelease on the `dev` dist-tag and cannot move `latest`.

## 9. Configure npm trusted publishing

Immediately before the first real publication, and not earlier:

1. On npmjs.com, open the `agent-exporter` package settings.
2. Add a Trusted Publisher: GitHub Actions, repository `ihatenodejs/agent-exporter`,
   workflow filename `release.yml`, environment `release-publication`.
3. Save, then delete the `NPM_TOKEN` secret and any `NODE_AUTH_TOKEN` copy in the
   repository or environment settings.

The binding cannot be tested without a real publish, which is why it happens
here rather than during the identity verification.

## 10. Enable publication

1. Set `RELEASE_ENABLED` to `true`.
2. Re-run Release for the branch you are publishing from: Actions -> Release ->
   Run workflow, `mode: candidate`, on `release/dev`.
3. Confirm, in order: the tag `v<version>` exists and points at the source
   commit, the GitHub release exists as a prerelease with every asset, npm shows
   the version with the prepared integrity and the `dev` dist-tag, `latest` did
   not move, and a backmerge pull request to `dev` is open.
4. Merge the backmerge pull request into `dev`. Then merge the rolling
   `dev` -> `main` pull request, wait for `Test & Build Gate` to succeed on the
   exact `main` SHA, and run Promote Release with `channel: stable` and
   `expected_sha` set to that `main` SHA. That promotes `main` to `release/main`
   for the first stable release, where `latest` does move.

## Recovery

A run that stops partway is resumed, never re-planned:

1. Open the candidate run that produced the artifacts and record its run id and
   attempt number from the artifact bundle name
   (`release-artifacts-<run_id>-<run_attempt>`), never assuming attempt `1`.
2. Download that same bundle and record the `sha256` of `release-manifest.json`
   from it. The publish job prints the version and integrity it verified.
3. Actions -> Release -> Run workflow on the same branch, `mode: retry`, with
   `original_run_id`, `original_run_attempt`, and `manifest_hash` matching the
   two steps above. A retry reuses the original candidate's attestation and
   never generates provenance under the retry run. If the named original run
   attempt has no successful `attest_artifacts` job, the release gate stops the
   retry instead of publishing.

The resumed run re-verifies the same bytes, then performs only what is missing:

| Observed state         | What a retry does                                                              |
| ---------------------- | ------------------------------------------------------------------------------ |
| no tag                 | creates the tag, drafts the release, publishes, finalizes, syncs metadata      |
| tag, no npm            | verifies the tag, uploads missing assets, publishes, finalizes, syncs metadata |
| npm, draft release     | compares the registry integrity, then finalizes                                |
| npm, finalized release | syncs the metadata commit and opens the backmerge                              |
| everything complete    | exits `0` as a no-op                                                           |

A retry stops instead of continuing when a tag points at another commit, when the
registry holds different bytes for the version, when the version sits on the
wrong dist-tag, when the release branch tip moved without metadata-only changes,
when an artifact no longer matches the manifest, or when the original run
attempt has no successful `attest_artifacts` job. Those need a human.

## Rollback

Publication can be stopped at any time and cannot be undone for a version that
already reached the registry.

1. **Stop publication.** Set `RELEASE_ENABLED` to `false`, cancel all queued and
   active Release runs (Actions -> Release -> "..." -> Cancel workflow), and
   withhold any pending approvals on the `release-publication` environment. The
   variable is not a kill switch for a run already inside the `publish` job: that
   run can still execute after the variable flips, so cancel it and then inspect
   the logs, tags, GitHub release, npm, and branch metadata to see what already
   landed.
2. **Leave tags and published bytes alone.** Never delete or move a `v*` tag and
   never unpublish a version: consumers may already hold those bytes, and the tag
   ruleset forbids the update anyway.
3. **Retract a bad version.** Run
   `npm deprecate agent-exporter@<version> "<reason>"`, then mark the GitHub
   release as a draft with `gh release edit v<version> --draft` so it stops being
   advertised as the current release. Record the withdrawal in `CHANGELOG.md` on
   `dev`.
4. **Revert the pipeline.** Revert the cutover merge on `dev` through a normal
   pull request. Keep `release/main` untouched; it only ever moves by promotion.
5. **Re-verify.** Re-run Verify Release Identity from `main` and confirm it
   reports the expected drift, app access, and npm state after the rollback.

Cutting a release again after a rollback starts from a fresh candidate: promote
the corrected `dev` head, let the pipeline plan a new version, and publish with
`RELEASE_ENABLED` set back to `true`. The recovery path resumes a specific
prepared candidate and is not a way to re-cut a version that was already
published.
