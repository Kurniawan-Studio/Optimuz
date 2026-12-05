/**
 * Daftar dan pembuatan barang.
 *
 * Inventaris bersama tanpa login: setiap pengunjung melihat dan mengubah
 * koleksi yang sama, dan tidak ada baris milik pengguna yang perlu disaring —
 * itulah mengapa skema terbuka tidak punya kolom `user_id`.
 */
'use strict';

const crypto = require('crypto');

const {
  ApiError, analyze, handler, hydrate, json, normalizeText, nowIso,
  readBody, rest, safeSearchTerm, todayIso,
} = require('../lib/api');

async function listItems(req) {
  const query = typeof req.query === 'object' && req.query ? req.query : {};
  const params = { select: '*', order: 'created_at.desc' };
  const term = safeSearchTerm(query.q);
  if (term) params.or = `(name.ilike.*${term}*,description.ilike.*${term}*)`;
  const rows = await rest('GET', 'inventory_items', { query: params });
  return rows.map(hydrate);
}

module.exports = handler({
  GET: async (req, res) => json(res, 200, { items: await listItems(req) }),

  POST: async (req, res) => {
    const body = await readBody(req);
    const { name, description } = normalizeText(body);
    const metadata = analyze(name, description, todayIso());
    const now = nowIso();
    const draft = {
      id: crypto.randomUUID(),
      name,
      description,
      expiration_date: metadata.expiration_date || null,
      extracted_metadata: metadata,
      created_at: now,
      updated_at: now,
    };
    const rows = await rest('POST', 'inventory_items', {
      query: { select: '*' },
      body: draft,
    });
    const saved = rows[0];
    if (!saved) throw ApiError.internal('Supabase tidak mengembalikan barang yang tersimpan.');
    json(res, 201, {
      item: hydrate(saved),
      analysis: { engine: 'rust', deterministic: true },
    });
  },
});
