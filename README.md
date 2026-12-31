# OpenWorkFactory

An open-source, local-first autonomous work factory for independently verified AI workflows across software engineering, research, writing, and other domains.

## Project status

Bootstrap only. The imported components are upstream source snapshots, not yet integrated or certified as a working product.

## Source layout

- `vendor/archon/` — general-purpose workflow engine
- `vendor/archon-software-factory/` — software workflow pack
- `vendor/harness2/` — recursive agent harnessing research framework
- `upstreams.lock.json` — exact source pins and verified tree hashes
- `IMPLEMENTATION_PLAN.md` — indexed implementation roadmap and individual task links
- `THIRD_PARTY_NOTICES.md` — attribution and license pointers

## Start implementing

OpenCode and other coding agents: read [AGENTS.md](AGENTS.md), then [NEXT.md](docs/implementation/NEXT.md) and its single task card. Complete cards sequentially on a phase branch, commit each card, and submit one PR per phase after its gate passes. Claude Code, OpenCode and other agents can hand off the same branch via NEXT.md; await review before the next phase. Do not scan the full vendor tree or read the complete architecture at startup. The imported source snapshots are not yet integrated or certified.