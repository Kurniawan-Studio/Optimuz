/** Tidak ada sesi yang bisa diperbarui tanpa autentikasi Supabase. */
'use strict';

const { handler, json } = require('../../lib/api');

module.exports = handler({
  POST: (req, res) => json(res, 401, {
    error: {
      code: 'unauthorized',
      message: 'Autentikasi Supabase belum dikonfigurasi.',
    },
  }),
});
