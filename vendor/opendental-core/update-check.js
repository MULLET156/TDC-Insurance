"use strict";
/**
 * Tells the user when a newer connector is out (Ryan, 2026-11-29). Claude Desktop
 * doesn't update extensions installed from a file, so the connector checks GitHub's
 * latest REGULAR release (never test builds) once at start and then once a day, and
 * says so once per session. It sends nothing about the office: one GET to the GitHub
 * API with a User-Agent. Any failure is silent; the connector works the same.
 */

const DAY = 24 * 60 * 60 * 1000;

/** 1 if a > b, -1 if a < b, 0 if equal (x.y.z; anything else counts as older). */
function compareVersions(a, b) {
  const p = (v) => (/^\d+\.\d+\.\d+$/.test(String(v)) ? String(v).split(".").map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

function createUpdateChecker({
  version,
  repo = "MULLET156/opendental-claude",
  api = "https://api.github.com",
  fetchImpl = globalThis.fetch,
  enabled = true,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  let latest = null; // { version, url }
  let checkedAt = 0;
  let pending = null;
  let announced = false;

  async function check({ force = false } = {}) {
    if (!enabled || typeof fetchImpl !== "function") return status();
    if (!force && checkedAt && now() - checkedAt < DAY) return status();
    if (pending) return pending;
    pending = (async () => {
      try {
        const res = await fetchImpl(`${api.replace(/\/+$/, "")}/repos/${repo}/releases/latest`, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": `opendental-connector/${version}` },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const r = await res.json();
          const v = String(r.tag_name || "").replace(/^v/, "");
          if (!r.prerelease && !r.draft && /^\d+\.\d+\.\d+$/.test(v)) {
            latest = { version: v, url: String(r.html_url || `https://github.com/${repo}/releases/latest`) };
          }
        }
      } catch (e) {
        log(`update check failed: ${e.message}`);
      } finally {
        checkedAt = now();
        pending = null;
      }
      return status();
    })();
    return pending;
  }

  function status() {
    const newer = !!latest && compareVersions(latest.version, version) > 0;
    return {
      installed: version,
      latest: latest ? latest.version : null,
      update_available: newer,
      ...(newer ? { download: latest.url } : {}),
      ...(!enabled ? { checking: "off" } : {}),
    };
  }

  /** The once-per-session note, or null. */
  function notice() {
    const s = status();
    if (!s.update_available || announced) return null;
    announced = true;
    return {
      message: `A newer Open Dental connector is available: ${s.latest} (this is ${s.installed}). Tell the user once: download opendental-${s.latest}.mcpb from ${s.download} and install it in Claude desktop with Settings > Extensions > Advanced settings > Install Extension…; settings are normally kept. From 0.24.0 on, the connector can keep itself up to date (setting \"Keep this connector up to date\").`,
      installed: s.installed,
      latest: s.latest,
      download: s.download,
    };
  }

  /** Check now and then once a day (the timer doesn't keep the process alive). */
  function start() {
    if (!enabled) return null;
    check();
    const t = setInterval(() => check(), DAY);
    if (t.unref) t.unref();
    return t;
  }

  return { check, status, notice, start };
}

/**
 * Wrap tools so the first successful answer after a newer release is found carries the
 * note, and od_connection_check always shows the versions.
 */
function withUpdateNotice(tools, checker) {
  return tools.map((t) => ({
    ...t,
    run: async (args) => {
      const result = await t.run(args);
      if (!result || typeof result !== "object" || Array.isArray(result)) return result;
      if (t.name === "od_connection_check") {
        await checker.check();
        const s = checker.status();
        if (s.update_available) checker.notice(); // shown here; don't repeat it later
        return { ...result, connector: s };
      }
      const n = checker.notice();
      return n ? { ...result, connector_update: n } : result;
    },
  }));
}

module.exports = { createUpdateChecker, withUpdateNotice, compareVersions };
