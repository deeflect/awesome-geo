# Awesome GEO

Status: active
Category: research
Type: resource
One-liner: Curated GEO platforms, repositories, and verification scripts.

## Source Of Truth

Canonical path: `/Volumes/dee/Coding/Projects/awesome-geo`
Project id: `awesome-geo`
Registry: `/Volumes/dee/Coding/project-registry/projects.yaml`
Related projects: measured-geo, geo.deeflect.com

## Aliases

- none

## How To Run

```bash
npm ci
npm run validate        # typecheck + check-data + regenerate README.md
npm run verify-all      # optional live re-check of all sites; needs OPENPAGERANK_API_KEY
```

Data lives in `data/`; `README.md` is generated, never hand-edited. The website (geo.deeflect.com) is not in this repo.

## Current State

Working:
- `npm run validate` passes (typecheck, unit tests, data check, README + `data/crawlers.yaml` regeneration, anchor check).
- CI: Update README on push to main, Verify PR + PR comment on data PRs, and Weekly Re-verification (`auto/weekly-verify` PRs).

Broken:
- none known.

Next:
- Keep catalog entries, sample profiles, crawler definitions, and PR triage current.

## Notes For Agents

- Read this file before editing this project.
- Keep generated dependencies and build artifacts out of git and Syncthing.
- If this folder is renamed, update `/Volumes/dee/Coding/project-registry/path-aliases.json` and `/Volumes/dee/Coding/project-registry/projects.yaml`.
