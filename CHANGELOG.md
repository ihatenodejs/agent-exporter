# Changelog

## [1.1.0](https://github.com/ihatenodejs/agent-exporter/compare/v1.0.4...v1.1.0) (2026-11-29)

### Features

* **packaging:** support exact tarball smoke and native release matrix ([3d2cbec](https://github.com/ihatenodejs/agent-exporter/commit/3d2cbecbd01101fb874f9fc9437356317fb9abe1))

### Bug Fixes

* **ci:** extend native packaging test timeout and install release-tooling in quality ([88dc5ee](https://github.com/ihatenodejs/agent-exporter/commit/88dc5eeeaacb42399140052950816051bcdd8c11))
* **release:** extract windows-x64 native zip with unzip ([#30](https://github.com/ihatenodejs/agent-exporter/issues/30)) ([8259ad5](https://github.com/ihatenodejs/agent-exporter/commit/8259ad584634c96d98c505b24018cb64b08c30e5))
* **release:** materialize release branch refs before planning ([#28](https://github.com/ihatenodejs/agent-exporter/issues/28)) ([64967b7](https://github.com/ihatenodejs/agent-exporter/commit/64967b71dbf760f39bdda198ffe194e2a1c467f3))
* **release:** pass bot identity when creating annotated release tags ([#31](https://github.com/ihatenodejs/agent-exporter/issues/31)) ([003d750](https://github.com/ihatenodejs/agent-exporter/commit/003d75043dd3bf0c80740fa36cf021f9a9eca343))
* **release:** resolve security, staging, and CI gate review findings ([2106e4e](https://github.com/ihatenodejs/agent-exporter/commit/2106e4ede548df51274cb4b8e8bf0999669c5ed7))

## [1.1.0-dev.2](https://github.com/ihatenodejs/agent-exporter/compare/v1.1.0-dev.1...v1.1.0-dev.2) (2026-12-04)

### Features

* **stats:** added harness usage breakdown and OpenCode SQLite support ([e1ae551](https://github.com/ihatenodejs/agent-exporter/commit/e1ae551b58c8ce7bf7ff20533866efb36576f26a))
* **ui:** Added responsive dashboard layouts and Ctrl+L redraw ([b89eb28](https://github.com/ihatenodejs/agent-exporter/commit/b89eb2820ee3d31368a0185cc948c970bbcf883d))

### Bug Fixes

* **release:** keep the metadata backmerge verifiable ([89b26f9](https://github.com/ihatenodejs/agent-exporter/commit/89b26f9ee842c2bbf61077b508413fa1b10003d5)), references [#32](https://github.com/ihatenodejs/agent-exporter/issues/32) [#35](https://github.com/ihatenodejs/agent-exporter/issues/35)
* **release:** poll npm registry for OIDC validation and ignore generated CHANGELOG.md ([#33](https://github.com/ihatenodejs/agent-exporter/issues/33)) ([61a3040](https://github.com/ihatenodejs/agent-exporter/commit/61a3040e04de0c7125d43fd954fbe2677222a253))
* **release:** record and fetch semantic-release channel notes ([#42](https://github.com/ihatenodejs/agent-exporter/issues/42)) ([a8a151b](https://github.com/ihatenodejs/agent-exporter/commit/a8a151bdfeea2527289be16b6ef67cac6dfe8fe1))

## [1.2.0](https://github.com/ihatenodejs/agent-exporter/compare/v1.1.0...v1.2.0) (2027-01-02)

### Features

* **project:** Added project attribution and filtering across providers and dashboard ([#50](https://github.com/ihatenodejs/agent-exporter/issues/50)) ([4a724db](https://github.com/ihatenodejs/agent-exporter/commit/4a724db43e3b1104a7976ea8e3827a74c05def2d))
* **providers:** add mistral-vibe provider support ([#48](https://github.com/ihatenodejs/agent-exporter/issues/48)) ([2e0631e](https://github.com/ihatenodejs/agent-exporter/commit/2e0631efefbe7503387c1c74765b88519c836756))
* **providers:** restore Antigravity with T3 Code multi-account support ([2d2469d](https://github.com/ihatenodejs/agent-exporter/commit/2d2469d6be834075081e4c1f9d7b3a9761d0e8ae))
* **stats:** added harness usage breakdown and OpenCode SQLite support ([e1ae551](https://github.com/ihatenodejs/agent-exporter/commit/e1ae551b58c8ce7bf7ff20533866efb36576f26a))
* **ui:** Added responsive dashboard layouts and Ctrl+L redraw ([b89eb28](https://github.com/ihatenodejs/agent-exporter/commit/b89eb2820ee3d31368a0185cc948c970bbcf883d))
* **ui:** added terminal-aware pie chart raster detail modes ([#51](https://github.com/ihatenodejs/agent-exporter/issues/51)) ([6f0fc10](https://github.com/ihatenodejs/agent-exporter/commit/6f0fc109a5988a4cbc6e1e71003013a1ea11d49d))

### Bug Fixes

* **antigravity:** pass SQLITE_OPEN_URI flag for immutable WAL fallback ([fc7421b](https://github.com/ihatenodejs/agent-exporter/commit/fc7421bd89575aa48f35f5d6e7f3a52ca4b9f2e1))
* **ci:** keep base gate script compatible with per-OS smoke jobs ([74c292f](https://github.com/ihatenodejs/agent-exporter/commit/74c292f0b24e83e3d54cea26166f1fc505530f94))
* **ci:** require per-OS smoke legs and accurate ruleset drift ([b392376](https://github.com/ihatenodejs/agent-exporter/commit/b3923764a24f8e8ec671eea9f74f040dd3fe12d9))
* **deps:** skip bare updates and align Dependabot with Bun ([b8f731b](https://github.com/ihatenodejs/agent-exporter/commit/b8f731b83382de15c0a6c2dbcc0751100cdfaacb))
* **hooks:** check staged blobs and close audit false negatives ([61b8adb](https://github.com/ihatenodejs/agent-exporter/commit/61b8adb3551409b390f217b316b8b908940d2439))
* **opencode:** support v1 message table and fallback to legacy JSON ([9523c83](https://github.com/ihatenodejs/agent-exporter/commit/9523c838a75ed3545d867506128af54f774d2298))
* **package:** exclude sqlite data and use fresh release staging ([a144b68](https://github.com/ihatenodejs/agent-exporter/commit/a144b682b91bdf328ecdca2323d7c712de886c0f))
* **project:** preserve attribution and make statistics exact ([b22b6fc](https://github.com/ihatenodejs/agent-exporter/commit/b22b6fc19ceed8c48b8905b2eb1da0d8ca50fe7f))
* **providers:** harden Antigravity and Mistral Vibe ingestion ([cfbe643](https://github.com/ihatenodejs/agent-exporter/commit/cfbe6432905bd2810097199f09775171a927d431))
* **providers:** preserve OpenCode and Oh My Pi history safely ([d3dc3da](https://github.com/ihatenodejs/agent-exporter/commit/d3dc3da0a25d7a6de5f32ccf9953e937fe53f018))
* **release:** bind promotion and publication to verified source and artifacts ([2a212cc](https://github.com/ihatenodejs/agent-exporter/commit/2a212ccb5609cde2b74cd767487062472eed9415))
* **release:** extract windows native archive with PowerShell ([05384ed](https://github.com/ihatenodejs/agent-exporter/commit/05384ed0ad00a6804182f1e1c4f3e5e80b44855b))
* **release:** guard planner branch and strip credential env ([f896101](https://github.com/ihatenodejs/agent-exporter/commit/f896101f3e564446d73db5be00e5683cf1adfe2f))
* **release:** keep the metadata backmerge verifiable ([89b26f9](https://github.com/ihatenodejs/agent-exporter/commit/89b26f9ee842c2bbf61077b508413fa1b10003d5)), references [#32](https://github.com/ihatenodejs/agent-exporter/issues/32) [#35](https://github.com/ihatenodejs/agent-exporter/issues/35)
* **release:** poll npm registry for OIDC validation and ignore generated CHANGELOG.md ([#33](https://github.com/ihatenodejs/agent-exporter/issues/33)) ([61a3040](https://github.com/ihatenodejs/agent-exporter/commit/61a3040e04de0c7125d43fd954fbe2677222a253))
* **release:** record and fetch semantic-release channel notes ([#42](https://github.com/ihatenodejs/agent-exporter/issues/42)) ([a8a151b](https://github.com/ihatenodejs/agent-exporter/commit/a8a151bdfeea2527289be16b6ef67cac6dfe8fe1))
* **release:** validate release artifacts and publication preflight ([34ca719](https://github.com/ihatenodejs/agent-exporter/commit/34ca719f17129903d6ec0e360700a81a4d755ae1))
* **stats:** group google-antigravity under Antigravity (Local) ([d125c02](https://github.com/ihatenodejs/agent-exporter/commit/d125c02f27406c39c8426ad2858b97b48be534ed))
* **ui:** fix resize redraw, labels, and pie rendering ([31023a8](https://github.com/ihatenodejs/agent-exporter/commit/31023a8cc85d5c5d0f25190ed0e5d726903977d0))
