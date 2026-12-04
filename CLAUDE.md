# TDC Insurance — notes for agents

Read the shared plan first: **MULLET156/TDC-Office-Plan** (README, PLAN "Insurance module", CONTRACT, DESIGN, SITE-OUTLINE, STATUS) and the kickoff `prompts/12-insurance.md`. Follow CONTRACT.md exactly; propose changes as an issue there titled `Contract change: ...` and wait for Ryan.

Module id `insurance`, port 3108, manifest `"opendental": "write"`, accent aubergine (DESIGN.md §2, set by the Dashboard's `tdc.css` from `data-module="insurance"`).

## Rules
- Node.js 20+ built-ins only. No npm dependencies.
- Pull `main` and check open PRs and branches first. Short branch → PR → **merge it yourself** when CI is green (Windows, Linux, demo) and your checks pass (Ryan, 2026-11-16). Contract changes need Ryan's OK; **changes that write to Open Dental are tested on PatNum 8133 before merging**. Merging `main` publishes `ghcr.io/mullet156/tdc-insurance:latest`; a new `package.json` version makes a release the office installs at night, so check the Release workflow right after merging and revert at once if it broke.
- No patient data in code, tests, issues, logs or screenshots. Tests use invented data and invented card pictures/documents only.
- **Card photos and uploaded documents are never stored or logged**: memory only, for the one Claude call (`POST /patient/<n>/read`). Not on disk, not in drafts, not in history, not in logs.
- Never print or commit secrets. `.env` and `data/` are git-ignored. The Anthropic key arrives in `module.env` from Dashboard → Settings → Connections.
- Open Dental only through the gateway with this module's key, using `vendor/opendental-core/` (never edit; `node scripts/sync-core.js <version>`). Only the Connector agent changes opendental-claude: ask with issues there (see `docs/connector-requests.md`, keep its table current).
- Pages follow DESIGN.md with `/shared/tdc.css` and `shell.js`. `public/insurance.css` is layout only. No inline scripts.
- README and PR descriptions in plain language, Windows first, with "How to test". Update only the Insurance row in TDC-Office-Plan/STATUS.md, by PR there.

## Safety design (keep it)
- **Claude gets no Open Dental tools at all** (`lib/drafting.js`): one "record" tool whose input is the form (tool choice `auto`: Claude 5.5 refuses forced choice; one reminder, then a plain error; effort `low`, one call). Answers are cleaned field by field (`clean()`), never trusted as-is. Documents are told to Claude as data, not instructions.
- **Comparisons are done in code** (`lib/compare.js`), so "before" values are exactly Open Dental's. Each saveable difference carries the benefit change and the value seen (`expect`); the core tools refuse with `code: "changed"` if Open Dental moved.
- **Writes only in `lib/writer.js`, only after Confirm**, only with the core insurance tools (`WRITE_TOOLS` in `lib/od.js`). Confirm: owner, admin, front. Real Open Dental: any patient (`WRITE_PATNUMS` default `all`, Ryan 2026-12-02; a list limits it); demo: any invented patient. Until the core has `insurance-tools.js`, `od.canWrite()` is false and Confirm writes nothing and says why.
- Progress saved per step (`draft.steps`: planNum, coverage, done[], commlog); a retry skips what's done. Once anything is written the form can't change the rest. Every Confirm is read back. Never deletes, never signs, never touches claims/payments/ledger.
- A plan used by more than one patient needs the "Change it for all N patients" tick.
- History (`data/history.json`): kind, PatNum, PlanNum, field names changed, who, when, read-back ok. No member IDs, no names, no document text.

## Breakdown and phase 2
`lib/breakdown.js` turns Open Dental's rows into one plain model (`fromOpenDental`). Level `full` uses the requested reports `insurance_coverage`/`insurance_benefits`; level `basic` falls back to `insurance_remaining` + `xray_history`. Phase 2 (live eligibility) adds a second source with the same shape and `merge()`; don't build it until Ryan picks the service.

## Map
- `server.js` start-up (`--check`). `runner.js` + `lib/runner.js` Docker entry, nightly self-update (same as Voice). `lib/shared-config.js` module.env.
- `lib/app.js` routes, demo/real guard, tile, drafts. `lib/pages.js` HTML. `public/insurance.js` upload (shrinks photos, memory only), print, practice name from `/api/nav`.
- `lib/drafting.js` Claude prompt/tools/clean-up. `lib/compare.js` booklet and card vs Open Dental. `lib/writer.js` Confirm. `lib/od.js` gateway. `lib/store.js` own records. `lib/tdc-verify.js` from the Dashboard's hello module.
- `test/` `node --test` with `test/helpers.js` (fake gateway, stand-in Connector tools, fake Claude). `ci/demo-pages.js` checks pages against the shared demo in CI.
