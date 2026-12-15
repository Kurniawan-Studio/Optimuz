/**
 * Riwayat inventaris bersama: siapa menambah, mengubah, atau menghapus barang.
 * Bisa dilihat semua akun — riwayat bersifat terbuka untuk seluruh pengguna.
 */
'use strict';

const { handler, json, listEvents, requireUser } = require('../../lib/api');

module.exports = handler({
  GET: async (req, res) => {
    await requireUser(req);
    json(res, 200, { events: await listEvents() });
  },
});
