/**
 * Perubahan dan penghapusan satu barang, diidentifikasi lewat `/api/items/:id`.
 */
'use strict';

const {
  ApiError, analyze, handler, hydrate, json, logEvent, normalizeText, nowIso,
  ownsItem, readBody, requireUser, rest, todayIso,
} = require('../../lib/api');

function itemId(req) {
  const value = req.query && typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (!value) throw ApiError.notFound('Barang tidak ditemukan.');
  return value;
}

async function findItem(id) {
  const rows = await rest('GET', 'inventory_items', {
    query: { select: '*', id: `eq.${id}`, limit: '1' },
  });
  return rows[0] || null;
}

module.exports = handler({
  PATCH: async (req, res) => {
    const user = await requireUser(req);
    const id = itemId(req);
    const existing = await findItem(id);
    if (!existing) throw ApiError.notFound('Barang tidak ditemukan.');

    const body = await readBody(req);
    const { name, description, estimated_value } = normalizeText(body);
    // Nilai barang hanya berubah bila dikirim; kalau tidak, tetap yang lama.
    const hasValue = Object.prototype.hasOwnProperty.call(body, 'estimated_value');
    const metadata = analyze(name, description, todayIso());
    const rows = await rest('PATCH', 'inventory_items', {
      query: { select: '*', id: `eq.${id}` },
      body: {
        name,
        description,
        expiration_date: metadata.expiration_date || null,
        extracted_metadata: metadata,
        estimated_value: hasValue ? estimated_value : (existing.estimated_value ?? null),
        updated_at: nowIso(),
      },
    });
    const saved = rows[0];
    if (!saved) throw ApiError.notFound('Barang tidak ditemukan.');
    await logEvent('updated', saved, user);
    json(res, 200, { item: hydrate(saved) });
  },

  DELETE: async (req, res) => {
    const user = await requireUser(req);
    const id = itemId(req);
    const existing = await findItem(id);
    if (!existing) throw ApiError.notFound('Barang tidak ditemukan.');
    // Hanya pembuat barang atau admin yang boleh menghapus.
    if (!ownsItem(user, existing) && !user.admin) {
      throw ApiError.forbidden('Hanya pembuat barang ini atau admin yang bisa menghapus.');
    }
    const rows = await rest('DELETE', 'inventory_items', {
      query: { select: '*', id: `eq.${id}` },
    });
    if (!rows.length) throw ApiError.notFound('Barang tidak ditemukan.');
    await logEvent('deleted', existing, user);
    json(res, 200, { ok: true });
  },
});
