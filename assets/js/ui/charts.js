/**
 * SVG chart primitives.
 *
 * SVG rather than Canvas so every chart is inspectable, crisp at any size and
 * readable by assistive technology. Charts are monochrome by design: the
 * palette is the fixed #FFFFFF / #111111 / #777777 / #E5E5E5 / #F7F7F7 set,
 * with the semantic accents used only where a state must be distinguished.
 *
 * Every chart returns a `<figure>` that carries an accessible name and a
 * visually hidden data table, so the numbers are never locked inside pixels.
 */

import { h, s } from './dom.js';

const INK = '#111111';
const INK_2 = '#777777';
const INK_3 = '#9A9A9A';
const RULE = '#E5E5E5';
const SURFACE = '#F7F7F7';
const OK = '#157F3D';
const WARN = '#8A5A00';
const ERR = '#B3261E';

const NS = 'http://www.w3.org/2000/svg';

/** Builds an accessible figure wrapping an SVG chart plus its data table. */
function figure(caption, svgNode, rows, label) {
  // The table lives inside a `div.sr-only`: a bare `<table class="sr-only">`
  // cannot be clipped reliably (tables ignore `overflow`), and its nowrap
  // content widened the document on 360px screens.
  const table = rows && rows.length
    ? h('div.sr-only', {},
        h('table', {},
          h('caption', {}, label || caption),
          h('thead', {}, h('tr', {}, ...rows[0].map((c) => h('th', { scope: 'col' }, String(c))))),
          h('tbody', {}, ...rows.slice(1).map((r) =>
            h('tr', {}, ...r.map((c) => h('td', {}, String(c)))))),
        ),
      )
    : null;

  return h('figure', { style: { margin: '0' } },
    svgNode,
    h('figcaption.sr-only', {}, caption),
    table,
  );
}

function text(x, y, content, { size = 11, fill = INK_2, anchor = 'start', weight = 400 } = {}) {
  return s('text', {
    x: x.toFixed(1),
    y: y.toFixed(1),
    'font-size': String(size),
    fill,
    'text-anchor': anchor,
    'font-weight': String(weight),
    'font-family': 'inherit',
  }, String(content));
}

function clampLabel(value, max = 14) {
  const str = String(value);
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

// ---------------------------------------------------------------------------
// Horizontal bar chart
// ---------------------------------------------------------------------------

/**
 * @param {{ items: {label: string, value: number, tone?: string}[],
 *          caption: string, format?: (v:number)=>string,
 *          max?: number, valueWidth?: number, height?: number}} spec
 */
export function hbarChart({
  items,
  caption,
  format = (v) => String(v),
  max = null,
  valueWidth = 86,
  height = null,
}) {
  const data = items.filter((i) => Number.isFinite(i.value));
  const rows = [['Item', 'Nilai'], ...data.map((i) => [i.label, format(i.value)])];

  if (!data.length) {
    return figure(caption, h('p.muted.tiny', {}, 'Tidak ada data untuk ditampilkan.'), null, caption);
  }

  const rowH = 26;
  const padL = 4;
  const padR = valueWidth + 8;
  const w = 560;
  const hgt = height || Math.max(60, data.length * rowH + 8);
  const scaleMax = max !== null && max > 0 ? max : Math.max(...data.map((i) => Math.abs(i.value)), 1);
  const barArea = w - padL - padR;

  const svg = s('svg', {
    viewBox: `0 0 ${w} ${hgt}`,
    width: '100%',
    height: String(hgt),
    role: 'img',
    'aria-label': caption,
    style: { display: 'block' },
  });

  data.forEach((item, i) => {
    const y = i * rowH + 4;
    const ratio = Math.max(0, Math.min(1, Math.abs(item.value) / scaleMax));
    const barW = ratio * barArea;
    const color = item.tone === 'ok' ? OK
      : item.tone === 'warn' ? WARN
      : item.tone === 'err' ? ERR
      : item.tone === 'muted' ? INK_3
      : INK;

    svg.appendChild(text(padL, y + 11, clampLabel(item.label, 22), { size: 11.5, fill: INK, weight: 500 }));
    svg.appendChild(s('rect', {
      x: String(padL),
      y: String(y + 15),
      width: String(Math.max(barW, 1.5)),
      height: '7',
      rx: '3.5',
      fill: color,
      opacity: item.tone === 'muted' ? '0.45' : '1',
    }));
    svg.appendChild(text(
      w - 4, y + 21,
      format(item.value),
      { size: 11.5, fill: INK_2, anchor: 'end' },
    ));
  });

  return figure(caption, svg, rows, caption);
}

// ---------------------------------------------------------------------------
// Vertical bar chart
// ---------------------------------------------------------------------------

/**
 * Vertical bars along a category axis — used for per-day spend and waste.
 * @param {{ points: {label: string, value: number, tone?: string}[],
 *          caption: string, format?: (v:number)=>string,
 *          showValues?: boolean, height?: number, yTicks?: number}} spec
 */
export function barChart({
  points,
  caption,
  format = (v) => String(v),
  showValues = false,
  height = 200,
  yTicks = 4,
}) {
  const data = points.filter((p) => Number.isFinite(p.value));
  const rows = [['Periode', 'Nilai'], ...data.map((p) => [p.label, format(p.value)])];

  if (!data.length) {
    return figure(caption, h('p.muted.tiny', {}, 'Tidak ada data untuk ditampilkan.'), null, caption);
  }

  const w = 640;
  const hgt = height;
  const padL = 52;
  const padR = 10;
  const padT = showValues ? 22 : 12;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = hgt - padT - padB;

  const maxV = Math.max(...data.map((p) => Math.max(p.value, 0)), 0);
  const niceMax = maxV > 0 ? niceCeil(maxV) : 1;
  const slot = plotW / data.length;
  const barW = Math.max(3, Math.min(slot * 0.62, 46));

  const svg = s('svg', {
    viewBox: `0 0 ${w} ${hgt}`,
    width: '100%',
    height: String(hgt),
    role: 'img',
    'aria-label': caption,
    style: { display: 'block' },
  });

  // Y grid + labels.
  for (let t = 0; t <= yTicks; t += 1) {
    const value = (niceMax * t) / yTicks;
    const y = padT + plotH - (plotH * t) / yTicks;
    svg.appendChild(s('line', {
      x1: String(padL), x2: String(w - padR),
      y1: y.toFixed(1), y2: y.toFixed(1),
      stroke: t === 0 ? RULE : RULE,
      'stroke-width': '1',
      'stroke-dasharray': t === 0 ? '' : '3 4',
    }));
    svg.appendChild(text(padL - 8, y + 4, format(value), { size: 10, fill: INK_3, anchor: 'end' }));
  }

  data.forEach((p, i) => {
    const x = padL + slot * i + (slot - barW) / 2;
    const ratio = Math.max(0, p.value) / niceMax;
    const barH = ratio * plotH;
    const y = padT + plotH - barH;
    const color = p.tone === 'ok' ? OK
      : p.tone === 'warn' ? WARN
      : p.tone === 'err' ? ERR
      : p.tone === 'muted' ? INK_3
      : INK;

    svg.appendChild(s('rect', {
      x: x.toFixed(1),
      y: y.toFixed(1),
      width: barW.toFixed(1),
      height: Math.max(barH, p.value > 0 ? 1.5 : 0).toFixed(1),
      rx: '2',
      fill: color,
      opacity: p.tone === 'muted' ? '0.5' : '1',
    }));

    if (showValues && p.value > 0) {
      svg.appendChild(text(x + barW / 2, y - 5, format(p.value), {
        size: 10, fill: INK_2, anchor: 'middle',
      }));
    }

    // Axis label: thin out when there are more categories than room.
    const skip = Math.ceil(data.length / 12);
    if (i % skip === 0) {
      svg.appendChild(text(x + barW / 2, padT + plotH + 15, clampLabel(p.label, 7), {
        size: 10, fill: INK_3, anchor: 'middle',
      }));
    }
  });

  return figure(caption, svg, rows, caption);
}

/** Round an axis maximum up to a 1/2/5 x 10^n step. */
function niceCeil(v) {
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const frac = v / base;
  const step = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return step * base;
}

// ---------------------------------------------------------------------------
// Line chart
// ---------------------------------------------------------------------------

/**
 * Trend line with an optional comparison series (plan vs actual).
 * @param {{ series: {name: string, values: number[], tone?: string}[],
 *          labels: string[], caption: string,
 *          format?: (v:number)=>string, height?: number}} spec
 */
export function lineChart({ series, labels, caption, format = (v) => String(v), height = 210 }) {
  const usable = series.filter((sr) => sr.values && sr.values.length);
  const rows = [
    ['Periode', ...usable.map((sr) => sr.name)],
    ...labels.map((lb, i) => [lb, ...usable.map((sr) => format(sr.values[i] ?? 0))]),
  ];

  if (!usable.length || !labels.length) {
    return figure(caption, h('p.muted.tiny', {}, 'Tidak ada deret data untuk ditampilkan.'), null, caption);
  }

  const w = 640;
  const hgt = height;
  const padL = 54;
  const padR = 12;
  const padT = 16;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = hgt - padT - padB;

  const all = usable.flatMap((sr) => sr.values.filter((v) => Number.isFinite(v)));
  const maxV = Math.max(...all, 0);
  const minV = Math.min(...all, 0);
  const top = maxV > 0 ? niceCeil(maxV) : 1;
  const bottom = minV < 0 ? -niceCeil(Math.abs(minV)) : 0;
  const span = top - bottom || 1;

  const xAt = (i) => padL + (labels.length === 1 ? plotW / 2 : (plotW * i) / (labels.length - 1));
  const yAt = (v) => padT + plotH - ((v - bottom) / span) * plotH;

  const svg = s('svg', {
    viewBox: `0 0 ${w} ${hgt}`,
    width: '100%',
    height: String(hgt),
    role: 'img',
    'aria-label': caption,
    style: { display: 'block' },
  });

  for (let t = 0; t <= 4; t += 1) {
    const value = bottom + (span * t) / 4;
    const y = yAt(value);
    svg.appendChild(s('line', {
      x1: String(padL), x2: String(w - padR),
      y1: y.toFixed(1), y2: y.toFixed(1),
      stroke: RULE, 'stroke-width': '1',
      'stroke-dasharray': t === 0 ? '' : '3 4',
    }));
    svg.appendChild(text(padL - 8, y + 4, format(value), { size: 10, fill: INK_3, anchor: 'end' }));
  }

  usable.forEach((sr) => {
    const color = sr.tone === 'ok' ? OK
      : sr.tone === 'warn' ? WARN
      : sr.tone === 'err' ? ERR
      : sr.tone === 'muted' ? INK_3
      : INK;
    const dashed = sr.tone === 'muted' || sr.dashed;

    const d = sr.values
      .map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(Number.isFinite(v) ? v : 0).toFixed(1)}`)
      .join(' ');

    svg.appendChild(s('path', {
      d,
      fill: 'none',
      stroke: color,
      'stroke-width': dashed ? '1.6' : '2.2',
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
      'stroke-dasharray': dashed ? '5 4' : '',
    }));

    sr.values.forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      svg.appendChild(s('circle', {
        cx: xAt(i).toFixed(1),
        cy: yAt(v).toFixed(1),
        r: dashed ? '2' : '2.8',
        fill: dashed ? '#FFFFFF' : color,
        stroke: color,
        'stroke-width': '1.5',
      }));
    });
  });

  const skip = Math.ceil(labels.length / 10);
  labels.forEach((lb, i) => {
    if (i % skip !== 0 && i !== labels.length - 1) return;
    svg.appendChild(text(xAt(i), padT + plotH + 16, clampLabel(lb, 8), {
      size: 10, fill: INK_3, anchor: 'middle',
    }));
  });

  // Legend.
  let lx = padL;
  usable.forEach((sr) => {
    const color = sr.tone === 'muted' ? INK_3 : sr.tone === 'ok' ? OK : sr.tone === 'warn' ? WARN : sr.tone === 'err' ? ERR : INK;
    svg.appendChild(s('line', {
      x1: String(lx), x2: String(lx + 14),
      y1: '10', y2: '10',
      stroke: color, 'stroke-width': '2.2',
      'stroke-dasharray': sr.tone === 'muted' ? '5 4' : '',
    }));
    svg.appendChild(text(lx + 19, 13.5, sr.name, { size: 10.5, fill: INK_2 }));
    lx += 26 + sr.name.length * 5.6;
  });

  return figure(caption, svg, rows, caption);
}

// ---------------------------------------------------------------------------
// Stacked composition bar
// ---------------------------------------------------------------------------

/**
 * One horizontal stacked bar showing parts of a whole — budget used vs free,
 * stock covered vs purchased.
 * @param {{ segments: {label: string, value: number, tone?: string}[],
 *          caption: string, format?: (v:number)=>string}} spec
 */
export function stackedBar({ segments, caption, format = (v) => String(v) }) {
  const total = segments.reduce((sum, sg) => sum + Math.max(0, sg.value), 0);
  const rows = [['Bagian', 'Nilai', 'Porsi'], ...segments.map((sg) => [
    sg.label, format(sg.value),
    total > 0 ? `${((Math.max(0, sg.value) / total) * 100).toFixed(1)}%` : '0%',
  ])];

  const w = 640;
  const hgt = 34;
  const svg = s('svg', {
    viewBox: `0 0 ${w} ${hgt}`,
    width: '100%',
    height: String(hgt),
    role: 'img',
    'aria-label': caption,
    style: { display: 'block' },
  });

  if (total <= 0) {
    svg.appendChild(s('rect', {
      x: '0', y: '6', width: String(w), height: '16', rx: '8', fill: SURFACE,
    }));
    svg.appendChild(text(w / 2, 18, 'Tidak ada nilai', { size: 11, fill: INK_3, anchor: 'middle' }));
    return figure(caption, svg, rows, caption);
  }

  let x = 0;
  segments.forEach((sg, i) => {
    const segW = (Math.max(0, sg.value) / total) * w;
    if (segW <= 0) return;
    const color = sg.tone === 'ok' ? OK
      : sg.tone === 'warn' ? WARN
      : sg.tone === 'err' ? ERR
      : sg.tone === 'surface' ? RULE
      : sg.tone === 'muted' ? INK_3
      : i === 0 ? INK : INK_2;

    svg.appendChild(s('rect', {
      x: x.toFixed(1),
      y: '6',
      width: Math.max(segW - (i < segments.length - 1 ? 2 : 0), 1).toFixed(1),
      height: '16',
      rx: '3',
      fill: color,
      opacity: sg.tone === 'surface' ? '1' : '1',
    }));
    x += segW;
  });

  return figure(caption, svg, rows, caption);
}

// ---------------------------------------------------------------------------
// Donut
// ---------------------------------------------------------------------------

/**
 * Composition ring. Used for category shares of inventory value.
 * @param {{ items: {label: string, value: number, tone?: string}[],
 *          caption: string, format?: (v:number)=>string,
 *          centerLabel?: string, centerValue?: string}} spec
 */
export function donutChart({
  items,
  caption,
  format = (v) => String(v),
  centerLabel = '',
  centerValue = '',
}) {
  const data = items.filter((i) => i.value > 0);
  const total = data.reduce((sum, i) => sum + i.value, 0);
  const rows = [['Bagian', 'Nilai', 'Porsi'], ...data.map((i) => [
    i.label, format(i.value), `${((i.value / total) * 100).toFixed(1)}%`,
  ])];

  const size = 190;
  const cx = 95;
  const cy = 95;
  const r = 74;
  const stroke = 24;
  const circ = 2 * Math.PI * r;

  const svg = s('svg', {
    viewBox: `0 0 ${size} ${size}`,
    width: '190',
    height: '190',
    role: 'img',
    'aria-label': caption,
    style: { display: 'block', margin: '0 auto' },
  });

  svg.appendChild(s('circle', {
    cx: String(cx), cy: String(cy), r: String(r),
    fill: 'none', stroke: RULE, 'stroke-width': String(stroke),
  }));

  if (total > 0) {
    let offset = 0;
    data.forEach((item, i) => {
      const fraction = item.value / total;
      const len = fraction * circ;
      const color = item.tone === 'ok' ? OK
        : item.tone === 'warn' ? WARN
        : item.tone === 'err' ? ERR
        : item.tone === 'muted' ? INK_3
        : i === 0 ? INK : i === 1 ? INK_2 : INK_3;

      svg.appendChild(s('circle', {
        cx: String(cx), cy: String(cy), r: String(r),
        fill: 'none',
        stroke: color,
        'stroke-width': String(stroke),
        'stroke-dasharray': `${Math.max(len - 2, 0.5).toFixed(2)} ${(circ - Math.max(len - 2, 0.5)).toFixed(2)}`,
        'stroke-dashoffset': String(-offset),
        transform: `rotate(-90 ${cx} ${cy})`,
      }));
      offset += len;
    });
  }

  if (centerValue) {
    svg.appendChild(text(cx, cy - 1, centerValue, { size: 19, fill: INK, anchor: 'middle', weight: 640 }));
  }
  if (centerLabel) {
    svg.appendChild(text(cx, cy + 16, centerLabel, { size: 10.5, fill: INK_2, anchor: 'middle' }));
  }

  // Legend under the ring, as text so it is copyable.
  const legend = h('div.chips', { style: { justifyContent: 'center', marginTop: '10px' } },
    ...data.slice(0, 6).map((item) => {
      const color = item.tone === 'ok' ? OK
        : item.tone === 'warn' ? WARN
        : item.tone === 'err' ? ERR
        : item.tone === 'muted' ? INK_3
        : INK;
      return h('span.tiny', { style: { color: INK_2 } },
        h('i', {
          style: {
            display: 'inline-block', width: '9px', height: '9px',
            borderRadius: '2px', background: color, marginRight: '5px',
          },
          'aria-hidden': 'true',
        }),
        `${item.label} · ${format(item.value)}`,
      );
    }),
  );

  const svgFigure = figure(caption, svg, rows, caption);
  return h('div', {}, svgFigure, legend);
}

// ---------------------------------------------------------------------------
// Budget gauge
// ---------------------------------------------------------------------------

/**
 * Circular utilization gauge for the budget page.
 * @param {{ ratio: number, caption: string, centerValue: string,
 *          centerLabel?: string, tone?: 'ok'|'warn'|'err'}} spec
 */
export function gauge({ ratio, caption, centerValue, centerLabel = '', tone = '' }) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const size = 150;
  const r = 62;
  const circ = 2 * Math.PI * r;
  const color = tone === 'err' ? ERR : tone === 'warn' ? WARN : INK;

  const svg = s('svg', {
    viewBox: `0 0 ${size} ${size}`,
    width: '150', height: '150',
    role: 'img', 'aria-label': caption,
    style: { display: 'block', margin: '0 auto' },
  });

  svg.appendChild(s('circle', {
    cx: '75', cy: '75', r: String(r),
    fill: 'none', stroke: RULE, 'stroke-width': '13',
  }));
  svg.appendChild(s('circle', {
    cx: '75', cy: '75', r: String(r),
    fill: 'none', stroke: color, 'stroke-width': '13',
    'stroke-linecap': 'round',
    'stroke-dasharray': `${(circ * clamped).toFixed(2)} ${circ.toFixed(2)}`,
    transform: 'rotate(-90 75 75)',
  }));
  svg.appendChild(text(75, 74, centerValue, { size: 21, fill: INK, anchor: 'middle', weight: 640 }));
  if (centerLabel) svg.appendChild(text(75, 92, centerLabel, { size: 10.5, fill: INK_2, anchor: 'middle' }));

  return figure(caption, svg, [['Metrik', 'Nilai'], [centerLabel || caption, centerValue]], caption);
}

// ---------------------------------------------------------------------------
// Capacity / comparison bar
// ---------------------------------------------------------------------------

/**
 * Two-bar comparison (plan vs actual, or baseline vs scenario).
 * @param {{ pairs: {label: string, a: number, b: number,
 *          aLabel?: string, bLabel?: string, format?: (v:number)=>string}[]
 *        , caption: string}} spec
 */
export function compareBars({ pairs, caption }) {
  const rows = [['Metrik', 'Nilai A', 'Nilai B'],
    ...pairs.map((p) => [p.label, String(p.a), String(p.b)])];

  if (!pairs.length) {
    return figure(caption, h('p.muted.tiny', {}, 'Tidak ada pembanding.'), null, caption);
  }

  const w = 640;
  const rowH = 52;
  const padL = 4;
  const padR = 8;
  const hgt = pairs.length * rowH + 6;
  const barW = w - padL - padR;

  const svg = s('svg', {
    viewBox: `0 0 ${w} ${hgt}`,
    width: '100%', height: String(hgt),
    role: 'img', 'aria-label': caption,
    style: { display: 'block' },
  });

  pairs.forEach((p, i) => {
    const y = i * rowH + 4;
    const max = Math.max(p.a, p.b, 1);
    const fmt = p.format || ((v) => String(v));

    svg.appendChild(text(padL, y + 11, p.label, { size: 11.5, fill: INK, weight: 500 }));

    svg.appendChild(s('rect', {
      x: String(padL), y: String(y + 17),
      width: String(Math.max((p.a / max) * barW, 1)), height: '8', rx: '4', fill: INK,
    }));
    svg.appendChild(text(w - padR, y + 24, `${p.aLabel || 'A'} ${fmt(p.a)}`, {
      size: 10.5, fill: INK_2, anchor: 'end',
    }));

    svg.appendChild(s('rect', {
      x: String(padL), y: String(y + 30),
      width: String(Math.max((p.b / max) * barW, 1)), height: '8', rx: '4',
      fill: INK, opacity: '0.35',
    }));
    svg.appendChild(text(w - padR, y + 37, `${p.bLabel || 'B'} ${fmt(p.b)}`, {
      size: 10.5, fill: INK_2, anchor: 'end',
    }));
  });

  return figure(caption, svg, rows, caption);
}

/** Palette constants exported for modules that draw their own marks. */
export const PALETTE = { INK, INK_2, INK_3, RULE, SURFACE, OK, WARN, ERR, NS };
