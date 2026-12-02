# What Insurance needs from the Connector (opendental-claude)

Only the Connector agent changes opendental-claude. These are the requests, written so each can be pasted as its own issue there. All three are done (core 0.31.0). Before they existed, Insurance was built and tested against **invented data** (`test/helpers.js` implements exactly what's described here), and on the demo or in the office it:
- shows what the **existing** reports give (`insurance_remaining`, `xray_history`, `patient_treatment_plan`), and
- says plainly on the Confirm screen that saving to Open Dental waits for these tools. **Nothing is written.**

Status of each request is kept in the table at the bottom.

---

## 1. `Tool request: insurance preset and demo test key`

**What:** a gateway preset `insurance` (`gateway/presets.js`) and a published demo test key (`odg_test_insurance_key_0007` or similar) in `opendental-demo/stack.js`.

**Allow list (narrowest that works):**
- Reports: `insurance_coverage`, `insurance_benefits`, `insurance_verified` (below), plus the existing `insurance_remaining`, `xray_history`, `patient_treatment_plan`, `daysheet`.
- `GET /patients`, `/patients/*` (search and pick a patient), `/carriers`, `/covcats`, `/procedurecodes`, `/commlogs`.
- The writes in request 3, and nothing else: `POST /carriers`, `POST /insplans`, `PUT /insplans/*`, `POST /inssubs`, `PUT /inssubs/*`, `POST /patplans`, `PUT /patplans/*`, `POST /benefits`, `PUT /benefits/*`, `POST /commlogs`.
- **No** `DELETE` of anything. No claims, payments or ledger.
- `maxBodyBytes` 64 KB is plenty (card photos and PDFs never go to the gateway; they go to Claude only).

**Demo:** the demo Open Dental accepts those POST/PUTs on its invented data (it already answers `GET /patplans`, `/inssubs/{n}`, `/insplans/{n}`, `/benefits`, `/carriers` and `POST /commlogs`).

## 2. `Report request: insurance_coverage, insurance_benefits, insurance_verified`

All read-only. "As recorded in Open Dental", never a live check.

**`insurance_coverage`** `{ patient: id }`: one row per plan the patient has (every Ordinal):

| Column | From |
|---|---|
| PatPlanNum, Ordinal, Relationship (0 self, 1 spouse, 2 child, …), PatID | patplan |
| InsSubNum, Subscriber (PatNum), SubscriberName ("Last, First"), SubscriberID, DateEffective, DateTerm | inssub |
| PlanNum, GroupName, GroupNum, MonthRenew, PlanType, PlanNote (first 500 chars) | insplan |
| CarrierNum, CarrierName, ElectID (payer ID), Phone, Address, City, State, Zip | carrier |
| PatientsOnPlan: how many patients have a patplan on a sub of this PlanNum | count |
| BenefitYearStart, AnnualMax, Used (same rules as `insurance_remaining`, but for this sub) | |
| DeductibleInd, DeductibleMet: the individual general deductible on the plan, and `SUM(claimproc.DedApplied)` this benefit year for this sub | |

**`insurance_benefits`** `{ plans: ids, patplans: ids }`: the benefit rows for those plans (and patient overrides), each with `BenefitNum, PlanNum, PatPlanNum, CovCatNum, CovCatName` (`covcat.Description`), `EbenefitCat`, `BenefitType, Percent, MonetaryAmt, TimePeriod, QuantityQualifier, Quantity, CodeNum, ProcCode, CodeGroupNum, CodeGroupName, CoverageLevel`. Insurance turns these into plain words; the report just lists them.

**`insurance_verified`** `{ patients: ids }` or `{ date }` (everyone on that day's schedule): `PatNum, LastVerified` = the date of the newest commlog for the patient whose note starts with `Benefits verified` (the text Insurance writes). For the tile *Insurance to verify*.

## 3. `Tool request: insurance write tools in core (insurance-tools.js)`

A new `core/insurance-tools.js`, `buildInsuranceTools(client, { allowWrites })`, like `clinical-tools.js`. Insurance vendors it and calls only these, only after a staff member taps **Confirm**. Claude never gets them.

Common safety, every tool:
- Checks the patient exists, and that the sub/patplan/plan named belongs to that patient (or, for a plan, is used by them).
- Validates every input (lengths, numbers, enums); refuses unknown fields.
- **Never deletes** a plan, sub, patplan, benefit or commlog. Never touches claims, payments or the ledger. Never signs anything.
- **Reads back** what it wrote and returns it.
- **Optimistic check** on every update: the call carries the values the person saw (`expect`); if Open Dental now holds something else, it refuses with `code: "changed"` and writes nothing.

| Tool | Input | Does | Returns |
|---|---|---|---|
| `od_ins_find_plans` (read) | `carrier_name?`, `group_num?`, `elect_id?` | Lists matching plans | `[{ PlanNum, CarrierNum, CarrierName, GroupName, GroupNum, ElectID, PatientsOnPlan }]` |
| `od_ins_create_plan` | `carrier_name`, `elect_id?`, `phone?`, `address?`, `city?`, `state?`, `zip?`, `group_name?`, `group_num?`, `month_renew?` | Uses an existing carrier with the same name (and payer ID) or creates one, then creates the plan | `{ PlanNum, CarrierNum, createdCarrier }` |
| `od_ins_update_plan` | `plan_num`, `changes` (group_name, group_num, month_renew, carrier phone/address), `expect` | Updates the plan (and carrier contact fields) | `{ plan, patientsOnPlan }` read back |
| `od_ins_add_coverage` | `pat_num`, `plan_num`, `subscriber_pat_num`, `subscriber_id`, `relationship`, `ordinal`, `date_effective?` | Finds or creates the sub (same plan, subscriber and ID), then adds the patplan. Refuses if the patient already has this sub | `{ InsSubNum, PatPlanNum }` read back |
| `od_ins_update_coverage` | `pat_num`, `pat_plan_num`, `changes` (subscriber_id, relationship, ordinal, date_effective, date_term), `expect` | Updates that patient's patplan/sub | read back |
| `od_ins_set_benefits` | `plan_num`, `changes: [{ benefit_num?, set: {…}, expect? }]`, plan-level only (`PatPlanNum` 0) | Adds or updates benefit rows. Never deletes; "remove" is not offered | `{ benefits: [...] }` read back for that plan |
| `od_ins_mark_verified` (agreed in #56) | `pat_num`, `pat_plan_num`, `kind` (`enrollment` \| `benefits`) | Sets Open Dental's own Insurance Verification date for that coverage (`insverify`), so staff see it in Open Dental's Insurance Verification list | read back |
| `od_add_commlog` | `pat_num`, `note` (≤ 2000 chars), `comm_type?` (default the "Insurance" commlog type, else "Misc"), `mode?` | Adds one commlog, dated now, `UserNum` 0 | `{ CommlogNum }` read back |

---

| # | Request | Filed as | State |
|---|---|---|---|
| 1 | Insurance preset and demo test key | [opendental-claude#54](https://github.com/MULLET156/opendental-claude/issues/54) | **done** (0.30.2 reads, 0.31.0 writes) |
| 2 | Reports `insurance_coverage`, `insurance_benefits`, `insurance_verified` | [opendental-claude#55](https://github.com/MULLET156/opendental-claude/issues/55) | **done** in 0.30.0; Insurance uses them (0.2.0) |
| 3 | Write tools `insurance-tools.js` (+ `od_ins_mark_verified`) | [opendental-claude#56](https://github.com/MULLET156/opendental-claude/issues/56) | **done** in 0.31.0, tested live on 8133 by the Connector. The tools take the API's words; Insurance translates the reports' numbers with the core's own lists. Insurance uses them from 0.3.0 |
