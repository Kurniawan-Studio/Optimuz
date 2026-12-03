/**
 * Tiny hyperscript helper.
 *
 * h('div.card#id', { ...props }, ...children)
 *
 * Props special-cases:
 *   class / className : string | array | object
 *   style             : object
 *   dataset           : object
 *   on                : { click: fn, input: fn }
 *   html              : raw HTML (trusted, internal use only)
 *   ref               : fn(node)
 *   boolean-ish attrs : true -> set, false/null/undefined -> omitted
 * Everything else is set as an attribute when the key is not a known property.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'clipPath', 'marker', 'ellipse', 'use', 'title',
]);

function parseSelector(sel) {
  const tag = [];
  let i = 0;
  while (i < sel.length && !'.#['.includes(sel[i])) { tag.push(sel[i]); i += 1; }
  const rest = sel.slice(i);
  const classes = [];
  let id = null;
  const re = /\.([^.#[\]]+)|#([^.#[\]]+)|\[([^\]]+)\]/g;
  let m;
  while ((m = re.exec(rest)) !== null) {
    if (m[1] !== undefined) classes.push(m[1]);
    else if (m[2] !== undefined) id = m[2];
    else if (m[3] !== undefined) {
      const eq = m[3].indexOf('=');
      if (eq === -1) classes.push(m[3]);
      else classes.push(m[3].slice(eq + 1).replace(/^["']|["']$/g, ''));
    }
  }
  return { tag: tag.join('') || 'div', id, classes };
}

function applyClass(el, value) {
  if (!value) return;
  if (Array.isArray(value)) {
    value.filter(Boolean).forEach((c) => el.classList.add(...String(c).split(/\s+/).filter(Boolean)));
  } else if (typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => { if (v) el.classList.add(k); });
  } else {
    el.className = String(value);
  }
}

function appendChild(parent, child) {
  if (child === null || child === undefined || child === false || child === true) return;
  if (Array.isArray(child)) { child.forEach((c) => appendChild(parent, c)); return; }
  if (child instanceof Node) { parent.appendChild(child); return; }
  parent.appendChild(document.createTextNode(String(child)));
}

/**
 * @param {string} selector
 * @param {object|null} [props]
 * @param {...any} children
 * @returns {Element}
 */
export function h(selector, props = null, ...children) {
  const { tag, id, classes } = parseSelector(selector);
  const isSvg = SVG_TAGS.has(tag);
  const el = isSvg
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);

  if (id) el.id = id;
  if (classes.length) applyClass(el, classes.join(' '));

  if (props && (props instanceof Node || Array.isArray(props) || typeof props !== 'object')) {
    children.unshift(props);
    props = null;
  }

  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;

      if (key === 'class' || key === 'className') { applyClass(el, value); continue; }
      if (key === 'style' && typeof value === 'object') {
        Object.assign(el.style, value); continue;
      }
      if (key === 'dataset' && typeof value === 'object') {
        Object.entries(value).forEach(([k, v]) => { if (v !== null && v !== undefined) el.dataset[k] = v; });
        continue;
      }
      if (key === 'on' && typeof value === 'object') {
        Object.entries(value).forEach(([ev, fn]) => {
          if (Array.isArray(fn)) el.addEventListener(ev, fn[0], fn[1]);
          else if (typeof fn === 'function') el.addEventListener(ev, fn);
        });
        continue;
      }
      if (key === 'html') { el.innerHTML = value; continue; }
      if (key === 'ref' && typeof value === 'function') { value(el); continue; }
      if (key === 'value' && !isSvg && 'value' in el) { el.value = value; continue; }
      if (key === 'checked' && 'checked' in el) { el.checked = !!value; if (value) el.setAttribute('checked', ''); continue; }
      if (key === 'disabled' || key === 'hidden' || key === 'readonly' || key === 'required' || key === 'open') {
        if (value) el.setAttribute(key, '');
        else el.removeAttribute(key);
        if (key in el) el[key] = !!value;
        continue;
      }

      const propKey = key.startsWith('on') && key.length > 2 ? null : key;
      if (propKey && propKey in el && typeof value !== 'string') {
        try { el[propKey] = value; continue; } catch { /* fall through to attribute */ }
      }
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }

  children.forEach((c) => appendChild(el, c));
  return el;
}

/** Create an SVG element with attributes. */
export function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  children.flat().forEach((c) => {
    if (c === null || c === undefined || c === false) return;
    if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  });
  return el;
}

/** Remove every child of a node. */
export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** Replace the contents of a node. */
export function mount(node, ...children) {
  clear(node);
  children.flat().forEach((c) => appendChild(node, c));
  return node;
}

/** querySelector with a dev-time error instead of a silent null. */
export function $(sel, root = document) {
  const node = root.querySelector(sel);
  if (!node) throw new Error(`Elemen tidak ditemukan: ${sel}`);
  return node;
}

/** Safe querySelector returning null. */
export function $$(sel, root = document) {
  return Array.from(root.querySelectorAll(sel));
}

/** Focusable descendants, used by the modal focus trap. */
export function focusables(root) {
  return $$(
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    root,
  ).filter((n) => n.offsetParent !== null || n === document.activeElement);
}
