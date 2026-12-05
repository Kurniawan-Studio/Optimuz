/** Pendaftaran sengaja tidak tersedia: inventaris terbuka untuk semua orang. */
'use strict';

const { handler, json } = require('../../lib/api');

module.exports = handler({
  POST: (req, res) => json(res, 400, {
    error: {
      code: 'bad_request',
      message: 'Mode lokal tidak memakai pendaftaran.',
    },
  }),
});
