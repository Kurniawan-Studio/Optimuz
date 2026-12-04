#!/usr/bin/env node
/**
 * Applies `server/supabase/schema.sql` to a Supabase project and verifies the
 * result. Uses the Supabase Management API, so it needs a personal access
 * token (https://supabase.com/dashboard/account/tokens) in addition to the
 * project's public anon key.
 *
 *   node tools/supabase-setup.mjs
 *   node tools/supabase-setup.mjs --env .env --schema server/supabase/schema.sql
 *
 * Required in the env file (or the process environment):
 *   SUPABASE_URL          https://<ref>.supabase.co
 *   SUPABASE_ANON_KEY     public anon key, safe for the browser
 *   SUPABASE_ACCESS_TOKEN personal access token, NEVER shipped to the browser
 *
 * The script never prints any key. It exits non-zero when the schema cannot be
 * applied or the table/policies are not visible afterwards.
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  return process.argv[index + 1] || fallback;
}

const ENV_PATH = resolve(ROOT, arg('--env', '.env'));
const SCHEMA_PATH = resolve(ROOT, arg('--schema', 'server/supabase/schema.sql'));

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function loadEnv() {
  const fromFile = existsSync(ENV_PATH) ? parseEnv(readFileSync(ENV_PATH, 'utf8')) : {};
  return { ...fromFile, ...process.env };
}

function projectRef(url) {
  if (process.env.SUPABASE_PROJECT_REF) return process.env.SUPABASE_PROJECT_REF.trim();
  try {
    const host = new URL(url).host;
    const ref = host.split('.')[0];
    if (!/^[a-z0-9]{8,}$/.test(ref)) throw new Error('ref tidak valid');
    return ref;
  } catch {
    throw new Error('SUPABASE_URL tidak valid; isi juga SUPABASE_PROJECT_REF bila memakai domain kustom.');
  }
}

function fingerprint(value) {
  if (!value) return '(kosong)';
  return `${value.slice(0, 4)}…${value.slice(-4)} (${value.length} karakter)`;
}

async function mustJson(response, label) {
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body);
    throw new Error(`${label} gagal (HTTP ${response.status}): ${detail}`);
  }
  return body;
}

async function main() {
  const env = loadEnv();
  const url = (env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = (env.SUPABASE_ANON_KEY || '').trim();
  const accessToken = (env.SUPABASE_ACCESS_TOKEN || '').trim();

  const missing = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!anonKey) missing.push('SUPABASE_ANON_KEY');
  if (!accessToken) missing.push('SUPABASE_ACCESS_TOKEN');
  if (missing.length) {
    console.error(`Nilai berikut belum ada di ${ENV_PATH}: ${missing.join(', ')}`);
    console.error('SUPABASE_ACCESS_TOKEN dibuat di Dashboard → Account → Access Tokens.');
    process.exit(2);
  }
  if (!existsSync(SCHEMA_PATH)) {
    console.error(`Skema tidak ditemukan: ${SCHEMA_PATH}`);
    process.exit(2);
  }

  const ref = projectRef(url);
  const schema = readFileSync(SCHEMA_PATH, 'utf8');
  console.log(`Proyek : ${ref}`);
  console.log(`URL    : ${url}`);
  console.log(`Anon   : ${fingerprint(anonKey)}`);
  console.log(`Token  : ${fingerprint(accessToken)} (hanya dipakai skrip ini)\n`);

  console.log('1/4 Memeriksa Auth…');
  const health = await fetch(`${url}/auth/v1/health`, { headers: { apikey: anonKey } });
  if (!health.ok) throw new Error(`Auth tidak sehat (HTTP ${health.status}).`);
  console.log('    Auth sehat.');

  console.log('2/4 Menerapkan skema…');
  const query = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: schema }),
  });
  await mustJson(query, 'Management API');
  console.log('    Skema diterapkan.');

  console.log('3/4 Memeriksa tabel dan RLS…');
  const audit = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: `select
        (select relrowsecurity from pg_class where oid = 'public.inventory_items'::regclass) as rls,
        (select count(*)::int from pg_policies
          where schemaname = 'public' and tablename = 'inventory_items') as policies,
        (select count(*)::int from information_schema.columns
          where table_schema = 'public' and table_name = 'inventory_items') as columns`,
    }),
  });
  const rows = await mustJson(audit, 'Audit skema');
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) throw new Error('Audit tidak mengembalikan baris.');
  if (row.rls !== true) throw new Error('RLS belum aktif pada public.inventory_items.');
  if (Number(row.policies) !== 4) {
    throw new Error(`Kebijakan RLS tidak lengkap: ${row.policies}/4.`);
  }
  if (Number(row.columns) < 8) {
    throw new Error(`Kolom tabel tidak lengkap: ${row.columns}.`);
  }
  console.log(`    Tabel ada, RLS aktif, ${row.policies} kebijakan, ${row.columns} kolom.`);

  console.log('4/4 Memeriksa akses anon…');
  const rest = await fetch(`${url}/rest/v1/inventory_items?select=id&limit=1`, {
    headers: { apikey: anonKey, Accept: 'application/json' },
  });
  const restBody = await rest.text();
  const tableMissing = rest.status === 404 || /does not exist|Could not find the table/i.test(restBody);
  if (tableMissing) throw new Error(`PostgREST tidak menemukan tabel: ${restBody}`);
  if (![200, 401, 403].includes(rest.status)) {
    throw new Error(`Akses anon tidak terduga (HTTP ${rest.status}): ${restBody}`);
  }
  console.log(`    Anon ditolak sesuai RLS (HTTP ${rest.status}).`);

  console.log('\nSupabase siap. Isi server dengan SUPABASE_URL, SUPABASE_ANON_KEY,');
  console.log('OPTIMUS_STORE=supabase, lalu deploy server. Jangan menaruh access token');
  console.log('atau service-role key di environment server.');
}

main().catch((error) => {
  console.error(`\nGagal: ${error.message}`);
  process.exit(1);
});
