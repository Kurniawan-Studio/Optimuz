/** Date and text formatting shared by the inventory UI. */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTHS_LONG = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
  'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/** `2026-12-12` -> `12 Des 2026`. Invalid input is returned unchanged. */
export function formatDate(value) {
  if (!value) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return String(value);
  const month = Number(match[2]) - 1;
  if (month < 0 || month > 11) return String(value);
  return `${Number(match[3])} ${MONTHS[month]} ${match[1]}`;
}

/** `2026-12-12` -> `12 Desember 2026`. */
export function formatDateLong(value) {
  if (!value) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return String(value);
  const month = Number(match[2]) - 1;
  if (month < 0 || month > 11) return String(value);
  return `${Number(match[3])} ${MONTHS_LONG[month]} ${match[1]}`;
}

/**
 * Formats a quantity without inventing decimals. The engine keeps at most
 * three decimal places, so the UI shows exactly what the engine stored and
 * never rounds `1,25` into `1,3`.
 */
export function formatQuantity(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  const number = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 3 }).format(Number(value));
  return unit ? `${number} ${unit}` : number;
}

/** Email initials for the account chip. */
export function initials(email) {
  const text = String(email || '?').trim();
  const local = text.split('@')[0];
  const parts = local.split(/[._\-\s]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : local.slice(0, 2)).toUpperCase();
}

/** Nilai rupiah: `18000` -> `Rp18.000`. */
export function formatMoney(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Number(value));
}

export function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}
