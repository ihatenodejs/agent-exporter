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
