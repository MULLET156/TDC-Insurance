'use strict';
// The module's own records (CONTRACT §8), in DATA_DIR (default ./data, never committed):
// - drafts.json:   checked forms waiting for Confirm (what was read from a card,
//                  booklet or EOB). Never the photo or the document. Deleted at
//                  Confirm or Discard, and after DRAFT_HOURS.
// - history.json:  who confirmed what and when: kind, PatNum, PlanNum, which fields
//                  changed (names only), read-back result. No documents, no photos,
//                  no member IDs, no patient names.
// - settings.json: the Claude model.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_SETTINGS = { model: '' };
const MAX_HISTORY = 5000;

function createStore({ dir, draftHours = 24, now = () => Date.now() }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = {
    drafts: path.join(dir, 'drafts.json'),
    history: path.join(dir, 'history.json'),
    settings: path.join(dir, 'settings.json'),
  };
  const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
  function write(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  let drafts = read(files.drafts, {});
  let history = read(files.history, []);
  let settings = { ...DEFAULT_SETTINGS, ...read(files.settings, {}) };

  function prune() {
    const cutoff = now() - draftHours * 3600 * 1000;
    let changed = false;
    for (const [id, d] of Object.entries(drafts)) {
      if (Date.parse(d.updatedAt || d.createdAt) < cutoff) { delete drafts[id]; changed = true; }
    }
    if (changed) write(files.drafts, drafts);
  }
  prune();

  const clone = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);

  return {
    newId: () => crypto.randomBytes(9).toString('base64url'),
    listDrafts() { prune(); return Object.values(drafts).map(clone).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))); },
    getDraft(id) { prune(); return typeof id === 'string' && Object.hasOwn(drafts, id) ? clone(drafts[id]) : null; },
    saveDraft(d) {
      const c = clone(d);
      c.updatedAt = new Date(now()).toISOString();
      drafts[c.id] = c; write(files.drafts, drafts);
      return clone(c);
    },
    deleteDraft(id) { if (Object.hasOwn(drafts, id)) { delete drafts[id]; write(files.drafts, drafts); } },
    addHistory(entry) {
      history.unshift(clone(entry));
      if (history.length > MAX_HISTORY) history = history.slice(0, MAX_HISTORY);
      write(files.history, history);
    },
    listHistory({ user, limit = 200 } = {}) { return history.filter((h) => !user || h.by?.user === user).slice(0, limit).map(clone); },
    /** Newest "written" entry per PatNum of the given kinds: { patNum: iso } */
    lastWritten(kinds) {
      const out = {};
      for (const h of history) if (h.result === 'written' && kinds.includes(h.kind) && !out[h.patNum]) out[h.patNum] = h.at;
      return out;
    },
    getSettings: () => ({ ...settings }),
    saveSettings(s) { settings = { ...settings, ...s }; write(files.settings, settings); return { ...settings }; },
    prune,
  };
}

module.exports = { createStore };
