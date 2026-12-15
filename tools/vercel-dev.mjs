#!/usr/bin/env node
/** Menjalankan deployment Vercel secara lokal: statis dari root + fungsi api/. */
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { handleRest } from './fake-supabase.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function loadDotEnvFile(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!(match[1] in process.env)) process.env[match[1]] = value;
  }
}

// `.env.vercel` holds the Supabase values used to exercise this emulator
// against a real project. It is deliberately NOT named `.env`: the Rust
// server loads `.env` through dotenvy, and Supabase credentials there would
// switch that server into login-required auth mode, which this app forbids.
function loadDotEnv() {
  loadDotEnvFile(join(ROOT, '.env.vercel'));
  loadDotEnvFile(join(ROOT, '.env'));
}

const IGNORE = (() => {
  const file = join(ROOT, '.vercelignore');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const body = line.replace(/^\/+/, '').replace(/\/+$/, '');
      const source = body
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '@@')
        .replace(/\*/g, '[^/]*')
        .replace(/@@/g, '.*');
      return new RegExp(`^${source}$`);
    });
})();

function isIgnored(relativePath) {
  const parts = relativePath.split('/').filter(Boolean);
  for (let length = parts.length; length >= 1; length -= 1) {
    const prefix = parts.slice(0, length).join('/');
    if (IGNORE.some((pattern) => pattern.test(prefix))) return true;
  }
  return false;
}

function resolveApi(pathname) {
  const rest = pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
  const segments = rest.split('/').filter(Boolean);
  if (!segments.length) return null;
  const exact = segments.join('/') + '.js';
  if (existsSync(join(ROOT, 'api', exact))) return { file: exact, params: {} };
  // Folder dengan `index.js` (mis. `api/events/index.js`).
  const indexed = segments.join('/') + '/index.js';
  if (existsSync(join(ROOT, 'api', indexed))) return { file: indexed, params: {} };
  if (segments.length > 1) {
    const dynamic = segments.slice(0, -1).join('/') + '/[id].js';
    if (existsSync(join(ROOT, 'api', dynamic))) {
      return { file: dynamic, params: { id: decodeURIComponent(segments[segments.length - 1]) } };
    }
  }
  return null;
}

async function runApi(req, res, url) {
  const resolved = resolveApi(url.pathname);
  if (!resolved) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'Endpoint API tidak ditemukan.' } }));
    return;
  }
  const module = await import(pathToFileURL(join(ROOT, 'api', resolved.file)).href);
  const handler = module.default;
  if (typeof handler !== 'function') throw new Error('api/' + resolved.file + ' tidak mengekspor handler.');
  req.query = { ...Object.fromEntries(url.searchParams), ...resolved.params };
  await handler(req, res);
}

function staticFile(pathname) {
  let rel = pathname.replace(/^\/+/, '');
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  const target = resolve(ROOT, rel);
  if (target !== ROOT && !target.startsWith(ROOT + sep)) return null;
  if (!existsSync(target) || !statSync(target).isFile()) return null;
  if (isIgnored(rel)) return null;
  return { target, rel };
}

function serveFile(res, file) {
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[extname(file.target).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.end(readFileSync(file.target));
}

function serveNotFound(res) {
  const fallback = join(ROOT, '404.html');
  res.statusCode = 404;
  if (existsSync(fallback)) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(readFileSync(fallback));
    return;
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('NOT_FOUND');
}

const PORT = Number(argValue('--port', process.env.PORT || 8138));
const REAL_SUPABASE = process.argv.includes('--real-supabase');

// Meniru `vercel.json`: setiap respons — termasuk 404 dan galat — membawa
// header keamanan yang sama, sehingga suite uji lulus di kedua backend.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-permitted-cross-domain-policies': 'none',
};

loadDotEnv();

if (!REAL_SUPABASE) {
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + PORT;
  process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'anon-key-palsu';
} else if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
  console.error('Butuh SUPABASE_URL dan SUPABASE_ANON_KEY di .env untuk --real-supabase.');
  process.exit(1);
}

const server = createServer(async (req, res) => {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch {
    res.statusCode = 400;
    res.end();
    return;
  }
  try {
    if (url.pathname.startsWith('/rest/v1/')) {
      if (await handleRest(req, res, url.pathname)) return;
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await runApi(req, res, url);
      return;
    }
    const file = staticFile(url.pathname);
    if (file) { serveFile(res, file); return; }
    serveNotFound(res);
  } catch (error) {
    console.error('[vercel-dev]', error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { code: 'internal_error', message: error.message || 'Kesalahan server internal.' } }));
    } else {
      res.end();
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const mode = REAL_SUPABASE ? 'Supabase sungguhan' : 'Supabase palsu (lokal)';
  console.log('vercel-dev siap: http://127.0.0.1:' + PORT + ' — ' + mode);
});
