"use strict";
/**
 * Insurance tools (issue #56): the Insurance module's changes to insurance records,
 * called only after a staff member taps Confirm. Claude in chat doesn't get these.
 *
 *   const { buildInsuranceTools } = require("./insurance-tools");
 *   const tools = buildInsuranceTools(client, { allowWrites: true });   // client: gateway or Open Dental
 *   await tools.find((t) => t.name === "od_ins_add_coverage").run({ ... });
 *
 * Safety, every tool:
 *  - Checks the patient exists, and that the coverage (patplan) named belongs to them.
 *  - Validates every input (lengths, numbers, the API's words) and refuses unknown fields.
 *  - Never deletes a carrier, plan, subscriber, coverage, benefit or commlog; never touches
 *    claims, payments or the ledger; never signs anything.
 *  - Updates carry `expect`: the values the person saw. If Open Dental now holds
 *    something else, the tool refuses with code "changed" and writes nothing.
 *  - Reads back what it wrote and returns that; a change that didn't take is reported
 *    with code "not_applied".
 *
 * Open Dental's API uses words for coded values (Relationship "Self", BenefitType
 * "Limitations", TimePeriod "CalendarYear", ...); these tools take and return those words.
 */

const { ODError, listAll, checkDate, recordId } = require("./odclient");
const { runReport } = require("./reports");

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const words = (list, description) => ({ type: "string", enum: list, description });

const RELATIONSHIP = ["Self", "Spouse", "Child", "Employee", "HandicapDep", "SignifOther", "InjuredPlantiff", "LifePartner", "Dependent"];
const BENEFIT_TYPE = ["ActiveCoverage", "CoInsurance", "Deductible", "CoPayment", "Exclusions", "Limitations", "WaitingPeriod"];
const TIME_PERIOD = ["None", "ServiceYear", "CalendarYear", "Lifetime", "Years", "NumberInLast12Months"];
const QUANTITY_QUALIFIER = ["None", "NumberOfServices", "AgeLimit", "Visits", "Years", "Months"];
const COVERAGE_LEVEL = ["None", "Individual", "Family"];
const PLAN_TYPE = { percentage: "", ppo: "p", flat_copay: "f", capitation: "c" };

const EMPTY_DATE = /^0001-01-01/;
const dateOnly = (v) => (v && !EMPTY_DATE.test(String(v)) ? String(v).slice(0, 10) : "");
const norm = (v) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
// Open Dental reformats phone numbers ("(541) 555-0100" is stored as "(541)555-0100", seen live
// 2026-12-01), so phones are compared by their digits.
const digits = (v) => String(v ?? "").replace(/\D/g, "");
const PHONE_KEYS = new Set(["carrier_phone", "Phone"]);
const sameField = (k, a, b) => (PHONE_KEYS.has(k) ? digits(a) === digits(b) : same(a, b));

function bad(msg) {
  return new ODError(`${msg} Nothing was changed.`, { code: "bad_input" });
}

/** Refuse fields the tool doesn't know (the schema says so too; this holds without a schema check). */
function onlyKeys(name, o, allowed) {
  if (o === undefined) return {};
  if (!o || typeof o !== "object" || Array.isArray(o)) throw bad(`${name} must be an object.`);
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`${name} has an unknown field "${k}" (allowed: ${allowed.join(", ")}).`);
  return o;
}

function text(name, v, { max = 100, required = false, pattern, describe } = {}) {
  if (v === undefined || v === null || (typeof v === "string" && !v.trim() && !required)) {
    if (required) throw bad(`${name} is required.`);
    return undefined;
  }
  if (typeof v !== "string") throw bad(`${name} must be text.`);
  const s = v.replace(/\s+/g, " ").trim();
  if (required && !s) throw bad(`${name} is required.`);
  if (s.length > max) throw bad(`${name} is too long (over ${max} characters).`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw bad(`${name} has control characters.`);
  if (pattern && s && !pattern.test(s)) throw bad(`${name} ${describe}.`);
  return s;
}

function whole(name, v, { min, max, required = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`${name} is required.`);
    return undefined;
  }
  if (typeof v === "string" && /^-?\d+$/.test(v)) v = Number(v);
  if (!Number.isSafeInteger(v) || (min !== undefined && v < min) || (max !== undefined && v > max)) throw bad(`${name} must be a whole number from ${min} to ${max}.`);
  return v;
}

function money(name, v) {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "string" && /^-?\d+(\.\d{1,2})?$/.test(v)) v = Number(v);
  if (typeof v !== "number" || !Number.isFinite(v) || v < -1 || v > 1000000 || Math.round(v * 100) !== v * 100) throw bad(`${name} must be an amount (up to 2 decimals), or -1 for none.`);
  return v;
}

function oneOf(name, v, list, { required = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`${name} is required (${list.join(", ")}).`);
    return undefined;
  }
  if (!list.includes(v)) throw bad(`${name} must be one of: ${list.join(", ")}.`);
  return v;
}

const date = (name, v, opts) => {
  if (v === undefined || v === null || v === "") {
    if (opts && opts.required) throw bad(`${name} is required (yyyy-MM-dd).`);
    return undefined;
  }
  checkDate(name, v, opts);
  return v;
};

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** expect: compare each key the person saw with what Open Dental holds now. */
function checkExpect(expect, current, what) {
  const diffs = [];
  for (const [k, seen] of Object.entries(expect)) {
    const now = current[k];
    const eq = typeof seen === "number" || typeof now === "number" ? Number(seen) === Number(now) : sameField(k, seen, now);
    if (!eq) diffs.push(`${k}: you saw "${seen ?? ""}", Open Dental now has "${now ?? ""}"`);
  }
  if (diffs.length) {
    throw new ODError(`${what} changed since it was shown (${diffs.join("; ")}). Nothing was changed; look again and confirm.`, { code: "changed" });
  }
}

function needExpect(expect, changes, what) {
  const missing = Object.keys(changes).filter((k) => !Object.prototype.hasOwnProperty.call(expect || {}, k));
  if (missing.length) throw bad(`${what}: expect must give the value shown for every field being changed (missing: ${missing.join(", ")}).`);
}

/**
 * @param {{ request: Function, runReport?: Function, shortQuery?: Function }} od  gateway or Open Dental client
 * @param {{ allowWrites?: boolean, today?: () => string }} opts
 */
function buildInsuranceTools(od, { allowWrites = false, today = localToday } = {}) {
  const needWrites = () => {
    if (!allowWrites) throw new ODError("Insurance changes are turned off for this connection. Nothing was changed.", { code: "forbidden" });
  };
  const get = (path, params) => od.request("GET", path, params ? { params } : {});
  // Every page: Open Dental lists 100 at a time (#71).
  const list = (path, params) => listAll(od, path, params);

  async function patient(patNum) {
    let p;
    try {
      p = await get(`/patients/${patNum}`);
    } catch (e) {
      if (e && (e.status === 404 || e.code === "not_found")) p = null;
      else throw e;
    }
    if (!p || Number(p.PatNum) !== patNum) throw new ODError(`Patient ${patNum} was not found. Nothing was changed.`, { code: "not_found" });
    return p;
  }

  async function patPlanOf(patNum, patPlanNum) {
    const mine = await list("/patplans", { PatNum: patNum });
    const pp = mine.find((x) => Number(x.PatPlanNum) === patPlanNum);
    if (!pp || Number(pp.PatNum) !== patNum) {
      throw new ODError(`Coverage ${patPlanNum} doesn't belong to patient ${patNum}. Nothing was changed.`, { code: "forbidden" });
    }
    return { pp, mine };
  }

  async function plan(planNum) {
    let p;
    try {
      p = await get(`/insplans/${planNum}`);
    } catch (e) {
      if (e && (e.status === 404 || e.code === "not_found")) p = null;
      else throw e;
    }
    if (!p || Number(p.PlanNum) !== planNum) throw new ODError(`Insurance plan ${planNum} was not found. Nothing was changed.`, { code: "not_found" });
    return p;
  }

  async function carrier(carrierNum) {
    const c = await get(`/carriers/${carrierNum}`);
    if (!c || Number(c.CarrierNum) !== carrierNum) throw new ODError(`Carrier ${carrierNum} was not found. Nothing was changed.`, { code: "not_found" });
    return c;
  }

  async function usage(planNums) {
    if (!planNums.length) return new Map();
    const { rows } = await runReport(od, "insurance_plan_usage", { plans: planNums });
    return new Map(rows.map((r) => [Number(r.PlanNum), r]));
  }

  const planView = (p, c, use) => ({
    PlanNum: Number(p.PlanNum),
    CarrierNum: Number(p.CarrierNum),
    CarrierName: c ? c.CarrierName : null,
    ElectID: c ? c.ElectID || "" : "",
    GroupName: p.GroupName || "",
    GroupNum: p.GroupNum || "",
    MonthRenew: Number(p.MonthRenew || 0),
    PlanType: p.PlanType || "",
    PatientsOnPlan: use ? use.PatientsOnPlan : null,
  });

  const notApplied = (what) => new ODError(`Open Dental accepted the change but ${what} doesn't show it. Check in Open Dental before retrying.`, { code: "not_applied" });

  return [
    // ---------------------------------------------------------------- read
    {
      name: "od_ins_find_plans",
      annotations: READ,
      description: "Find insurance plans by carrier name (words in it), group number and/or payer ID: PlanNum, carrier, payer ID, group name and number, and how many patients use each plan.",
      inputSchema: obj({ carrier_name: str("Words in the carrier's name."), group_num: str("Group number, exactly."), elect_id: str("Payer ID, exactly.") }),
      run: async (a) => {
        onlyKeys("input", a, ["carrier_name", "group_num", "elect_id"]);
        const name = text("carrier_name", a.carrier_name, { max: 100 });
        const group = text("group_num", a.group_num, { max: 25 });
        const elect = text("elect_id", a.elect_id, { max: 10 });
        if (!name && !group && !elect) throw bad("Give carrier_name, group_num or elect_id.");
        const carriers = await list("/carriers");
        const byNum = new Map(carriers.map((c) => [Number(c.CarrierNum), c]));
        let plans;
        if (name || elect) {
          const w = name ? name.toLowerCase().split(" ") : [];
          const hit = carriers.filter((c) => w.every((x) => String(c.CarrierName || "").toLowerCase().includes(x)) && (!elect || same(c.ElectID, elect)));
          if (hit.length > 25) throw bad(`${hit.length} carriers match; narrow the carrier name or add the payer ID.`);
          plans = (await Promise.all(hit.map((c) => list("/insplans", { CarrierNum: c.CarrierNum })))).flat();
        } else {
          plans = await list("/insplans").catch((e) => {
            if (e && e.code === "too_many") throw bad("There are too many plans to search by group number alone. Add the carrier name or payer ID.");
            throw e;
          });
        }
        if (group) plans = plans.filter((p) => same(p.GroupNum, group));
        plans = plans.filter((p) => String(p.IsHidden) !== "true").slice(0, 200);
        const use = await usage(plans.map((p) => Number(p.PlanNum)));
        return { results: plans.map((p) => planView(p, byNum.get(Number(p.CarrierNum)), use.get(Number(p.PlanNum)))), count: plans.length };
      },
    },

    // ---------------------------------------------------------------- plans
    {
      name: "od_ins_create_plan",
      annotations: WRITE,
      description:
        "CHANGE. Create an insurance plan. Uses the existing carrier with the same name (and payer ID, when given), or creates the carrier. Refuses when that carrier already has a plan with the same group number (use that plan).",
      inputSchema: obj({
        carrier_name: str("Carrier name."),
        elect_id: str("Payer ID."),
        phone: str("Carrier phone."),
        address: str("Carrier street address."),
        city: str("Carrier city."),
        state: str("Carrier state (2 letters)."),
        zip: str("Carrier ZIP."),
        group_name: str("Group (employer) name."),
        group_num: str("Group number."),
        month_renew: int("Benefit year renewal month, 1-12; 0 = calendar year."),
        plan_type: words(Object.keys(PLAN_TYPE), "Plan type. Default: Open Dental's default."),
      }, ["carrier_name"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["carrier_name", "elect_id", "phone", "address", "city", "state", "zip", "group_name", "group_num", "month_renew", "plan_type"]);
        const c = {
          CarrierName: text("carrier_name", a.carrier_name, { required: true, max: 100 }),
          ElectID: text("elect_id", a.elect_id, { max: 10, pattern: /^[A-Za-z0-9-]+$/, describe: "may only have letters, numbers and dashes" }),
          Phone: text("phone", a.phone, { max: 30, pattern: /^[0-9()+.\- x]+$/i, describe: "must look like a phone number" }),
          Address: text("address", a.address, { max: 100 }),
          City: text("city", a.city, { max: 50 }),
          State: text("state", a.state, { max: 2, pattern: /^[A-Za-z]{2}$/, describe: "must be 2 letters" }),
          Zip: text("zip", a.zip, { max: 10, pattern: /^\d{5}(-\d{4})?$/, describe: "must be a ZIP code" }),
        };
        const p = {
          GroupName: text("group_name", a.group_name, { max: 50 }),
          GroupNum: text("group_num", a.group_num, { max: 25 }),
          MonthRenew: whole("month_renew", a.month_renew, { min: 0, max: 12 }),
          PlanType: a.plan_type === undefined ? undefined : PLAN_TYPE[oneOf("plan_type", a.plan_type, Object.keys(PLAN_TYPE))],
        };
        const carriers = await list("/carriers");
        const matches = carriers.filter((x) => same(x.CarrierName, c.CarrierName) && (!c.ElectID || same(x.ElectID, c.ElectID)));
        if (matches.length > 1) throw bad(`${matches.length} carriers are named "${c.CarrierName}"${c.ElectID ? ` with payer ID ${c.ElectID}` : ""}; give the payer ID, or combine them in Open Dental first.`);
        let car = matches[0];
        if (car && p.GroupNum) {
          const dup = (await list("/insplans", { CarrierNum: car.CarrierNum })).find((x) => same(x.GroupNum, p.GroupNum) && String(x.IsHidden) !== "true");
          if (dup) throw new ODError(`${car.CarrierName} already has a plan with group number ${p.GroupNum} (plan ${dup.PlanNum}). Use that plan. Nothing was changed.`, { code: "exists" });
        }
        let createdCarrier = false;
        if (!car) {
          const body = Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined));
          car = await od.request("POST", "/carriers", { body });
          createdCarrier = true;
          if (!car || !Number(car.CarrierNum)) throw notApplied("the carrier list");
        }
        const body = { CarrierNum: Number(car.CarrierNum), ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) };
        const made = await od.request("POST", "/insplans", { body });
        const planNum = Number(made && made.PlanNum);
        if (!planNum) throw notApplied("the plan list");
        const back = await plan(planNum);
        if (Number(back.CarrierNum) !== Number(car.CarrierNum) || (p.GroupNum && !same(back.GroupNum, p.GroupNum))) throw notApplied(`plan ${planNum}`);
        return { results: { PlanNum: planNum, CarrierNum: Number(car.CarrierNum), createdCarrier, plan: planView(back, car, null) }, verified: "Read back from Open Dental after saving." };
      },
    },
    {
      name: "od_ins_update_plan",
      annotations: WRITE,
      description:
        "CHANGE. Update an insurance plan (group name or number, renewal month) and its carrier's contact details. A plan is shared by everyone on it, and a carrier by all its plans: the answer says how many patients use the plan. expect = the values shown for every field being changed.",
      inputSchema: obj({
        plan_num: int("PlanNum"),
        pat_num: int("Optional: the patient this was opened from; refused unless they're on the plan."),
        changes: obj({ group_name: str(""), group_num: str(""), month_renew: int("1-12; 0 = calendar year"), carrier_phone: str(""), carrier_address: str(""), carrier_city: str(""), carrier_state: str(""), carrier_zip: str("") }),
        expect: { type: "object", description: "The values shown, with the same keys as changes." },
      }, ["plan_num", "changes", "expect"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["plan_num", "pat_num", "changes", "expect"]);
        const planNum = recordId("plan_num", a.plan_num);
        const KEYS = ["group_name", "group_num", "month_renew", "carrier_phone", "carrier_address", "carrier_city", "carrier_state", "carrier_zip"];
        const ch = onlyKeys("changes", a.changes, KEYS);
        if (!Object.keys(ch).length) throw bad("changes is empty.");
        onlyKeys("expect", a.expect, KEYS);
        needExpect(a.expect, ch, "Plan");
        const planBody = {};
        const carBody = {};
        if ("group_name" in ch) planBody.GroupName = text("group_name", ch.group_name, { max: 50 }) ?? "";
        if ("group_num" in ch) planBody.GroupNum = text("group_num", ch.group_num, { max: 25 }) ?? "";
        if ("month_renew" in ch) planBody.MonthRenew = whole("month_renew", ch.month_renew, { min: 0, max: 12, required: true });
        if ("carrier_phone" in ch) carBody.Phone = text("carrier_phone", ch.carrier_phone, { max: 30, pattern: /^[0-9()+.\- x]+$/i, describe: "must look like a phone number" }) ?? "";
        if ("carrier_address" in ch) carBody.Address = text("carrier_address", ch.carrier_address, { max: 100 }) ?? "";
        if ("carrier_city" in ch) carBody.City = text("carrier_city", ch.carrier_city, { max: 50 }) ?? "";
        if ("carrier_state" in ch) carBody.State = text("carrier_state", ch.carrier_state, { max: 2, pattern: /^[A-Za-z]{2}$/, describe: "must be 2 letters" }) ?? "";
        if ("carrier_zip" in ch) carBody.Zip = text("carrier_zip", ch.carrier_zip, { max: 10, pattern: /^\d{5}(-\d{4})?$/, describe: "must be a ZIP code" }) ?? "";
        const p = await plan(planNum);
        const c = await carrier(Number(p.CarrierNum));
        if (a.pat_num !== undefined) {
          const patNum = recordId("pat_num", a.pat_num);
          await patient(patNum);
          const subs = await list("/inssubs", { PlanNum: planNum });
          const mine = await list("/patplans", { PatNum: patNum });
          if (!mine.some((pp) => subs.some((s) => Number(s.InsSubNum) === Number(pp.InsSubNum)))) throw new ODError(`Patient ${patNum} isn't on plan ${planNum}. Nothing was changed.`, { code: "forbidden" });
        }
        const now = { group_name: p.GroupName, group_num: p.GroupNum, month_renew: Number(p.MonthRenew || 0), carrier_phone: c.Phone, carrier_address: c.Address, carrier_city: c.City, carrier_state: c.State, carrier_zip: c.Zip };
        checkExpect(Object.fromEntries(Object.keys(ch).map((k) => [k, a.expect[k]])), now, `Plan ${planNum}`);
        if (Object.keys(planBody).length) await od.request("PUT", `/insplans/${planNum}`, { body: planBody });
        if (Object.keys(carBody).length) await od.request("PUT", `/carriers/${c.CarrierNum}`, { body: carBody });
        const p2 = await plan(planNum);
        const c2 = await carrier(Number(p.CarrierNum));
        for (const [k, v] of Object.entries(planBody)) if (k === "MonthRenew" ? Number(p2[k]) !== v : !same(p2[k], v)) throw notApplied(`plan ${planNum}`);
        for (const [k, v] of Object.entries(carBody)) if (!sameField(k, c2[k], v)) throw notApplied(`carrier ${c.CarrierNum}`);
        const use = (await usage([planNum])).get(planNum);
        return {
          results: { plan: planView(p2, c2, use), carrier: { CarrierNum: Number(c2.CarrierNum), Phone: c2.Phone || "", Address: c2.Address || "", City: c2.City || "", State: c2.State || "", Zip: c2.Zip || "" }, patientsOnPlan: use ? use.PatientsOnPlan : null },
          verified: "Read back from Open Dental after saving.",
        };
      },
    },

    // ---------------------------------------------------------------- coverage
    {
      name: "od_ins_add_coverage",
      annotations: WRITE,
      description:
        "CHANGE. Give a patient coverage on a plan: finds the subscriber on that plan with that subscriber ID (or creates them), then adds the patient's coverage at the given order (1 = primary). Refused when the patient already has that subscriber, or already has coverage at that order.",
      inputSchema: obj({
        pat_num: int("PatNum of the patient getting coverage."),
        plan_num: int("PlanNum"),
        subscriber_pat_num: int("PatNum of the subscriber (the policy holder)."),
        subscriber_id: str("Subscriber ID on the card."),
        relationship: words(RELATIONSHIP, "Patient's relationship to the subscriber."),
        ordinal: int("1 primary, 2 secondary, ..."),
        date_effective: str("yyyy-MM-dd, optional."),
      }, ["pat_num", "plan_num", "subscriber_pat_num", "subscriber_id", "relationship", "ordinal"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["pat_num", "plan_num", "subscriber_pat_num", "subscriber_id", "relationship", "ordinal", "date_effective"]);
        const patNum = recordId("pat_num", a.pat_num);
        const planNum = recordId("plan_num", a.plan_num);
        const subNum = recordId("subscriber_pat_num", a.subscriber_pat_num);
        const subId = text("subscriber_id", a.subscriber_id, { required: true, max: 40, pattern: /^[A-Za-z0-9 -]+$/, describe: "may only have letters, numbers, spaces and dashes" });
        const rel = oneOf("relationship", a.relationship, RELATIONSHIP, { required: true });
        const ordinal = whole("ordinal", a.ordinal, { min: 1, max: 4, required: true });
        const eff = date("date_effective", a.date_effective);
        if (rel === "Self" && subNum !== patNum) throw bad('relationship "Self" means the patient is the subscriber; subscriber_pat_num must be the patient.');
        if (rel !== "Self" && subNum === patNum) throw bad(`the patient is the subscriber, so relationship must be "Self".`);
        await patient(patNum);
        if (subNum !== patNum) await patient(subNum);
        await plan(planNum);
        const mine = await list("/patplans", { PatNum: patNum });
        const clash = mine.find((pp) => Number(pp.Ordinal) === ordinal);
        if (clash) throw bad(`Patient ${patNum} already has coverage ${clash.PatPlanNum} as number ${ordinal}; change its order first.`);
        const subs = await list("/inssubs", { PlanNum: planNum, Subscriber: subNum });
        let sub = subs.find((s) => Number(s.PlanNum) === planNum && Number(s.Subscriber) === subNum && same(s.SubscriberID, subId));
        if (sub && mine.some((pp) => Number(pp.InsSubNum) === Number(sub.InsSubNum))) throw new ODError(`Patient ${patNum} already has this coverage (subscriber ${sub.InsSubNum}). Nothing was changed.`, { code: "exists" });
        let createdSub = false;
        if (!sub) {
          sub = await od.request("POST", "/inssubs", { body: { PlanNum: planNum, Subscriber: subNum, SubscriberID: subId, ...(eff ? { DateEffective: eff } : {}) } });
          createdSub = true;
          if (!sub || !Number(sub.InsSubNum)) throw notApplied("the subscriber list");
        }
        const made = await od.request("POST", "/patplans", { body: { PatNum: patNum, InsSubNum: Number(sub.InsSubNum), Ordinal: ordinal, Relationship: rel } });
        const ppNum = Number(made && made.PatPlanNum);
        const back = (await list("/patplans", { PatNum: patNum })).find((x) => Number(x.PatPlanNum) === ppNum);
        if (!ppNum || !back || Number(back.InsSubNum) !== Number(sub.InsSubNum) || Number(back.Ordinal) !== ordinal || back.Relationship !== rel) throw notApplied(`patient ${patNum}'s coverage`);
        return { results: { InsSubNum: Number(sub.InsSubNum), PatPlanNum: ppNum, createdSubscriber: createdSub, Ordinal: ordinal, Relationship: rel }, verified: "Read back from Open Dental after saving." };
      },
    },
    {
      name: "od_ins_update_coverage",
      annotations: WRITE,
      description:
        "CHANGE. Update a patient's coverage: subscriber ID, effective and term dates (these are the subscriber's, shared with family on the same subscriber), relationship and order. expect = the values shown for every field being changed.",
      inputSchema: obj({
        pat_num: int("PatNum"),
        pat_plan_num: int("PatPlanNum (the patient's coverage)."),
        changes: obj({ subscriber_id: str(""), relationship: words(RELATIONSHIP, ""), ordinal: int("1-4"), date_effective: str("yyyy-MM-dd"), date_term: str("yyyy-MM-dd, or empty to clear") }),
        expect: { type: "object", description: "The values shown, with the same keys as changes." },
      }, ["pat_num", "pat_plan_num", "changes", "expect"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["pat_num", "pat_plan_num", "changes", "expect"]);
        const patNum = recordId("pat_num", a.pat_num);
        const ppNum = recordId("pat_plan_num", a.pat_plan_num);
        const KEYS = ["subscriber_id", "relationship", "ordinal", "date_effective", "date_term"];
        const ch = onlyKeys("changes", a.changes, KEYS);
        if (!Object.keys(ch).length) throw bad("changes is empty.");
        onlyKeys("expect", a.expect, KEYS);
        needExpect(a.expect, ch, "Coverage");
        const ppBody = {};
        const subBody = {};
        if ("subscriber_id" in ch) subBody.SubscriberID = text("subscriber_id", ch.subscriber_id, { required: true, max: 40, pattern: /^[A-Za-z0-9 -]+$/, describe: "may only have letters, numbers, spaces and dashes" });
        if ("relationship" in ch) ppBody.Relationship = oneOf("relationship", ch.relationship, RELATIONSHIP, { required: true });
        if ("ordinal" in ch) ppBody.Ordinal = whole("ordinal", ch.ordinal, { min: 1, max: 4, required: true });
        if ("date_effective" in ch) subBody.DateEffective = date("date_effective", ch.date_effective, { required: true });
        if ("date_term" in ch) subBody.DateTerm = ch.date_term === "" || ch.date_term === null ? "0001-01-01" : date("date_term", ch.date_term, { required: true });
        await patient(patNum);
        const { pp, mine } = await patPlanOf(patNum, ppNum);
        const sub = await get(`/inssubs/${pp.InsSubNum}`);
        if (ppBody.Relationship === "Self" && Number(sub.Subscriber) !== patNum) throw bad('relationship "Self" means the patient is the subscriber, and they aren\'t on this coverage.');
        if (ppBody.Ordinal !== undefined && ppBody.Ordinal !== Number(pp.Ordinal)) {
          const clash = mine.find((x) => Number(x.Ordinal) === ppBody.Ordinal && Number(x.PatPlanNum) !== ppNum);
          if (clash) throw bad(`Patient ${patNum} already has coverage ${clash.PatPlanNum} as number ${ppBody.Ordinal}; change that one first.`);
        }
        const now = { subscriber_id: sub.SubscriberID, relationship: pp.Relationship, ordinal: Number(pp.Ordinal), date_effective: dateOnly(sub.DateEffective), date_term: dateOnly(sub.DateTerm) };
        checkExpect(Object.fromEntries(Object.keys(ch).map((k) => [k, a.expect[k] ?? ""])), now, `Coverage ${ppNum}`);
        if (Object.keys(subBody).length) await od.request("PUT", `/inssubs/${pp.InsSubNum}`, { body: subBody });
        if (Object.keys(ppBody).length) await od.request("PUT", `/patplans/${ppNum}`, { body: ppBody });
        const pp2 = (await list("/patplans", { PatNum: patNum })).find((x) => Number(x.PatPlanNum) === ppNum);
        const sub2 = await get(`/inssubs/${pp.InsSubNum}`);
        if (!pp2) throw notApplied(`coverage ${ppNum}`);
        if (ppBody.Relationship && pp2.Relationship !== ppBody.Relationship) throw notApplied(`coverage ${ppNum}`);
        if (ppBody.Ordinal !== undefined && Number(pp2.Ordinal) !== ppBody.Ordinal) throw notApplied(`coverage ${ppNum}`);
        if (subBody.SubscriberID && !same(sub2.SubscriberID, subBody.SubscriberID)) throw notApplied(`subscriber ${pp.InsSubNum}`);
        if (subBody.DateEffective && dateOnly(sub2.DateEffective) !== subBody.DateEffective) throw notApplied(`subscriber ${pp.InsSubNum}`);
        if (subBody.DateTerm !== undefined && dateOnly(sub2.DateTerm) !== dateOnly(subBody.DateTerm)) throw notApplied(`subscriber ${pp.InsSubNum}`);
        return {
          results: { PatPlanNum: ppNum, InsSubNum: Number(pp.InsSubNum), Ordinal: Number(pp2.Ordinal), Relationship: pp2.Relationship, SubscriberID: sub2.SubscriberID, DateEffective: dateOnly(sub2.DateEffective), DateTerm: dateOnly(sub2.DateTerm) },
          verified: "Read back from Open Dental after saving.",
        };
      },
    },

    // ---------------------------------------------------------------- benefits
    {
      name: "od_ins_set_benefits",
      annotations: WRITE,
      description:
        "CHANGE. Add or update a plan's benefit rows (plan level only; patient overrides are not changed here). Each change: benefit_num to update an existing row (with expect = the values shown), or none to add one. Never deletes. Values use Open Dental's words (BenefitType Limitations, TimePeriod CalendarYear, ...). All changes are checked before any is saved.",
      inputSchema: obj({
        plan_num: int("PlanNum"),
        changes: {
          type: "array",
          maxItems: 50,
          items: obj({
            benefit_num: int("BenefitNum to update; omit to add."),
            set: obj({
              benefit_type: words(BENEFIT_TYPE, ""),
              coverage_level: words(COVERAGE_LEVEL, ""),
              cov_cat_num: int("Coverage category (0 = general)."),
              percent: int("0-100, or -1 for none."),
              monetary_amt: { type: "number", description: "Amount, or -1 for none." },
              time_period: words(TIME_PERIOD, ""),
              quantity_qualifier: words(QUANTITY_QUALIFIER, ""),
              quantity: int("0-100"),
              proc_code: str("A procedure code, e.g. D0274."),
              code_group_num: int("A code group."),
            }),
            expect: { type: "object", description: "For an update: the values shown, with the same keys as set." },
          }, ["set"]),
        },
      }, ["plan_num", "changes"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["plan_num", "changes"]);
        const planNum = recordId("plan_num", a.plan_num);
        if (!Array.isArray(a.changes) || !a.changes.length || a.changes.length > 50) throw bad("changes must list 1-50 changes.");
        await plan(planNum);
        const KEYS = ["benefit_type", "coverage_level", "cov_cat_num", "percent", "monetary_amt", "time_period", "quantity_qualifier", "quantity", "proc_code", "code_group_num"];
        const API = { benefit_type: "BenefitType", coverage_level: "CoverageLevel", cov_cat_num: "CovCatNum", percent: "Percent", monetary_amt: "MonetaryAmt", time_period: "TimePeriod", quantity_qualifier: "QuantityQualifier", quantity: "Quantity", proc_code: "procCode", code_group_num: "CodeGroupNum" };
        const existing = await list("/benefits", { PlanNum: planNum });
        const byNum = new Map(existing.map((b) => [Number(b.BenefitNum), b]));
        // Check everything first; save nothing until all changes pass.
        const plan2 = a.changes.map((c, i) => {
          const where = `changes[${i}]`;
          onlyKeys(where, c, ["benefit_num", "set", "expect"]);
          const set = onlyKeys(`${where}.set`, c.set, KEYS);
          if (!Object.keys(set).length) throw bad(`${where}.set is empty.`);
          const body = {};
          if ("benefit_type" in set) body.BenefitType = oneOf(`${where}.benefit_type`, set.benefit_type, BENEFIT_TYPE, { required: true });
          if ("coverage_level" in set) body.CoverageLevel = oneOf(`${where}.coverage_level`, set.coverage_level, COVERAGE_LEVEL, { required: true });
          if ("cov_cat_num" in set) body.CovCatNum = whole(`${where}.cov_cat_num`, set.cov_cat_num, { min: 0, max: 1e9, required: true });
          if ("percent" in set) body.Percent = whole(`${where}.percent`, set.percent, { min: -1, max: 100, required: true });
          if ("monetary_amt" in set) body.MonetaryAmt = money(`${where}.monetary_amt`, set.monetary_amt);
          if ("time_period" in set) body.TimePeriod = oneOf(`${where}.time_period`, set.time_period, TIME_PERIOD, { required: true });
          if ("quantity_qualifier" in set) body.QuantityQualifier = oneOf(`${where}.quantity_qualifier`, set.quantity_qualifier, QUANTITY_QUALIFIER, { required: true });
          if ("quantity" in set) body.Quantity = whole(`${where}.quantity`, set.quantity, { min: 0, max: 100, required: true });
          if ("proc_code" in set) body.procCode = text(`${where}.proc_code`, set.proc_code, { required: true, max: 15, pattern: /^[A-Za-z0-9.]+$/, describe: "must be a procedure code" });
          if ("code_group_num" in set) body.CodeGroupNum = whole(`${where}.code_group_num`, set.code_group_num, { min: 0, max: 1e9, required: true });
          if (c.benefit_num === undefined) {
            if (!body.BenefitType || !body.CoverageLevel) throw bad(`${where}: a new benefit needs benefit_type and coverage_level.`);
            if (c.expect !== undefined) throw bad(`${where}: expect is only for updates.`);
            return { add: true, body, where };
          }
          const num = recordId(`${where}.benefit_num`, c.benefit_num);
          const b = byNum.get(num);
          if (!b || Number(b.PlanNum) !== planNum || Number(b.PatPlanNum || 0) !== 0) throw new ODError(`${where}: benefit ${num} isn't a plan-level benefit of plan ${planNum}. Nothing was changed.`, { code: "forbidden" });
          onlyKeys(`${where}.expect`, c.expect, KEYS);
          needExpect(c.expect, set, where);
          const now = Object.fromEntries(Object.keys(set).map((k) => [k, k === "proc_code" ? b.procCode || "" : b[API[k]]]));
          checkExpect(Object.fromEntries(Object.keys(set).map((k) => [k, c.expect[k]])), now, `Benefit ${num}`);
          return { add: false, num, body, where };
        });
        const done = [];
        for (const step of plan2) {
          try {
            if (step.add) {
              const made = await od.request("POST", "/benefits", { body: { PlanNum: planNum, ...step.body } });
              if (!made || !Number(made.BenefitNum)) throw notApplied("the benefit list");
              done.push({ added: Number(made.BenefitNum), body: step.body });
            } else {
              await od.request("PUT", `/benefits/${step.num}`, { body: step.body });
              done.push({ updated: step.num, body: step.body });
            }
          } catch (e) {
            throw new ODError(`${step.where} failed: ${e.message} ${done.length ? `Already saved before it: ${done.map((d) => d.added ? `added ${d.added}` : `updated ${d.updated}`).join(", ")}.` : "Nothing was saved."}`, { code: e.code || "failed" });
          }
        }
        const after = await list("/benefits", { PlanNum: planNum });
        const aNum = new Map(after.map((b) => [Number(b.BenefitNum), b]));
        for (const d of done) {
          const b = aNum.get(d.added || d.updated);
          if (!b) throw notApplied(`plan ${planNum}'s benefits`);
          for (const [k, v] of Object.entries(d.body)) {
            const got = b[k];
            if (k === "procCode" ? !same(got, v) : typeof v === "number" ? Number(got) !== v : got !== v) throw notApplied(`benefit ${d.added || d.updated}`);
          }
        }
        return { results: { benefits: after.filter((b) => Number(b.PatPlanNum || 0) === 0), saved: done.map((d) => (d.added ? { added: d.added } : { updated: d.updated })) }, verified: "Read back from Open Dental after saving." };
      },
    },

    // ---------------------------------------------------------------- notes and verification
    {
      name: "od_add_commlog",
      annotations: WRITE,
      description: "CHANGE. Add one commlog to a patient, dated now, type \"Insurance\" by default (else \"Misc\").",
      inputSchema: obj({
        pat_num: int("PatNum"),
        note: str("Up to 2000 characters."),
        comm_type: str('A commlog type name, e.g. "Insurance" (default).'),
        mode: words(["None", "Email", "Mail", "Phone", "In Person", "Text", "Email and Text", "Phone and Text"], "Default None."),
      }, ["pat_num", "note"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["pat_num", "note", "comm_type", "mode"]);
        const patNum = recordId("pat_num", a.pat_num);
        if (typeof a.note !== "string" || !a.note.trim()) throw bad("note is required.");
        if (a.note.length > 2000) throw bad("note is too long (over 2000 characters).");
        const mode = oneOf("mode", a.mode, ["None", "Email", "Mail", "Phone", "In Person", "Text", "Email and Text", "Phone and Text"]) || "None";
        const want = text("comm_type", a.comm_type, { max: 50 });
        await patient(patNum);
        const types = (await list("/definitions", { Category: 27 })).filter((d) => String(d.IsHidden) !== "true" && String(d.IsHidden) !== "1");
        const pick = (n) => types.find((d) => same(d.ItemName, n));
        const t = want ? pick(want) : pick("Insurance") || pick("Misc");
        if (want && !t) throw bad(`there's no commlog type "${want}" (types: ${types.map((d) => d.ItemName).join(", ")}).`);
        const body = { PatNum: patNum, Note: a.note, Mode_: mode, SentOrReceived: "Neither", ...(t ? { CommType: Number(t.DefNum) } : {}) };
        const made = await od.request("POST", "/commlogs", { body });
        const num = Number(made && made.CommlogNum);
        const back = (await list("/commlogs", { PatNum: patNum })).find((c) => Number(c.CommlogNum) === num);
        if (!num || !back || back.Note !== a.note) throw notApplied(`patient ${patNum}'s communication log`);
        return { results: { CommlogNum: num, CommType: t ? t.ItemName : null, CommDateTime: back.CommDateTime || null }, verified: "Read back from Open Dental after saving." };
      },
    },
    {
      name: "od_ins_mark_verified",
      annotations: WRITE,
      description:
        "CHANGE. Set Open Dental's own Insurance Verification date (today by default) for a patient's coverage: kind \"enrollment\" = the patient is enrolled (on their coverage), \"benefits\" = the plan's benefits (on the plan, shared by everyone on it). Shows in Open Dental's Insurance Verification list.",
      inputSchema: obj({ pat_num: int("PatNum"), pat_plan_num: int("PatPlanNum"), kind: words(["enrollment", "benefits"], ""), date: str("yyyy-MM-dd; default today, never in the future.") }, ["pat_num", "pat_plan_num", "kind"]),
      run: async (a) => {
        needWrites();
        onlyKeys("input", a, ["pat_num", "pat_plan_num", "kind", "date"]);
        const patNum = recordId("pat_num", a.pat_num);
        const ppNum = recordId("pat_plan_num", a.pat_plan_num);
        const kind = oneOf("kind", a.kind, ["enrollment", "benefits"], { required: true });
        const day = date("date", a.date) || today();
        if (day > today()) throw bad("date can't be in the future.");
        await patient(patNum);
        const { pp } = await patPlanOf(patNum, ppNum);
        const sub = await get(`/inssubs/${pp.InsSubNum}`);
        const body = kind === "enrollment" ? { VerifyType: "PatientEnrollment", FKey: ppNum, DateLastVerified: day } : { VerifyType: "InsuranceBenefit", FKey: Number(sub.PlanNum), DateLastVerified: day };
        await od.request("PUT", "/insverifies", { body });
        const { rows } = await runReport(od, "insurance_verify_dates", { patplans: [ppNum] });
        const r = rows[0] || {};
        const got = kind === "enrollment" ? r.EnrollmentVerified : r.BenefitsVerified;
        if (got !== day) throw notApplied("Open Dental's Insurance Verification");
        return { results: { PatPlanNum: ppNum, PlanNum: Number(sub.PlanNum), kind, DateLastVerified: got }, verified: "Read back from Open Dental after saving." };
      },
    },
  ];
}

module.exports = { buildInsuranceTools, RELATIONSHIP, BENEFIT_TYPE, TIME_PERIOD, QUANTITY_QUALIFIER, COVERAGE_LEVEL };
