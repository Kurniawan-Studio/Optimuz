/**
 * Shared presentational components.
 *
 * Every view builds its DOM from these so spacing, labelling and states stay
 * identical across the application. Components here are pure: they take data
 * and return nodes, and never touch storage or the engine themselves.
 */

import { h } from './dom.js';
import { icon } from './icons.js';
import {
  rupiah, rupiahPlain, pct, num as fmtQty,
  dateOnly, ago, dayDelta, todayISO,
} from '../core/format.js';

// ---------------------------------------------------------------------------
// Page furniture
// ---------------------------------------------------------------------------

/**
 * Standard page header.
 * @param {{eyebrow?: string, title: string, sub?: string, actions?: Node[]}} spec
 */
export function pageHead({ eyebrow = '', title, sub = '', actions = [] }) {
  return h('div.page-head', {},
    h('div', {},
      eyebrow ? h('p.page-head__eyebrow', {}, eyebrow) : null,
      h('h1', {}, title),
      sub ? h('p.page-head__sub', {}, sub) : null,
    ),
    actions.length ? h('div.page-head__actions', {}, ...actions) : null,
  );
}

/**
 * Card container.
 * @param {{title?: string, hint?: string, actions?: Node[], body: Node|Node[],
 *          foot?: Node[], flush?: boolean, sunk?: boolean, cls?: string}} spec
 */
export function card({ title, hint, actions = [], body, foot, flush = false, sunk = false, cls = '' }) {
  const classes = ['card'];
  if (flush) classes.push('card--flush');
  if (sunk) classes.push('card--sunk');
  if (cls) classes.push(cls);

  // `h` parses `.class` suffixes, so the selector must start from a tag.
  const selector = `div.${classes.join('.')}`;

  return h(selector, {},
    title || hint || actions.length
      ? h('div.card__head', {},
          h('div', {},
            title ? h('div.card__title', {}, title) : null,
            hint ? h('div.card__hint', {}, hint) : null,
          ),
          actions.length ? h('div.row', {}, ...actions) : null,
        )
      : null,
    flush ? body : h('div', {}, ...(Array.isArray(body) ? body : [body])),
    foot && foot.length ? h('div.card__foot', {}, ...foot) : null,
  );
}

/** Single metric cell. */
export function stat(label, value, { delta = '', small = false, title = '' } = {}) {
  return h('div.stat', { title: title || undefined },
    h('div.stat__label', {}, label),
    h(`div.stat__value${small ? '.stat__value--sm' : ''}`, {}, value),
    delta ? h('div.stat__delta', {}, delta) : null,
  );
}

/** KPI grid wrapper. */
export function kpi(...cells) {
  return h('div.kpi', {}, ...cells);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

const STATUS_LABEL = {
  optimal: 'Optimal',
  feasible: 'Layak',
  infeasible: 'Tidak layak',
  unbounded: 'Tak terbatas',
  invalid: 'Data tidak valid',
  error: 'Gagal',
  running: 'Menghitung…',
};

const STATUS_TONE = {
  optimal: 'ok',
  feasible: 'info',
  infeasible: 'err',
  unbounded: 'err',
  invalid: 'warn',
  error: 'err',
  running: 'info',
};

/** Human label for any engine status. */
export function statusLabel(status) {
  return STATUS_LABEL[status] || status || '—';
}

export function badge(text, tone = '') {
  return h(`span.badge${tone ? `.badge--${tone}` : ''}`, {}, text);
}

/**
 * Status pill derived from an engine envelope.
 * @param {{status: string, message?: string}} envelope
 */
export function statusBadge(envelope) {
  const status = envelope?.status || 'error';
  return badge(statusLabel(status), STATUS_TONE[status] || '');
}

/**
 * The large verdict banner shown above every result.
 * @param {{status: string, message?: string, explanation?: string,
 *          optimal?: boolean, feasible?: boolean}} envelope
 */
export function verdict(envelope) {
  const status = envelope?.status || 'error';
  const mark = {
    optimal: 'check',
    feasible: 'check',
    infeasible: 'error',
    unbounded: 'warning',
    invalid: 'warning',
    error: 'error',
  }[status] || 'info';

  return h('div.verdict', { dataset: { status } },
    h('div.verdict__mark', {}, icon(mark, { size: 17 })),
    h('div.verdict__body', {},
      h('div.verdict__status', {}, statusLabel(status)),
      h('div.verdict__msg', {}, envelope?.message || 'Tidak ada pesan hasil.'),
      envelope?.explanation
        ? h('div.verdict__msg.mt-2', {}, envelope.explanation)
        : null,
    ),
  );
}

/**
 * Progress meter.
 * @param {{name: string, value: number, max?: number, display?: string,
 *          tone?: 'ok'|'warn'|'over'|''}} spec
 * `value` and `max` are in the same unit; the bar is clamped to 100%.
 */
export function meter({ name, value, max = 1, display = '', tone = '' }) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const label = display || `${Math.round(ratio * 100)}%`;
  return h('div.meter', { dataset: tone ? { tone } : {} },
    h('div.meter__head', {},
      h('span.meter__name', {}, name),
      h('span.meter__val', {}, label),
    ),
    h('div.meter__track', {},
      h('div.meter__fill', { style: { width: `${(ratio * 100).toFixed(2)}%` } }),
    ),
  );
}

export function alert({ tone = 'info', title = '', body = '', actions = [] }) {
  const mark = { info: 'info', ok: 'success', warn: 'warning', err: 'error' }[tone] || 'info';
  return h(`div.alert.alert--${tone}`, { role: tone === 'err' ? 'alert' : 'status' },
    h('div.alert__icon', {}, icon(mark, { size: 17 })),
    h('div.alert__body', {},
      title ? h('div.alert__title', {}, title) : null,
      body ? h('div', {}, body) : null,
      actions.length ? h('div.row.mt-3', {}, ...actions) : null,
    ),
  );
}

// ---------------------------------------------------------------------------
// Empty states
// ---------------------------------------------------------------------------

export function emptyState({ iconName = 'layers', title, text = '', action = null }) {
  return h('div.empty', {},
    h('div.empty__icon', {}, icon(iconName, { size: 26 })),
    h('div.empty__title', {}, title),
    text ? h('p.empty__text', {}, text) : null,
    action,
  );
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

let fieldSeq = 0;

/**
 * Labelled form field.
 * @param {{label: string, hint?: string, input: Node, error?: string,
 *          required?: boolean}} spec
 */
export function field({ label, hint = '', input, error = '', required = false }) {
  const id = input.id || `f${(fieldSeq += 1)}`;
  input.id = id;
  if (required) input.setAttribute('required', '');

  return h(`div.field${error ? '.is-invalid' : ''}`, {},
    h('label.field__label', { for: id }, label, required ? h('span', { 'aria-hidden': 'true' }, ' *') : null),
    input,
    hint ? h('p.field__hint', { id: `${id}-hint` }, hint) : null,
    h('p.field__error', { id: `${id}-err`, role: 'alert' }, error || '—'),
  );
}

export function textInput({ value = '', placeholder = '', name = '', type = 'text', on = {}, attrs = {} } = {}) {
  return h('input.input', {
    type, value, placeholder, name: name || undefined,
    on, ...attrs,
  });
}

/**
 * Numeric input that keeps a raw string in `node.dataset.raw` so empty and
 * partially typed values are distinguishable from zero.
 */
export function numberInput({
  value = '', min = '', max = '', step = 'any', placeholder = '', name = '', on = {}, attrs = {},
} = {}) {
  const node = h('input.input.input--num', {
    type: 'number',
    inputmode: 'decimal',
    value: value === 0 || value ? String(value) : '',
    min: min === '' ? undefined : String(min),
    max: max === '' ? undefined : String(max),
    step,
    placeholder,
    name: name || undefined,
    on,
    ...attrs,
  });
  node.dataset.raw = String(value ?? '');
  return node;
}

export function select({ value = '', options = [], name = '', on = {}, attrs = {} } = {}) {
  const node = h('select.select', { name: name || undefined, on, ...attrs });
  for (const opt of options) {
    const [v, labelText] = Array.isArray(opt) ? opt : [opt.value, opt.label];
    const o = h('option', { value: String(v) }, labelText);
    if (String(v) === String(value)) o.selected = true;
    node.appendChild(o);
  }
  node.value = String(value);
  return node;
}

export function checkbox({ label, sub = '', checked = false, name = '', on = {} } = {}) {
  return h('label.check', {},
    h('input', { type: 'checkbox', checked, name: name || undefined, on }),
    h('span.check__text', {}, label, sub ? h('span.check__sub', {}, sub) : null),
  );
}

/**
 * Accessible radio-card group. Native radios keep arrow-key navigation and
 * form semantics; the card is only the visual shell around them.
 *
 * @param {{name: string, value?: string, label?: string,
 *          options: {value: string, title: string, text?: string, meta?: string,
 *                    badgeText?: string, badgeTone?: string}[],
 *          onChange?: (value: string) => void, columns?: number}} spec
 */
export function choiceCards({
  name, value = '', label = 'Pilihan', options = [], onChange = null, columns = 2,
}) {
  const wrap = h(`fieldset.choicecards.choicecards--${columns}`, {
    'aria-label': label,
  });
  if (label) wrap.appendChild(h('legend.choicecards__legend', {}, label));

  for (const opt of options) {
    const id = `choice-${name}-${String(opt.value).replace(/[^a-z0-9_-]+/gi, '-')}`;
    const input = h('input.choicecard__input', {
      type: 'radio',
      name,
      value: String(opt.value),
      id,
      checked: String(opt.value) === String(value),
      on: {
        change: (e) => {
          if (e.target.checked && typeof onChange === 'function') onChange(opt.value);
        },
      },
    });
    const cardNode = h('label.choicecard', { for: id, dataset: { tone: opt.tone || '' } },
      input,
      h('span.choicecard__body', {},
        h('span.choicecard__head', {},
          h('span.choicecard__title', {}, opt.title),
          opt.badgeText ? badge(opt.badgeText, opt.badgeTone || '') : null,
        ),
        opt.text ? h('span.choicecard__text', {}, opt.text) : null,
        opt.meta ? h('span.choicecard__meta', {}, opt.meta) : null,
      ),
    );
    wrap.appendChild(cardNode);
  }

  return wrap;
}

/** Segmented control: a small set of mutually exclusive buttons. */
export function segmented({ items, value, onChange, label = 'Pilihan tampilan' }) {
  const wrap = h('div.segmented', { role: 'group', 'aria-label': label });
  const buttons = items.map((item) => {
    const btn = h('button', {
      type: 'button',
      'aria-pressed': String(item.value === value),
      on: { click: () => setValue(item.value) },
    }, item.label);
    btn.dataset.value = String(item.value);
    wrap.appendChild(btn);
    return btn;
  });

  function setValue(next) {
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === String(next))));
    if (typeof onChange === 'function') onChange(next);
  }

  return wrap;
}

/** Tab strip. Returns `{ root, select }` so the caller can switch programmatically. */
export function tabs({ items, value, onChange, label = 'Bagian' }) {
  const wrap = h('div.tabs', { role: 'tablist', 'aria-label': label });
  const buttons = [];

  items.forEach((item) => {
    const btn = h('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(item.value === value),
      'aria-controls': item.panelId || undefined,
      on: { click: () => select(item.value) },
    }, item.label);
    btn.dataset.value = String(item.value);
    buttons.push(btn);
    wrap.appendChild(btn);
  });

  function select(next) {
    buttons.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.value === String(next))));
    if (typeof onChange === 'function') onChange(next);
  }

  return { root: wrap, select };
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * Data table.
 * @param {{columns: {key: string, label: string, num?: boolean, cls?: string}[],
 *          rows: object[],
 *          empty?: Node|string,
 *          compact?: boolean,
 *          rowKey?: (row: any, i: number) => string,
 *          onRowClick?: (row: any) => void}} spec
 * Each column may define `render(row)` returning a Node or string.
 */
export function table({
  columns,
  rows,
  empty = 'Belum ada data.',
  compact = false,
  rowKey = null,
  onRowClick = null,
  caption = '',
}) {
  const thead = h('thead', {},
    h('tr', {}, ...columns.map((c) =>
      h(`th${c.num ? '.num' : ''}`, { scope: 'col', class: c.cls || undefined }, c.label))),
  );

  const tbody = h('tbody');
  if (!rows.length) {
    tbody.appendChild(h('tr.table__empty', {},
      h('td', { colspan: String(columns.length) }, empty)));
  } else {
    rows.forEach((row, i) => {
      const tr = h('tr', {
        dataset: rowKey ? { key: rowKey(row, i) } : undefined,
        tabindex: onRowClick ? '0' : undefined,
        on: onRowClick
          ? {
              click: () => onRowClick(row),
              keydown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onRowClick(row);
                }
              },
            }
          : undefined,
      });
      columns.forEach((c) => {
        const content = c.render ? c.render(row, i) : row[c.key];
        const td = h(`td${c.num ? '.num' : ''}`, {
          class: [c.cls, c.cls === 'row-actions' ? 'table__actions' : null],
          dataset: { label: c.label },
        });
        if (content instanceof Node) td.appendChild(content);
        else td.textContent = content === null || content === undefined || content === '' ? '—' : String(content);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }

  return h(`div.tablewrap${compact ? '' : ''}`, {},
    h(`table.table${compact ? '.table--compact' : ''}`, {},
      caption ? h('caption.sr-only', {}, caption) : null,
      thead, tbody));
}

// ---------------------------------------------------------------------------
// Explanation engine rendering
// ---------------------------------------------------------------------------

const NOTE_TONE = {
  why: 'info',
  constraint: 'warn',
  rejected: 'err',
  tradeoff: 'warn',
  info: '',
};

const NOTE_ICON = {
  why: 'info',
  constraint: 'filter',
  rejected: 'close',
  tradeoff: 'layers',
  info: 'info',
};

/**
 * Renders engine notes as a readable list. Notes are the application's
 * explanation engine: every one must carry a title and a detail sentence.
 */
export function notesList(notes, { emptyText = 'Tidak ada catatan penjelasan untuk hasil ini.' } = {}) {
  if (!notes || !notes.length) {
    return h('p.muted.tiny', {}, emptyText);
  }
  return h('div.stack.stack--tight', {}, ...notes.map((n) => {
    const tone = n.severity === 'error' ? 'err'
      : n.severity === 'warning' ? 'warn'
      : NOTE_TONE[n.kind] || 'info';
    const mark = n.severity === 'error' ? 'error'
      : n.severity === 'warning' ? 'warning'
      : NOTE_ICON[n.kind] || 'info';
    return h(`div.alert.alert--${tone}`, {},
      h('div.alert__icon', {}, icon(mark, { size: 16 })),
      h('div.alert__body', {},
        h('div.alert__title', {}, n.title),
        h('div.tiny', {}, n.detail),
      ),
    );
  }));
}

/**
 * Algorithm disclosure: what ran, its complexity and — crucially — what it
 * does *not* guarantee. Never hidden behind a tooltip.
 */
export function algorithmPanel(algorithm, { stats = null } = {}) {
  if (!algorithm) return null;
  // Long machine strings (complexity bounds arrive as prose from the engine)
  // stay out of pills: a nowrap badge would widen the page on small screens.
  const complexity = algorithm.complexity && algorithm.complexity !== '-'
    ? algorithm.complexity
    : '';
  const shortComplexity = complexity.length <= 46;

  return h('div.stack.stack--tight', {},
    h('div.row', {},
      badge(algorithm.name || '—', 'dark'),
      shortComplexity ? badge(`Kompleksitas ${complexity}`, 'mono') : null,
      stats
        ? badge(`${Math.round(stats.time_ms)} ms · ${stats.iterations} iterasi`, 'mono')
        : null,
    ),
    !shortComplexity && complexity
      ? h('p.tiny.muted.mono', {}, `Kompleksitas ${complexity}`)
      : null,
    algorithm.description ? h('p.tiny.muted', {}, algorithm.description) : null,
    algorithm.guarantees
      ? h('div.alert.alert--warn', {},
          h('div.alert__icon', {}, icon('info', { size: 16 })),
          h('div.alert__body', {},
            h('div.alert__title', {}, 'Jaminan algoritma'),
            h('div.tiny', {}, algorithm.guarantees),
          ))
      : null,
  );
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Inline rupiah span with tabular numerals. */
export function rp(value) {
  return h('span.mono', {}, rupiah(value));
}

/** Inline quantity + unit. */
export function units(value, unit) {
  return h('span.mono', {}, `${fmtQty(value)} ${unit || ''}`.trim());
}

/** Days-to-expiry chip with an honest tone. */
export function expiryChip(days, expiresOn) {
  if (days === null || days === undefined) {
    return badge('Tanpa tanggal', '');
  }
  if (days < 0) return badge(`Lewat ${Math.abs(days)} hari`, 'err');
  if (days === 0) return badge('Hari ini', 'err');
  if (days <= 3) return badge(`${days} hari lagi`, 'warn');
  return badge(`${days} hari lagi`, 'ok');
}

/** A definition list used by reports. */
export function kv(pairs) {
  const dl = h('dl.report__kv');
  for (const [k, v] of pairs) {
    if (v === null || v === undefined) continue;
    dl.appendChild(h('dt', {}, k));
    dl.appendChild(h('dd', {}, v instanceof Node ? v : String(v)));
  }
  return dl;
}

/** Section wrapper for reports. */
export function section(title, ...children) {
  return h('div.report__section', {}, h('h3', {}, title), ...children);
}

/** Loading skeleton block. */
export function skeleton(lines = 3) {
  return h('div.stack.stack--tight', {},
    ...Array.from({ length: lines }, (_, i) =>
      h('div.skeleton', { style: { width: `${100 - i * 12}%` } })));
}

/** Truncating paragraph for long engine messages. */
export function prose(text, { clamp = 0 } = {}) {
  const p = h('p', {}, text);
  if (clamp > 0) {
    p.style.display = '-webkit-box';
    p.style.webkitLineClamp = String(clamp);
    p.style.webkitBoxOrient = 'vertical';
    p.style.overflow = 'hidden';
  }
  return p;
}

export { rupiah, rupiahPlain, pct, dateOnly, ago, dayDelta, todayISO };
