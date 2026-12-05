/**
 * Pratinjau analisis untuk peramban.
 *
 * Peramban sudah menjalankan mesin yang sama lewat WebAssembly saat pengguna
 * mengetik; endpoint ini menyediakan putaran kedua yang identik untuk klien
 * yang tidak memuat mesin (atau untuk memastikan keduanya tidak berbeda).
 */
'use strict';

const {
  ApiError, handler, json, preview, readBody,
} = require('../lib/api');

module.exports = handler({
  POST: async (req, res) => {
    const body = await readBody(req);
    if (typeof body.name !== 'string') {
      throw ApiError.badRequest('Nama barang wajib diisi.');
    }
    const today = typeof body.today === 'string' && body.today ? body.today : null;
    const result = preview(
      body.name,
      typeof body.description === 'string' ? body.description : '',
      today,
    );
    json(res, 200, {
      analysis: result.analysis,
      metadata: result.metadata,
    });
  },
});
