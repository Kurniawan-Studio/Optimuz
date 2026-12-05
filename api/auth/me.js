/** Dalam mode lokal ada satu pengguna tetap dan tidak perlu sesi. */
'use strict';

const { handler, json, LOCAL_USER } = require('../../lib/api');

module.exports = handler({
  GET: (req, res) => json(res, 200, { user: LOCAL_USER }),
});
