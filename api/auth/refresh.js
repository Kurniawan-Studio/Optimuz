/**
 * Perpanjang sesi: token refresh yang masih berlaku dikembalikan apa adanya
 * (rotasi sengaja tidak dipakai agar sederhana). Lihat `auth_refresh` di
 * server/src/main.rs untuk padanan Rust-nya.
 */
'use strict';

const {
  ApiError, handler, json, readBody, sessionPayload, sessionUser,
} = require('../../lib/api');

module.exports = handler({
  POST: async (req, res) => {
    const body = await readBody(req);
    const token = String(body.refresh_token || '').trim();
    if (!token) throw ApiError.unauthorized('Sesi tidak ditemukan. Silakan masuk kembali.');
    const user = await sessionUser(token);
    if (!user) throw ApiError.unauthorized('Sesi kedaluwarsa. Silakan masuk kembali.');
    json(res, 200, sessionPayload(user, token));
  },
});
