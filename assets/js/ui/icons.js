/**
 * Inline SVG icon set used by the inventory UI.
 *
 * Icons are decorative (`aria-hidden`); the accessible name always comes from
 * the surrounding button or label.
 */

import { s } from './dom.js';

const PATHS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  edit: '<path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="M14.5 6.5l3 3"/>',
  trash: '<path d="M4 7h16"/><path d="M9.5 7V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v2"/><path d="M6.5 7l.9 12a2 2 0 0 0 2 1.9h5.2a2 2 0 0 0 2-1.9L17.5 7"/><path d="M10.5 11v6M13.5 11v6"/>',
  warning: '<path d="M12 4.2L21 19.5H3z"/><path d="M12 10v4.2"/><path d="M12 17.2v.2" stroke-linecap="round"/>',
  error: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5"/><path d="M12 16.2v.2" stroke-linecap="round"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  download: '<path d="M12 4v10"/><path d="M8 11l4 4 4-4"/><path d="M5 19h14"/>',
  upload: '<path d="M12 15V5"/><path d="M8 9l4-4 4 4"/><path d="M5 19h14"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 5v4h4"/><path d="M12 8v4l3 2"/>',
  spark: '<path d="M12 3.5l2.2 5.6 5.8.4-4.4 3.7 1.4 5.6L12 15.6 7 18.8l1.4-5.6L4 9.5l5.8-.4z"/>',
};

/**
 * @param {string} name key of `PATHS`
 * @param {{size?: number, title?: string, cls?: string}} [opts]
 * @returns {SVGElement}
 */
export function icon(name, opts = {}) {
  const { size = 18, title = '', cls = '' } = opts;
  const body = PATHS[name];
  const attrs = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    class: cls,
  };
  if (title) {
    attrs.role = 'img';
    const node = s('svg', attrs, s('title', {}, title));
    if (body) node.innerHTML = body;
    return node;
  }
  attrs['aria-hidden'] = 'true';
  const node = s('svg', attrs);
  if (body) node.innerHTML = body;
  return node;
}
