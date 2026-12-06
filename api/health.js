/** Kesehatan layanan — dipakai untuk memeriksa deployment dari luar. */
'use strict';

const { handler, json, supabaseConfig } = require('../lib/api');

module.exports = handler({
  GET: (req, res) => {
    const info = require('../lib/engine/engine.js').engine_info();
    json(res, 200, {
      ok: true,
      storage: supabaseConfig() ? 'supabase' : 'unconfigured',
      auth: supabaseConfig() ? 'username' : 'local',
      engine: 'rust',
      mode: 'deterministic',
      version: info.version,
    });
  },
});
