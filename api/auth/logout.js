/**
 * Logout: mencabut sesi yang sedang dipakai dari `app_sessions`.
 *
 * Token bersifat acak dan tidak bisa ditebak; mencabutnya berarti token lama
 * langsung mati di sisi server, bukan hanya dibersihkan dari peramban.
 */
'use strict';

const { deleteSession, handler, json } = require('../../lib/api');

module.exports = handler({
  POST: async (req, res) => {
    const header = req && req.headers ? req.headers.authorization : '';
    const token = typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice(7).trim()
      : '';
    await deleteSession(token);
    json(res, 200, { ok: true });
  },
});
