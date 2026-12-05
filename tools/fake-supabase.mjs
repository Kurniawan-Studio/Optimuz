/**
 * Subset PostgREST untuk pengujian lokal.
 *
 * Deployment Vercel berbicara dengan Supabase sungguhan lewat `/rest/v1/`.
 * Supabase tidak bisa dijalankan di mesin ini (tidak ada Docker), jadi berkas
 * ini meniru tepat bagian API yang dipakai `lib/api.js` — filter, pengurutan,
 * dan bentuk respons berupa larik baris — supaya jalur produksi bisa diuji
 * ujung-ke-ujung sebelum project Supabase diisi.
 *
 * Ini BUKAN bagian dari deployment: `tools/` masuk `.vercelignore`.
 */
const COLUMNS = new Set([
  'id',
  'name',
  'description',
  'extracted_metadata',
  'expiration_date',
  'created_at',
  'updated_at',
]);

/** @type {Array<Record<string, unknown>>} */
let rows = [];

export function reset() {
  rows = [];
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(payload);
}

function applyOrder(list, order) {
  if (!order) return list;
  const [field, direction] = String(order).split('.');
  const sorted = [...list].sort((a, b) => {
    const left = a[field] === undefined || a[field] === null ? '' : String(a[field]);
    const right = b[field] === undefined || b[field] === null ? '' : String(b[field]);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return direction === 'desc' ? sorted.reverse() : sorted;
}

function matchesOr(row, expression) {
  const inner = String(expression).replace(/^\(/, '').replace(/\)$/, '');
  // Istilah pencarian sudah disaring `safeSearchTerm` sehingga koma aman dipisah.
  return inner.split(',').some((clause) => {
    const match = clause.match(/^([a-z_]+)\.ilike\.(.*)$/i);
    if (!match) return false;
    const needle = match[2].replace(/^\*/, '').replace(/\*$/, '').toLowerCase();
    return String(row[match[1]] ?? '').toLowerCase().includes(needle);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

/** Melayani `GET/POST/PATCH/DELETE /rest/v1/inventory_items`. */
export async function handleRest(req, res, pathname) {
  if (pathname !== '/rest/v1/inventory_items') {
    send(res, 404, { message: 'Not found' });
    return true;
  }

  const params = new URL(req.url, 'http://localhost').searchParams;
  const idFilter = params.get('id');
  const id = idFilter && idFilter.startsWith('eq.') ? idFilter.slice(3) : null;
  const limit = Number(params.get('limit')) || 0;
  const or = params.get('or');

  const select = (list) => {
    let out = list;
    if (id) out = out.filter((row) => row.id === id);
    if (or) out = out.filter((row) => matchesOr(row, or));
    out = applyOrder(out, params.get('order'));
    if (limit > 0) out = out.slice(0, limit);
    // `select=*` — kolom yang diminta tidak pernah difilter di fake ini.
    return out.map((row) => ({ ...row }));
  };

  if (req.method === 'GET') {
    send(res, 200, select(rows));
    return true;
  }

  if (req.method === 'POST') {
    const body = await readJson(req);
    const unknown = Object.keys(body).filter((key) => !COLUMNS.has(key));
    if (unknown.length) {
      send(res, 400, { code: 'PGRST204', message: `kolom tidak dikenal: ${unknown.join(', ')}` });
      return true;
    }
    if (!body.id || !body.name) {
      send(res, 400, { code: '23502', message: 'null value violates not-null constraint' });
      return true;
    }
    if (rows.some((row) => row.id === body.id)) {
      send(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint' });
      return true;
    }
    const created = { ...body };
    rows.push(created);
    send(res, 201, [created]);
    return true;
  }

  if (req.method === 'PATCH') {
    const body = await readJson(req);
    const targets = rows.filter((row) => !id || row.id === id);
    targets.forEach((row) => Object.assign(row, body));
    send(res, 200, targets.map((row) => ({ ...row })));
    return true;
  }

  if (req.method === 'DELETE') {
    const targets = rows.filter((row) => !id || row.id === id);
    rows = rows.filter((row) => !(id ? row.id === id : true));
    send(res, 200, targets.map((row) => ({ ...row })));
    return true;
  }

  send(res, 405, { message: 'Method Not Allowed' });
  return true;
}
