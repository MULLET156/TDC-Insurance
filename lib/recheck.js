'use strict';
// CONTRACT §8 "Re-check after a database switch": the Dashboard writes an empty file
// /module-settings/insurance/recheck (here /config/shared/recheck) when the gateway's Open Dental
// changes. Within 30 s we forget every cached Open Dental answer, re-check demo or real, and then
// delete the file, which tells the Dashboard we've switched. No restart.
const fs = require('node:fs');

function watchRecheck({ file, onRecheck, intervalMs = 10000, log = () => {} }) {
  let timer = null;
  let busy = false;
  async function tick() {
    if (busy || !file) return false;
    try { fs.statSync(file); } catch { return false; }
    busy = true;
    try {
      await onRecheck();
      try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') log(JSON.stringify({ event: 'recheck', error: e.code || 'unlink' })); }
      log(JSON.stringify({ time: new Date().toISOString(), event: 'recheck' }));
      return true;
    } catch (e) {
      // Leave the file so the next tick tries again; the Dashboard keeps showing "switching".
      log(JSON.stringify({ event: 'recheck', error: e.code || e.name }));
      return false;
    } finally { busy = false; }
  }
  return {
    tick,
    start() { timer = setInterval(tick, intervalMs); timer.unref(); tick(); },
    stop() { clearInterval(timer); },
  };
}

module.exports = { watchRecheck };
