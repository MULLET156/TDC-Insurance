# TDC Insurance (Docker / TrueNAS). Published as ghcr.io/mullet156/tdc-insurance.
#
# Runs runner.js, which starts Insurance with the settings in /config and keeps it
# up to date: nightly, or when asked in Dashboard → Settings (update.json), installs a
# newer regular release from GitHub (checked, with automatic rollback). CONTRACT §10.
#
# Mounts (the one-file install tdc-office.yaml does this):
#   ${TDC_DATA}/insurance                  -> /config         data/ (drafts, history, settings; never photos or documents), code/
#   ${TDC_DATA}/module-settings/insurance  -> /config/shared  module.env from the Dashboard and gateway
#                                                         (read-write: the runner writes only update.json
#                                                         and version.json, never module.env)
#
# Keys never go in the image or the YAML: MODULE_SECRET, GATEWAY_KEY and
# ANTHROPIC_API_KEY arrive in /config/shared/module.env.
FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/MULLET156/TDC-Insurance" \
      org.opencontainers.image.description="TDC Office Insurance module (built-ins only, self-updating)"
WORKDIR /app
COPY package.json server.js runner.js ./
COPY lib ./lib
COPY public ./public
COPY vendor ./vendor
COPY scripts ./scripts
# AUTO_UPDATE and UPDATE_PIN are left unset on purpose: set in the YAML they win,
# otherwise the Dashboard's update.json decides (CONTRACT §10).
# WRITE_PATNUMS is left unset: Confirm writes to any patient (Ryan, 2026-12-02); set a list in the YAML to limit it.
# TDC_DEMO_ONLY is left unset: in the office the module works with demo or real Open Dental (CONTRACT §1).
ENV NODE_ENV=production TDC_CONFIG_DIR=/config HOST=127.0.0.1 PORT=3108 \
    UPDATE_HOUR=3
# TrueNAS's "apps" user; it must own the /config folder.
USER 568:568
EXPOSE 3108
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD node scripts/healthcheck.js
CMD ["node", "runner.js", "/config"]
