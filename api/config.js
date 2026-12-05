/**
 * Konfigurasi publik untuk boot aplikasi.
 *
 * Selalu 200 selama fungsi ini hidup: keadaan Supabase yang belum terisi
 * dilaporkan lewat `storage`, supaya layar muat tidak bermasalah — pesan yang
 * bisa ditindaklanjuti muncul di daftar barang saat dimuat.
 */
'use strict';

const { handler, json, publicConfig } = require('../lib/api');

module.exports = handler({
  GET: (req, res) => json(res, 200, publicConfig()),
});
