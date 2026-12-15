/**
 * Subset PostgREST untuk pengujian lokal.
 *
 * Deployment Vercel berbicara dengan Supabase sungguhan lewat `/rest/v1/`.
 * Supabase tidak bisa dijalankan di mesin ini (tidak ada Docker), jadi berkas
 * ini meniru tepat bagian API yang dipakai `lib/api.js` — filter eq./gt.,
 * pengurutan, embed `app_users(id,username)`, unique constraint, dan bentuk
 * respons berupa larik baris — supaya jalur produksi bisa diuji ujung-ke-ujung
 * sebelum project Supabase diisi.
 *
 * Ini BUKAN bagian dari deployment: `tools/` masuk `.vercelignore`.
 */

const TABLES = {
  inventory_items: {
    columns: [
      'id', 'name', 'description', 'extracted_metadata', 'expiration_date',
      'added_by', 'estimated_value', 'created_at', 'updated_at',
    ],
    required: ['id', 'name'],
    unique: ['id'],
  },
  app_users: {
    columns: ['id', 'username', 'password_hash', 'created_at'],
    required: ['id', 'username', 'password_hash'],
    unique: ['id', 'username'],
  },
  app_sessions: {
    columns: ['token', 'user_id', 'created_at', 'expires_at'],
    required: ['token', 'user_id', 'expires_at'],
    unique: ['token'],
  },
  inventory_events: {
    columns: ['id', 'item_id', 'item_name', 'action', 'actor', 'created_at'],
    required: ['id'],
    unique: ['id'],
  },
};

/** Embed: tabel sumber → { nama embed: kolom foreign key }. */
const EMBEDS = {
  app_sessions: { app_users: 'user_id' },
};

/** @type {Record<string, Array<Record<string, unknown>>>} */
const rows = {
  inventory_items: [],
  app_users: [],
  app_sessions: [],
  inventory_events: [],
};

export function reset() {
  for (const table of Object.keys(rows)) rows[table] = [];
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

/** `field.eq.nilai` / `field.gt.nilai` — pemisah di titik pertama saja. */
function applyFilters(list, params, skip) {
  let out = list;
  for (const [field, rawValue] of params) {
    if (skip.has(field)) continue;
    const value = String(rawValue);
    const dot = value.indexOf('.');
    const op = dot > 0 ? value.slice(0, dot) : 'eq';
    const operand = dot > 0 ? value.slice(dot + 1) : value;
    out = out.filter((row) => {
      const cell = row[field] === undefined || row[field] === null ? '' : String(row[field]);
      if (op === 'gt') return cell > operand;
      if (op === 'lt') return cell < operand;
      if (op === 'neq') return cell !== operand;
      return cell === operand;
    });
  }
  return out;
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

/** Pemisah koma sadar kurung: `expires_at,app_users(id,username)`. */
function splitSelect(select) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of String(select)) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

/** Proyeksi `select` + embed many-to-one, seperti PostgREST. */
function project(select, row, table) {
  if (!select || select === '*') return { ...row };
  const out = {};
  for (const token of splitSelect(select)) {
    const embed = token.match(/^([a-z_]+)\(([^)]+)\)$/i);
    if (embed) {
      const [, name, fields] = embed;
      const fk = EMBEDS[table] && EMBEDS[table][name];
      const target = fk
        ? rows[name].find((candidate) => String(candidate.id) === String(row[fk]))
        : null;
      out[name] = target
        ? Object.fromEntries(fields.split(',').map((f) => [f, target[f] ?? null]))
        : null;
      continue;
    }
    out[token] = row[token] === undefined ? null : row[token];
  }
  return out;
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

/** Melayani `GET/POST/PATCH/DELETE /rest/v1/<tabel>`. */
export async function handleRest(req, res, pathname) {
  const table = pathname.replace(/^\/rest\/v1\//, '');
  const schema = TABLES[table];
  if (!schema) {
    send(res, 404, { message: 'Not found' });
    return true;
  }

  const params = new URL(req.url, 'http://localhost').searchParams;
  const skip = new Set(['select', 'order', 'limit', 'offset', 'or']);
  const limit = Number(params.get('limit')) || 0;
  const or = params.get('or');
  const list = [...rows[table]];

  const select = (source) => {
    let out = applyFilters(source, params, skip);
    if (or) out = out.filter((row) => matchesOr(row, or));
    out = applyOrder(out, params.get('order'));
    if (limit > 0) out = out.slice(0, limit);
    return out.map((row) => project(params.get('select'), row, table));
  };

  if (req.method === 'GET') {
    send(res, 200, select(list));
    return true;
  }

  if (req.method === 'POST') {
    const body = await readJson(req);
    const unknown = Object.keys(body).filter((key) => !schema.columns.includes(key));
    if (unknown.length) {
      send(res, 400, { code: 'PGRST204', message: `kolom tidak dikenal: ${unknown.join(', ')}` });
      return true;
    }
    if (schema.required.some((key) => body[key] === undefined || body[key] === null)) {
      send(res, 400, { code: '23502', message: 'null value violates not-null constraint' });
      return true;
    }
    if (schema.unique.some((key) => rows[table].some((row) => row[key] === body[key]))) {
      send(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint' });
      return true;
    }
    const created = { ...body };
    rows[table].push(created);
    send(res, 201, [created]);
    return true;
  }

  if (req.method === 'PATCH') {
    const body = await readJson(req);
    const targets = select(list);
    const ids = new Set(targets.map((row) => row.id));
    rows[table].forEach((row) => {
      if (ids.has(row.id)) Object.assign(row, body);
    });
    send(res, 200, select(list));
    return true;
  }

  if (req.method === 'DELETE') {
    const targets = select(list);
    const ids = new Set(targets.map((row) => row.id));
    rows[table] = rows[table].filter((row) => !ids.has(row.id));
    send(res, 200, targets);
    return true;
  }

  send(res, 405, { message: 'Method Not Allowed' });
  return true;
}
