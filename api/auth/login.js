/**
 * Login: nama pengguna + kata sandi tepat 5 angka.
 *
 * Kontrak identik dengan `auth_login` di server/src/main.rs: memvalidasi
 * input, memeriksa hash di `app_users`, lalu membuat sesi di `app_sessions`.
 */
'use strict';

const {
  ApiError, cleanPassword, cleanUsername, createSession, handler, json, readBody,
  rest, sessionPayload, verifyPassword, verifyPasswordDummy,
} = require('../../lib/api');

module.exports = handler({
  POST: async (req, res) => {
    const body = await readBody(req);
    const username = cleanUsername(body.username);
    const password = cleanPassword(body.password);

    const rows = await rest('GET', 'app_users', {
      query: {
        select: 'id,username,password_hash',
        username: `eq.${username}`,
        limit: '1',
      },
    });
    const user = rows[0];
    if (!user) {
      // Waktu disamakan: pengguna tak ada tetap menghitung satu hash.
      verifyPasswordDummy(password);
      throw ApiError.unauthorized('Nama pengguna atau kata sandi salah.');
    }
    if (!verifyPassword(password, user.password_hash)) {
      throw ApiError.unauthorized('Nama pengguna atau kata sandi salah.');
    }

    const token = await createSession(user);
    json(res, 200, sessionPayload(user, token));
  },
});
