/**
 * Pendaftaran: nama pengguna unik + kata sandi 5 angka, langsung jadi sesi
 * (tanpa konfirmasi email). Kontrak identik dengan `auth_signup` di main.rs.
 */
'use strict';

const crypto = require('crypto');

const {
  ApiError, cleanPassword, cleanUsername, createSession, handler, hashPassword, json,
  nowIso, readBody, rest, sessionPayload,
} = require('../../lib/api');

module.exports = handler({
  POST: async (req, res) => {
    const body = await readBody(req);
    const username = cleanUsername(body.username);
    const password = cleanPassword(body.password);

    const rows = await rest('POST', 'app_users', {
      body: {
        id: crypto.randomUUID(),
        username,
        password_hash: hashPassword(password, crypto.randomBytes(8).toString('hex')),
        created_at: nowIso(),
      },
    });
    const user = rows[0];
    if (!user || !user.id) throw ApiError.internal('Pengguna gagal dibuat.');

    const token = await createSession(user);
    json(res, 200, sessionPayload(user, token));
  },
});
