> **Moved (2026-12-12):** this repo is now the folder [`modules/insurance/`](https://github.com/MULLET156/dental-office-suite/tree/main/modules/insurance) in **[MULLET156/dental-office-suite](https://github.com/MULLET156/dental-office-suite)**, with its full history. This repo is archived (read-only); its issues stay readable here. New work, issues and releases go there.

<p><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/MULLET156/TDC-Office-Plan/main/brand/suite/logo-horizontal-dark.svg"><img src="https://raw.githubusercontent.com/MULLET156/TDC-Office-Plan/main/brand/suite/logo-horizontal.svg" alt="Dental Office Suite" height="56"></picture></p>

# Insurance

The **Insurance** module of the Dental Office Suite (TDC Office). The front desk uses it to:

- **Read an insurance card.** Take a photo with a tablet or phone, or upload a scan. Claude reads the carrier, member ID, group number, payer ID, phone and claims address. Staff check each field beside the photo, then tap **Confirm** to save the coverage to Open Dental, plus a new plan if one is needed. **The photo is never kept.**
- **Explain a benefit booklet or an EOB.** Paste the text or upload a PDF or photo. You get a plain-language summary, and every difference from what Open Dental has is flagged. **Confirm** updates the plan's benefits (booklet) or adds a commlog (EOB). **The document is never kept.**
- **See a benefit breakdown** for any patient: plans, annual maximum used and left, deductible, coverage %, x-ray limits with the next covered date, and an estimated patient portion for planned treatment.
- **Print a sheet for the patient.** One page in plain words with the practice's name and logo. It always ends with: *"This sheet is for reference only. It is an estimate based on the information we have, not a guarantee of payment. Please contact your insurance company to confirm your benefits."*
- **Mark benefits verified** after calling the insurer. This adds a commlog "Benefits verified 12/1 by …".
- **History**: who confirmed what, when, and how long Claude took to read it ("read in 4 s"). No documents or photos are kept.
- **Benefits left** looks the same as in every other module (DESIGN.md §5): amber below $500 (change it with `INSURANCE_LOW`), green otherwise.
- A home-screen tile, **Insurance to verify**: patients on the next clinic day whose benefits weren't checked in the last 30 days.

**Who can do what:** front desk, admins and the owner read cards and documents and Confirm. Doctors and hygienists can view breakdowns and print the sheet. Assistants don't see the module.

## Safety

Copied from Voice Charting's design, and in places stricter:
- **Claude never touches Open Dental.** It only reads the photo or document and fills in a form. The module compares that form with Open Dental itself, so the "before" values you see are exactly what Open Dental holds.
- **Nothing is written before Confirm.** Every change is shown before and after. A plan shared by several patients says "This plan is used by N patients", and you must tick "Change it for all N patients".
- **Every write is read back** and shown with ✓ or "Doesn't match".
- **Progress is saved after each step**, so trying Confirm again never writes the same thing twice. If someone changed Open Dental in the meantime, Confirm stops and writes nothing more.
- **Never deletes and never signs anything.** It doesn't touch claims, payments or the ledger.
- **Real Open Dental: Confirm writes to any patient** (Ryan, 2026-12-02). To limit it while testing, set `WRITE_PATNUMS` to patient numbers, for example `8133`. On the demo database, any invented patient.
- **Photos and documents live in memory only**, for the seconds Claude takes to read them. They are never saved to disk and never written to a log.

## What's ready, and what's waiting

| | |
|---|---|
| ✅ In use at TDC (v0.5.0) | Full breakdown (every plan, maximum, deductible met, coverage %, limits, how many patients share a plan), print sheet, reading cards, booklets and EOBs in one quick Claude call, the check and compare screens, history, tile. Insurance's own gateway key |
| ✅ Saving to Open Dental | With the Connector's insurance tools (core 0.34.0). Tested live on PatNum 8133 in the office (card, booklet, Mark benefits verified), and every Confirm runs in CI against the demo Open Dental, read back included. **Confirm writes to any patient** (Ryan, 2026-12-02) |
| 🔜 Phase 2 (Ryan picks a service) | **Check with insurer**: live benefits from an eligibility service, shown in the same breakdown |

## Install

In the office it runs in Docker on the TrueNAS box (`ghcr.io/mullet156/tdc-insurance`, port 3108 on 127.0.0.1, data in `dental-office-suite/insurance`), as part of the one-file install. See **INSTALL.md** in [TDC-Office-Installer](https://github.com/MULLET156/TDC-Office-Installer).

Nobody edits settings by hand:
- the **Anthropic key** is entered in **Dashboard → Settings → Connections** (Claude card, ticked "OK for patient information");
- the module secret and gateway key arrive automatically in `module-settings/insurance/module.env` when Insurance is switched on in **Dashboard → Settings → Modules**.

**Updates:** Insurance updates itself at night when a new version is released. To update now: **Dashboard → Settings → Updates → Update now**. Afterwards, **Insurance → Settings → Test Claude** checks the key and model with an invented card.

To run it alone, use [`truenas/compose.yaml`](truenas/compose.yaml).

## How to test (Windows, on your own PC, with the demo database)

You need **Node.js 20 or newer** ([nodejs.org](https://nodejs.org), the LTS button) and **Git for Windows**.

1. **Start the demo Open Dental.** Open *Command Prompt* and type:
   ```
   git clone https://github.com/MULLET156/opendental-claude
   cd opendental-claude
   npm run demo
   ```
   Leave that window open. It prints a list of **test keys**. Copy the one next to `insurance` (it starts `odg_test_insurance_key_`).
2. **Get Insurance.** Open a second Command Prompt:
   ```
   git clone https://github.com/MULLET156/TDC-Insurance
   cd TDC-Insurance
   copy .env.example .env
   notepad .env
   ```
   In Notepad, fill in:
   - `GATEWAY_KEY=` the test key from step 1;
   - `MODULE_SECRET=` 64 characters of 0–9 and a–f (any you like on your own PC);
   - `ANTHROPIC_API_KEY=` your Anthropic key, only if you want to try reading cards. Never paste it anywhere else.

   Save and close.
3. **Start it:** double-click **`start.cmd`** (or type `npm start`). It should say *"Open Dental: the demo database."*
4. **See it through the Dashboard.** Pages need the Dashboard's header and login. Add Insurance in **Dashboard → Settings → Modules** with the address `http://127.0.0.1:3108`, then open it from the module bar (or **Alt + 4**, or **Ctrl + K** → Insurance).
5. **Try it**, with invented demo patients only:
   - Search "a", open a patient, and look at the breakdown. **Print for patient** should end with the reference-only notice.
   - **Read a card**: photograph any made-up card (never a real patient's card on the demo). Check the fields, then tap **Confirm**: it saves to the demo Open Dental and shows each field read back with ✓.
   - **History** shows the Confirm and "read in N s".
6. **Automatic tests:** `npm test` (no network needed, invented data only).

## For developers

Node.js 20+ built-ins only, no npm dependencies. `npm test` runs everything with a fake gateway and a fake Claude (`test/helpers.js`, which also implements the requested Connector tools). CI runs the tests on Windows and Linux, then runs the module against the shared demo Open Dental and checks it with the Dashboard's `scripts/check-module.js`. Notes for agents: [CLAUDE.md](CLAUDE.md).

## License

Copyright © 2026 Ryan A. Millet. **All rights reserved.** The code is public so it can be read, but it may not be copied, changed, sold or used without written permission. See [LICENSE](LICENSE).
