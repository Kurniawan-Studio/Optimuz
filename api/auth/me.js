/** Pengguna di balik token sesi berjalan; mode lokal memakai satu pengguna tetap. */
'use strict';

const { handler, json, requireUser } = require('../../lib/api');

module.exports = handler({
  GET: async (req, res) => {
    const user = await requireUser(req);
    json(res, 200, { user: { id: user.id, username: user.username, admin: !!user.admin } });
  },
});
