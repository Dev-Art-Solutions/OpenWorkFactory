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

OpenCode and other coding agents: read [AGENTS.md](AGENTS.md), then [NEXT.md](docs/implementation/NEXT.md) and its single task card. Complete several cards sequentially on the milestone branch, commit each card, and submit one PR at the milestone boundary; await review before the next milestone. Do not scan the full vendor tree or read the complete architecture at startup. The imported source snapshots are not yet integrated or certified.