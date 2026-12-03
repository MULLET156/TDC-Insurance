"use strict";
/**
 * Medication tools: the office's medication list (Lists > Medications) and a patient's
 * medication entries (the Medical window's Medications tab).
 *
 * Reading is always available. Every change requires "Allow chart changes" and is
 * marked so Claude asks first.
 *
 * What Open Dental allows (tested live, Open Dental 26.1):
 *  - A medication's name and its generic link can never be changed once saved, in
 *    Open Dental itself or through the API. To fix one, create the correct entry and
 *    merge the old one into it with Open Dental's Tools > Misc Tools > Merge Medications
 *    (the merge keeps every patient's entry, note and dates). The API has no merge.
 *  - So these tools create correct entries, hide retired ones from the pick list, and
 *    add, edit or remove one patient's entry. They never delete a medication.
 *
 * Safety rules built in:
 *  - A new medication is refused when an entry with the same name already exists.
 *  - A brand can only be linked to a medication that is itself a generic.
 *  - A patient's entry is only changed or removed after checking it belongs to that patient.
 *  - Every change is read back from Open Dental; a change that didn't take is reported as NOT made.
 */

const { ODError, listAll, redact, checkDate, recordId } = require("./odclient");

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const WRITE_DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const out = (data, extra = {}) => ({ results: redact(data), ...(Array.isArray(data) ? { count: data.length } : {}), ...extra });

const EMPTY_DATE = /^0001-01-01/;
const dateOnly = (v) => (v && !EMPTY_DATE.test(String(v)) ? String(v).slice(0, 10) : "");
const isTrue = (v) => v === true || String(v).toLowerCase() === "true" || String(v) === "1";

function checkMedName(name, v, { required = true } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw new ODError(`${name} is required.`, { code: "bad_input" });
    return undefined;
  }
  if (typeof v !== "string") throw new ODError(`${name} must be text.`, { code: "bad_input" });
  const s = v.replace(/\s+/g, " ").trim();
  if (!s) throw new ODError(`${name} is required.`, { code: "bad_input" });
  if (s.length > 200) throw new ODError(`${name} is too long (over 200 characters).`, { code: "bad_input" });
  return s;
}

function checkNote(name, v, max = 2000) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ODError(`${name} must be text.`, { code: "bad_input" });
  if (v.length > max) throw new ODError(`${name} is too long (over ${max} characters).`, { code: "bad_input" });
  return v;
}

const sameName = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim().toLowerCase() === String(b ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** One medication as Claude sees it. */
function shapeMed(m, byNum) {
  const num = Number(m.MedicationNum);
  const gen = Number(m.GenericNum || num);
  const generic = gen === num ? null : byNum.get(gen);
  return {
    MedicationNum: num,
    MedName: m.MedName,
    is_generic: gen === num,
    GenericNum: gen,
    generic_name: gen === num ? m.MedName : generic ? generic.MedName : m.genericName || null,
    hidden: isTrue(m.IsHidden),
    RxCui: m.RxCui || 0,
    Notes: m.Notes || "",
  };
}

/**
 * @param {ReturnType<import('./odclient').createClient>} od
 * @param {{allowChartChanges: boolean}} opts
 */
function buildMedicationTools(od, { allowChartChanges = false } = {}) {
  const needChart = () => {
    if (!allowChartChanges) {
      throw new ODError(
        'Chart changes are turned off for this connection. Turn on "Allow chart changes" in the Open Dental extension settings to change medications.',
        { code: "forbidden" }
      );
    }
  };

  async function allMeds() {
    const { rows } = await od.getAll("/medications", {}, { allRows: true });
    return rows;
  }
  async function medIndex() {
    const rows = await allMeds();
    return { rows, byNum: new Map(rows.map((m) => [Number(m.MedicationNum), m])) };
  }
  async function getMed(num) {
    const { byNum } = await medIndex();
    const m = byNum.get(num);
    if (!m) throw new ODError(`Medication ${num} was not found in the medication list. Nothing was changed.`, { code: "not_found" });
    return { med: m, byNum };
  }

  async function patMeds(patNum, includeDiscontinued = true) {
    return listAll(od, "/medicationpats", { PatNum: patNum, includeDiscontinued: includeDiscontinued ? "true" : "false" });
  }
  async function getPatMed(medPatNum, patNum) {
    const mp = await od.request("GET", `/medicationpats/${medPatNum}`);
    if (!mp || typeof mp !== "object" || Array.isArray(mp)) throw new ODError(`Patient medication entry ${medPatNum} was not found.`, { code: "not_found" });
    if (Number(mp.PatNum) !== patNum) {
      throw new ODError(`Patient medication entry ${medPatNum} belongs to a different patient (PatNum ${mp.PatNum}), not ${patNum}. Nothing was changed.`, { code: "forbidden" });
    }
    return mp;
  }
  const shapePatMed = (mp, byNum) => {
    const m = byNum && byNum.get(Number(mp.MedicationNum));
    return {
      MedicationPatNum: Number(mp.MedicationPatNum),
      PatNum: Number(mp.PatNum),
      MedicationNum: Number(mp.MedicationNum || 0),
      medication: m ? m.MedName : mp.medName || mp.MedDescript || null,
      note: mp.PatNote || "",
      date_start: dateOnly(mp.DateStart),
      date_stop: dateOnly(mp.DateStop),
      discontinued: !!dateOnly(mp.DateStop),
      ProvNum: Number(mp.ProvNum || 0),
    };
  };

  return [
    // -------------------------------------------------------------- reads
    {
      name: "od_list_medications",
      annotations: READ,
      description:
        "Search the office's medication list (Lists > Medications): MedicationNum, name, whether it is a generic or a brand, the generic it is linked to, hidden or not, RxCui and notes. Use before creating a medication, to avoid duplicates and find the right generic.",
      inputSchema: obj(
        {
          query: str("Words in the name, e.g. 'atorvastatin' or 'lipitor'. Omit to list everything."),
          include_hidden: bool("Include hidden medications. Default true."),
          max_rows: int("Maximum rows. Default 100."),
        },
        []
      ),
      run: async (a) => {
        const q = checkMedName("query", a.query, { required: false });
        const { rows, byNum } = await medIndex();
        const words = q ? q.toLowerCase().split(" ") : [];
        let list = rows.map((m) => shapeMed(m, byNum));
        if (words.length) list = list.filter((m) => words.every((w) => `${m.MedName} ${m.generic_name || ""}`.toLowerCase().includes(w)));
        if (a.include_hidden === false) list = list.filter((m) => !m.hidden);
        list.sort((x, y) => String(x.MedName).localeCompare(String(y.MedName)));
        const limit = Math.min(a.max_rows || 100, 500);
        return out(list.slice(0, limit), list.length > limit ? { truncated: `${list.length} matches; showing ${limit}. Narrow the search to see the rest.` } : {});
      },
    },
    {
      name: "od_get_patient_medications",
      annotations: READ,
      description:
        "List one patient's medication entries (the Medical window's Medications tab): MedicationPatNum, medication, note, start and stop dates, discontinued or not.",
      inputSchema: obj({ pat_num: int("PatNum"), include_discontinued: bool("Include discontinued entries. Default true.") }, ["pat_num"]),
      run: async (a) => {
        const patNum = recordId("pat_num", a.pat_num);
        const { byNum } = await medIndex();
        return out((await patMeds(patNum, a.include_discontinued !== false)).filter((mp) => Number(mp.PatNum ?? patNum) === patNum).map((mp) => shapePatMed(mp, byNum)));
      },
    },

    // -------------------------------------------------------------- medication list
    {
      name: "od_create_medication",
      annotations: WRITE,
      description:
        "CHART CHANGE. Add a medication to the office's medication list. Without generic_num it is a generic (name it 'Generic (Brand)', e.g. 'Atorvastatin (Lipitor)'); with generic_num it is a brand linked to that generic (name it 'Brand (Generic)'). The name and generic link can never be changed afterwards, in Open Dental or here, so check spelling and the generic with od_list_medications and show the user the exact name first. Refused when the same name already exists. Needs Open Dental 26.1.14+ to link a brand.",
      inputSchema: obj(
        {
          med_name: str("Exact medication name, e.g. 'Lovastatin (Mevacor)'."),
          generic_num: int("For a brand: MedicationNum of its generic. Omit for a generic."),
          notes: str("Optional notes (generics only), e.g. what it treats."),
        },
        ["med_name"]
      ),
      run: async (a) => {
        needChart();
        const name = checkMedName("med_name", a.med_name);
        const notes = checkNote("notes", a.notes);
        const genericNum = recordId("generic_num", a.generic_num, { required: false });
        if (genericNum && notes) throw new ODError("Open Dental keeps notes on generics only; leave notes out for a brand. Nothing was changed.", { code: "bad_input" });
        const { rows, byNum } = await medIndex();
        const dup = rows.find((m) => sameName(m.MedName, name));
        if (dup) {
          throw new ODError(`"${dup.MedName}" already exists as medication ${dup.MedicationNum}${isTrue(dup.IsHidden) ? " (hidden)" : ""}. Use it instead, or pick a different name. Nothing was changed.`, { code: "bad_input" });
        }
        if (genericNum) {
          const g = byNum.get(genericNum);
          if (!g) throw new ODError(`Generic ${genericNum} was not found in the medication list. Nothing was changed.`, { code: "not_found" });
          if (Number(g.GenericNum || genericNum) !== genericNum) {
            throw new ODError(`Medication ${genericNum} ("${g.MedName}") is itself a brand, not a generic. Link the brand to generic ${g.GenericNum} instead. Nothing was changed.`, { code: "bad_input" });
          }
        }
        const body = { MedName: name };
        if (genericNum) body.GenericNum = genericNum;
        if (notes) body.Notes = notes;
        const created = await od.request("POST", "/medications", { body });
        // Read back: the new entry must exist with this name and the requested generic link.
        const after = await medIndex();
        const made = after.rows.find((m) => (created && Number(created.MedicationNum) ? Number(m.MedicationNum) === Number(created.MedicationNum) : sameName(m.MedName, name)));
        if (!made || !sameName(made.MedName, name)) {
          throw new ODError("After saving, the new medication isn't in Open Dental's medication list. Treat this change as NOT made, and check Lists > Medications.", { code: "not_applied" });
        }
        const linkedTo = Number(made.GenericNum || made.MedicationNum);
        const wantLink = genericNum || Number(made.MedicationNum);
        if (linkedTo !== wantLink) {
          throw new ODError(
            `Open Dental saved "${name}" as medication ${made.MedicationNum} but linked it to ${linkedTo === Number(made.MedicationNum) ? "itself (a generic)" : `medication ${linkedTo}`}, not ${genericNum}. This Open Dental version may be older than 26.1.14. The link can't be changed: tell the user, and hide or merge this entry in Open Dental.`,
            { code: "not_applied" }
          );
        }
        return out(shapeMed(made, after.byNum), { verified: "Read back from Open Dental after saving." });
      },
    },
    {
      name: "od_set_medication_hidden",
      annotations: WRITE,
      description:
        "CHART CHANGE. Hide a medication from the pick list (or show it again). Patients already on it keep it; it just can't be picked for new entries. Use for retired duplicates that can't be merged yet. Show the user the medication (name and MedicationNum) first. Needs Open Dental 26.1.14+.",
      inputSchema: obj({ medication_num: int("MedicationNum"), hidden: bool("true to hide, false to show again.") }, ["medication_num", "hidden"]),
      run: async (a) => {
        needChart();
        const num = recordId("medication_num", a.medication_num);
        if (typeof a.hidden !== "boolean") throw new ODError("hidden must be true or false.", { code: "bad_input" });
        const { med } = await getMed(num);
        if (isTrue(med.IsHidden) === a.hidden) return out({ MedicationNum: num, MedName: med.MedName, hidden: a.hidden }, { note: `Already ${a.hidden ? "hidden" : "shown"}; nothing changed.` });
        await od.request("PUT", `/medications/${num}`, { body: { IsHidden: a.hidden ? "true" : "false" } });
        const { med: after, byNum } = await getMed(num);
        if (isTrue(after.IsHidden) !== a.hidden) {
          throw new ODError(`Open Dental accepted the request but medication ${num} is still ${a.hidden ? "shown" : "hidden"}. Treat this change as NOT made (Open Dental 26.1.14+ is needed).`, { code: "not_applied" });
        }
        return out(shapeMed(after, byNum), { verified: "Read back from Open Dental after saving." });
      },
    },

    {
      name: "od_set_medication_notes",
      annotations: WRITE,
      description:
        "CHART CHANGE. Replace the notes on a generic medication in the office's medication list (brands show their generic's notes, so set it on the generic). The office style is one short line: drug class and what it treats, e.g. 'Statin for treatment of high cholesterol'. Show the user the old and new note first. Needs Open Dental 26.1.14+.",
      inputSchema: obj({ medication_num: int("MedicationNum of a generic."), notes: str("New notes; replaces the old ones. Empty text clears them.") }, ["medication_num", "notes"]),
      run: async (a) => {
        needChart();
        const num = recordId("medication_num", a.medication_num);
        if (typeof a.notes !== "string") throw new ODError("notes must be text.", { code: "bad_input" });
        const notes = checkNote("notes", a.notes.trim(), 1000);
        const { med } = await getMed(num);
        const gen = Number(med.GenericNum || num);
        if (gen !== num) {
          throw new ODError(`"${med.MedName}" (${num}) is a brand; Open Dental keeps notes on its generic, medication ${gen}. Set the note there. Nothing was changed.`, { code: "bad_input" });
        }
        const before = String(med.Notes ?? "");
        if (before.trim() === notes) return out({ MedicationNum: num, MedName: med.MedName, Notes: before }, { note: "Notes already match; nothing changed." });
        await od.request("PUT", `/medications/${num}`, { body: { Notes: notes } });
        const { med: after, byNum } = await getMed(num);
        if (String(after.Notes ?? "").replace(/\r\n/g, "\n").trim() !== notes.replace(/\r\n/g, "\n")) {
          throw new ODError(`Open Dental accepted the request but the notes on medication ${num} did not change. Treat this change as NOT made (Open Dental 26.1.14+ is needed).`, { code: "not_applied" });
        }
        return out({ before, after: shapeMed(after, byNum) }, { verified: "Read back from Open Dental after saving." });
      },
    },

    // -------------------------------------------------------------- one patient's entries
    {
      name: "od_add_patient_medication",
      annotations: WRITE,
      description:
        "CHART CHANGE. Add a medication to one patient's medication list. Pick the medication with od_list_medications (prefer the generic or the brand the patient named; never a hidden one). Show the user the patient, the medication and the note first.",
      inputSchema: obj(
        {
          pat_num: int("PatNum"),
          medication_num: int("MedicationNum from od_list_medications."),
          note: str("Note for this patient, e.g. '81 mg daily'."),
          date_start: str("Start date yyyy-MM-dd. Optional."),
          date_stop: str("Stop date yyyy-MM-dd (marks it discontinued). Optional."),
          prov_num: int("Prescribing provider ProvNum. Optional."),
        },
        ["pat_num", "medication_num"]
      ),
      run: async (a) => {
        needChart();
        const patNum = recordId("pat_num", a.pat_num);
        const medNum = recordId("medication_num", a.medication_num);
        const note = checkNote("note", a.note);
        checkDate("date_start", a.date_start);
        checkDate("date_stop", a.date_stop);
        const { med } = await getMed(medNum);
        if (isTrue(med.IsHidden)) throw new ODError(`"${med.MedName}" (${medNum}) is hidden from the pick list. Choose the current entry for this drug instead. Nothing was changed.`, { code: "bad_input" });
        const body = { PatNum: patNum, MedicationNum: medNum };
        if (note) body.PatNote = note;
        if (a.date_start) body.DateStart = a.date_start;
        if (a.date_stop) body.DateStop = a.date_stop;
        if (a.prov_num != null) body.ProvNum = recordId("prov_num", a.prov_num);
        const created = await od.request("POST", "/medicationpats", { body });
        const num = Number(created && created.MedicationPatNum);
        const after = num ? await getPatMed(num, patNum) : null;
        if (!after || Number(after.MedicationNum) !== medNum) {
          throw new ODError("After saving, Open Dental doesn't show the new medication on this patient. Treat this change as NOT made, and check the Medical window.", { code: "not_applied" });
        }
        const { byNum } = await medIndex();
        return out(shapePatMed(after, byNum), { verified: "Read back from Open Dental after saving." });
      },
    },
    {
      name: "od_update_patient_medication",
      annotations: WRITE,
      description:
        "CHART CHANGE. Change the note, start date, stop date (discontinue) or provider on one of a patient's medication entries. The medication itself can't be changed: add the right one and remove the old entry instead. Show the user the entry and the change first.",
      inputSchema: obj(
        {
          pat_num: int("PatNum"),
          medication_pat_num: int("MedicationPatNum from od_get_patient_medications."),
          note: str("New note (replaces the old note)."),
          date_start: str("Start date yyyy-MM-dd."),
          date_stop: str("Stop date yyyy-MM-dd; marks the entry discontinued."),
          prov_num: int("Provider ProvNum."),
        },
        ["pat_num", "medication_pat_num"]
      ),
      run: async (a) => {
        needChart();
        const patNum = recordId("pat_num", a.pat_num);
        const num = recordId("medication_pat_num", a.medication_pat_num);
        const note = checkNote("note", a.note);
        checkDate("date_start", a.date_start);
        checkDate("date_stop", a.date_stop);
        const body = {};
        if (note !== undefined) body.PatNote = note;
        if (a.date_start) body.DateStart = a.date_start;
        if (a.date_stop) body.DateStop = a.date_stop;
        if (a.prov_num != null) body.ProvNum = recordId("prov_num", a.prov_num);
        if (!Object.keys(body).length) throw new ODError("Nothing to change: give a note, date_start, date_stop or prov_num.", { code: "bad_input" });
        const before = await getPatMed(num, patNum);
        await od.request("PUT", `/medicationpats/${num}`, { body });
        const after = await getPatMed(num, patNum);
        const bad = [];
        if (body.PatNote !== undefined && String(after.PatNote ?? "").replace(/\r\n/g, "\n") !== body.PatNote.replace(/\r\n/g, "\n")) bad.push("note");
        if (body.DateStart && dateOnly(after.DateStart) !== body.DateStart) bad.push("start date");
        if (body.DateStop && dateOnly(after.DateStop) !== body.DateStop) bad.push("stop date");
        if (body.ProvNum !== undefined && Number(after.ProvNum) !== body.ProvNum) bad.push("provider");
        if (bad.length) throw new ODError(`Open Dental accepted the request but did not apply the ${bad.join(", ")}. Treat this change as NOT made.`, { code: "not_applied" });
        const { byNum } = await medIndex();
        return out({ before: shapePatMed(before, byNum), after: shapePatMed(after, byNum) }, { verified: "Read back from Open Dental after saving." });
      },
    },
    {
      name: "od_remove_patient_medication",
      annotations: WRITE_DESTRUCTIVE,
      description:
        "CHART CHANGE. Remove one medication entry from a patient's list (e.g. entered in error). This deletes the entry and its note; to record that the patient stopped taking it, set a stop date with od_update_patient_medication instead. Show the user the patient, medication and note, and get a clear yes first.",
      inputSchema: obj({ pat_num: int("PatNum"), medication_pat_num: int("MedicationPatNum from od_get_patient_medications.") }, ["pat_num", "medication_pat_num"]),
      run: async (a) => {
        needChart();
        const patNum = recordId("pat_num", a.pat_num);
        const num = recordId("medication_pat_num", a.medication_pat_num);
        const before = await getPatMed(num, patNum);
        await od.request("DELETE", `/medicationpats/${num}`);
        const still = (await patMeds(patNum, true)).some((mp) => Number(mp.MedicationPatNum) === num);
        if (still) throw new ODError(`Open Dental still lists entry ${num} on this patient. Treat this change as NOT made.`, { code: "not_applied" });
        const { byNum } = await medIndex();
        return out({ removed: shapePatMed(before, byNum) }, { verified: "Read back from Open Dental after removing." });
      },
    },
  ];
}

module.exports = { buildMedicationTools };
