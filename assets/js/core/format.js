/** Number, date and text formatting shared by every module. */

const NF = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 4 });
const NF0 = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });
const NF2 = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Indonesian Rupiah without the currency symbol, e.g. `14.000`.
 * Used inside tables where the column header already says "Rp".
 */
export function rupiahPlain(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return NF0.format(Math.round(value));
}

/**
 * Full IDR label: `Rp 14.000`. Negatives render as `−Rp 14.000` so a saving
 * and a cost never look alike.
 */
export function rupiah(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '−' : '';
  return `${sign}Rp ${NF0.format(Math.abs(rounded))}`;
}

/** Short IDR for dense KPI cells: `Rp 1,2 jt` above a million. */
export function rupiahShort(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  if (abs >= 1_000_000_000) return `${sign}Rp ${(abs / 1_000_000_000).toLocaleString('id-ID', { maximumFractionDigits: 1 })} m`;
  if (abs >= 1_000_000) return `${sign}Rp ${(abs / 1_000_000).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
  if (abs >= 1_000) return `${sign}Rp ${(abs / 1_000).toLocaleString('id-ID', { maximumFractionDigits: 0 })} rb`;
  return rupiah(value);
}

/**
 * Formats a number for display without inventing precision.
 * Integers stay integers; fractions show up to 4 decimals.
 */
export function num(value, maxFrac = 4) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (!Number.isFinite(value)) return value > 0 ? '∞' : '−∞';
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return NF0.format(value);
  const r = Math.abs(value) >= 1e12 || (Math.abs(value) < 1e-4 && value !== 0)
    ? value.toExponential(3)
    : value;
  if (typeof r === 'string') return r;
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits: maxFrac }).format(r);
}

/** Two decimals, used for money-like and ratio columns. */
export function num2(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return NF2.format(value);
}

/** Plain number without locale grouping (for CSV/JSON-ish copy). */
export function rawNum(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  return String(Math.round(value * 1e9) / 1e9);
}

/** 0..1 or 0..100 percentage. `alreadyPercent` skips the ×100. */
export function pct(value, alreadyPercent = false, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const v = alreadyPercent ? value : value * 100;
  return `${new Intl.NumberFormat('id-ID', { maximumFractionDigits: digits }).format(v)}%`;
}

/** Milliseconds with a sensible unit. */
export function ms(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value < 1) return `${value.toFixed(3)} ms`;
  if (value < 1000) return `${value.toFixed(2)} ms`;
  return `${(value / 1000).toFixed(2)} s`;
}

/** Human byte size. */
export function bytes(value) {
  if (!Number.isFinite(value)) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let v = value;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const DT = new Intl.DateTimeFormat('id-ID', {
  dateStyle: 'medium', timeStyle: 'short',
});

/**
 * Parses a strict `YYYY-MM-DD` string into a local-midnight Date.
 * Returns null for anything else — never guesses at other formats.
 */
export function parseISODate(value) {
  if (!value || typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, mo - 1, d);
  // Rejects overflow such as 2026-02-30 rolling into March.
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date;
}

/** Formats a Date as `YYYY-MM-DD`. */
export function toISODate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Today in the viewer's local time zone, as `YYYY-MM-DD`. */
export function todayISO() {
  return toISODate(new Date());
}

/**
 * Whole days from `from` to `to`. Negative when `to` is in the past.
 * Returns null when either date is unknown or malformed.
 */
export function dayDelta(from, to) {
  const a = from instanceof Date ? from : parseISODate(from);
  const b = to instanceof Date ? to : parseISODate(to);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

/** Date shifted by whole days, returned as `YYYY-MM-DD`. */
export function shiftISO(base, days) {
  const d = base instanceof Date ? new Date(base.getTime()) : parseISODate(base);
  if (!d) return null;
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

export function dateTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return DT.format(d);
}

export function dateOnly(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium' }).format(d);
}

/** "3 menit yang lalu" style relative time. */
export function ago(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const diff = Date.now() - d.getTime();
  const abs = Math.abs(diff);
  const table = [
    [60_000, 'detik', 1000],
    [3_600_000, 'menit', 60_000],
    [86_400_000, 'jam', 3_600_000],
    [604_800_000, 'hari', 86_400_000],
  ];
  const unit = table.find(([limit]) => abs < limit) ?? [Infinity, 'hari', 604_800_000];
  const n = Math.max(1, Math.round(abs / unit[2]));
  const label = `${n} ${unit[1]}`;
  return diff >= 0 ? `${label} yang lalu` : `dalam ${label}`;
}

/** Shortens long identifiers while keeping both ends readable. */
export function shortId(id, head = 6, tail = 4) {
  const s = String(id ?? '');
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

/** Truncates text for dense lists. */
export function clamp(text, max = 60) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** URL-safe slug used for downloads. */
export function slug(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'optimus';
}

/** Plural helper for Indonesian (no inflection, keeps copy simple). */
export function count(n, noun) {
  return `${NF0.format(n)} ${noun}`;
}

export { NF, NF0 };
