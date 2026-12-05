/**
 * Mode lokal tidak memakai login — sengaja.
 *
 * Endpoint ini tetap ada supaya kontraknya sama dengan server Rust: klien yang
 * mencoba masuk mendapat penolakan yang jelas, bukan 404 yang membingungkan.
 */
'use strict';

const { handler, json } = require('../../lib/api');

module.exports = handler({
  POST: (req, res) => json(res, 400, {
    error: {
      code: 'bad_request',
      message: 'Mode lokal tidak memakai login. Aplikasi langsung terbuka.',
    },
  }),
});
