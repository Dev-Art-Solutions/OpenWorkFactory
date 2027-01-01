# Third-party source notices

OpenWorkFactory is an independent repository under the MIT License ([LICENSE](LICENSE)). It contains source trees from other projects, and it uses external tools that are installed separately. Each keeps its own license, copyright and notices.

## Source trees in this repository

Imported at the exact commits in [upstreams.lock.json](upstreams.lock.json). `scripts/verify-upstreams.sh` checks each tree and its license file on every CI run.

| Project | Authors | License | Path | License file |
| --- | --- | --- | --- | --- |
| [Archon](https://github.com/coleam00/Archon) | Cole Medin | MIT | `vendor/archon` | vendor/archon/LICENSE |
| [Archon Software Factory](https://github.com/dynamous-community/archon-software-factory) | Rasmus Widing | MIT | `vendor/archon-software-factory` | vendor/archon-software-factory/LICENSE |
| [Harness²](https://github.com/google-research/harness2) | Google LLC | Apache-2.0 | `vendor/harness2` | vendor/harness2/LICENSE |

OpenWorkFactory changes `vendor/archon` in place (the `factory-*` packages and the seams they need). Those changes are under the MIT License, like Archon. Harness² also ships its own dependency and third-party notices inside `vendor/harness2`; they apply unchanged.

## Pinned external tools

Installed from their own releases, not copied into this repository.

| Tool | Authors | License | Pin |
| --- | --- | --- | --- |
| [Spec Kit](https://github.com/github/spec-kit) (specify-cli) | GitHub | MIT | version and commit in integrations/spec-kit/spec-kit.lock.json |
| [OpenCode](https://github.com/anomalyco/opencode) | opencode | MIT | version 2.7.0, commit `0bca64a044e2313bc4120aabb9b7eef995dcee1c` (`OPENCODE_PIN` in `factory-inference/src/opencode.ts`) |

## Package dependencies

The JavaScript packages installed from `vendor/archon/bun.lock` keep their own licenses. `bun scripts/supply-chain-report.ts --root vendor/archon --sbom owf-sbom.cdx.json` lists every package with its version, integrity hash and license as a CycloneDX SBOM. CI produces the same SBOM on every push, as the `owf-sbom` artifact, and refuses strong-copyleft, source-available and unlicensed packages in the factory runtime.

## Services used at run time

OpenWorkFactory can talk to Ollama, InferHub, PostgreSQL, Docker and a Playwright Chromium build when you install them. None of them is distributed with OpenWorkFactory. Their licenses apply to your installation of them.
