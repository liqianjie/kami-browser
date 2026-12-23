// Page-side expressions used by the MCP tools. Inputs are embedded with JSON.stringify,
// so model-supplied text never becomes page code. Each script starts with a marker comment
// that identifies it in logs and test doubles.

export const SNAPSHOT_LIMITS = { elements: 200, text: 6000, name: 80 };

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
  '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]', '[role=menuitem]',
  '[role=option]', '[role=switch]', '[role=textbox]', '[role=combobox]', '[contenteditable=""]', '[contenteditable=true]',
].join(',');

// Shared helpers injected into scripts that resolve or describe elements.
const HELPERS = `
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const describe = (el) => (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.getAttribute('placeholder') ||
    el.getAttribute('alt') || el.getAttribute('title') || el.innerText || (el.type === 'password' ? '' : el.value) || '')
    .trim().replace(/\\s+/g, ' ').slice(0, ${SNAPSHOT_LIMITS.name});
  const roleOf = (el) => el.getAttribute('role') || ({ A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' })[el.tagName] ||
    (el.tagName === 'INPUT' ? ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', range: 'slider' })[el.type] || 'textbox' :
    el.isContentEditable ? 'textbox' : 'generic');
`;

export function snapshotScript({ maxElements = SNAPSHOT_LIMITS.elements, maxText = SNAPSHOT_LIMITS.text } = {}) {
  return `/*kami:snapshot*/(() => {
  ${HELPERS}
  const path = (el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
      if (e.id && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1) { parts.unshift('#' + CSS.escape(e.id)); break; }
      let i = 1; for (let s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) i++;
      parts.unshift(e.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
    }
    return parts.join(' > ');
  };
  const all = [...document.querySelectorAll(${JSON.stringify(INTERACTIVE)})].filter(visible);
  const elements = all.slice(0, ${Number(maxElements)}).map((el) => ({
    role: roleOf(el), name: describe(el), selector: path(el),
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
    checked: (el.type === 'checkbox' || el.type === 'radio') ? !!el.checked : undefined,
    value: (el.tagName === 'INPUT' && el.type !== 'password') || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ? String(el.value).slice(0, 80) : undefined,
  }));
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n');
  return { url: location.href, title: document.title, documentEpoch: String(performance.timeOrigin),
    elements, totalElements: all.length, text: text.slice(0, ${Number(maxText)}), textTruncated: text.length > ${Number(maxText)} };
})()`;
}

// Resolve a ref recorded by a snapshot; fails as stale when the document or element changed.
export function resolveScript({ selector, role, name, documentEpoch }, { scroll = true } = {}) {
  return `/*kami:resolve*/(() => {
  ${HELPERS}
  if (String(performance.timeOrigin) !== ${JSON.stringify(documentEpoch)}) return { stale: 'The page navigated since the snapshot.' };
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el || roleOf(el) !== ${JSON.stringify(role)} || describe(el) !== ${JSON.stringify(name)}) return { stale: 'The element changed since the snapshot.' };
  ${scroll ? "el.scrollIntoView({ block: 'center', inline: 'center' });" : ''}
  const r = el.getBoundingClientRect();
  if (!visible(el)) return { error: 'The element is not visible.' };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { error: 'The element is disabled.' };
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  if (!hit || !(el === hit || el.contains(hit))) return { error: 'The element is covered by another element.' };
  return { x, y };
})()`;
}

// Focus an editable ref and select its contents so typing replaces them.
export function focusScript(ref) {
  return `/*kami:focus*/(() => {
  ${HELPERS}
  if (String(performance.timeOrigin) !== ${JSON.stringify(ref.documentEpoch)}) return { stale: 'The page navigated since the snapshot.' };
  const el = document.querySelector(${JSON.stringify(ref.selector)});
  if (!el || roleOf(el) !== ${JSON.stringify(ref.role)} || describe(el) !== ${JSON.stringify(ref.name)}) return { stale: 'The element changed since the snapshot.' };
  if (el.disabled || el.readOnly) return { error: 'The field is not editable.' };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (typeof el.select === 'function') el.select();
  else if (el.isContentEditable) { const range = document.createRange(); range.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(range); }
  else return { error: 'The element does not accept text.' };
  return { ok: document.activeElement === el };
})()`;
}

export function scrollScript({ direction, amount }) {
  const delta = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] }[direction];
  return `/*kami:scroll*/(() => {
  const step = ${Number(amount)} * window.innerHeight * 0.8;
  window.scrollBy(${delta[0]} * step, ${delta[1]} * step);
  return { x: Math.round(scrollX), y: Math.round(scrollY), maxY: Math.max(0, document.documentElement.scrollHeight - innerHeight) };
})()`;
}

// True when the requested condition holds; used by page_wait polling.
export function conditionScript({ text, selector, urlIncludes }) {
  return `/*kami:condition*/(() => {
  ${text != null ? `if (!(document.body && document.body.innerText.includes(${JSON.stringify(text)}))) return false;` : ''}
  ${selector != null ? `if (!document.querySelector(${JSON.stringify(selector)})) return false;` : ''}
  ${urlIncludes != null ? `if (!location.href.includes(${JSON.stringify(urlIncludes)})) return false;` : ''}
  return true;
})()`;
}

export function textScript({ maxText = 20000 } = {}) {
  return `/*kami:text*/(() => { const t = (document.body ? document.body.innerText : '');
  return { url: location.href, title: document.title, text: t.slice(0, ${Number(maxText)}), truncated: t.length > ${Number(maxText)} }; })()`;
}

// Humanized input: locate a ref without scrolling or focusing it. Returns a point inside
// the element (first candidate offset that hit-tests to it, else the centre), or the
// distance to scroll when it is outside the viewport. `offsets` are fractions of the box.
export function locateScript({ selector, role, name, documentEpoch }, offsets = [], { editable = false, settle = false } = {}) {
  return `/*kami:locate*/(async () => {
  ${HELPERS}
  if (String(performance.timeOrigin) !== ${JSON.stringify(documentEpoch)}) return { stale: 'The page navigated since the snapshot.' };
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el || roleOf(el) !== ${JSON.stringify(role)} || describe(el) !== ${JSON.stringify(name)}) return { stale: 'The element changed since the snapshot.' };
  if (!visible(el)) return { error: 'The element is not visible.' };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { error: 'The element is disabled.' };
  ${editable ? `if (el.readOnly || !(typeof el.select === 'function' || el.isContentEditable)) return { error: 'The field is not editable.', notEditable: true };` : ''}
  const viewport = { width: innerWidth, height: innerHeight };
  ${settle ? `// Compare the box across two rendered frames: still scrolling or animating?
  const r0 = el.getBoundingClientRect();
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  if (!el.isConnected) return { stale: 'The element changed since the snapshot.' };
  const r1 = el.getBoundingClientRect();
  if (Math.abs(r1.x - r0.x) > 1 || Math.abs(r1.y - r0.y) > 1) return { moving: true, viewport };` : ''}
  const r = el.getBoundingClientRect();
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  // Off screen only when the centre is outside the viewport; candidates are hit-tested.
  if (cy < 0 || cy > innerHeight || cx < 0 || cx > innerWidth) {
    return { offscreen: true, dx: cx < 0 || cx > innerWidth ? Math.round(cx - innerWidth / 2) : 0, dy: Math.round(cy - innerHeight / 2), viewport };
  }
  const hits = (x, y) => { const hit = document.elementFromPoint(x, y); return !!hit && (el === hit || el.contains(hit)); };
  const box = [Math.round(r.x), Math.round(r.y)];
  for (const { fx, fy } of ${JSON.stringify(offsets)}) {
    const x = r.x + r.width * fx, y = r.y + r.height * fy;
    if (x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight && hits(x, y)) return { x, y, box, viewport };
  }
  if (!hits(cx, cy)) return { error: 'The element is covered by another element.' };
  return { x: cx, y: cy, box, viewport };
})()`;
}

// After a humanized click on a field: make sure it has focus (the click may land on an
// overlay label) and report whether it already holds text.
// Some pages swap a field for a richer one when it is clicked (Wikipedia's search box);
// focus then sits on the replacement. Follow it when it is editable and carries the same
// accessible name, as a person would keep typing into the box under the cursor.
export function focusStateScript({ selector, documentEpoch, name }) {
  return `/*kami:focusState*/(() => {
  ${HELPERS}
  if (String(performance.timeOrigin) !== ${JSON.stringify(documentEpoch)}) return { stale: 'The page navigated since the snapshot.' };
  let el = document.querySelector(${JSON.stringify(selector)});
  const a = document.activeElement;
  const editable = (e) => !!e && (e.isContentEditable || (/^(INPUT|TEXTAREA)$/.test(e.tagName) && !e.disabled && !e.readOnly));
  if (a !== el && editable(a) && describe(a) === ${JSON.stringify(name ?? '')} && (!el || !el.isConnected || !visible(el))) el = a;
  if (!el) return { stale: 'The element changed since the snapshot.' };
  const has = () => document.activeElement === el || (el.isContentEditable && el.contains(document.activeElement));
  let focusedByScript = false;
  if (!has()) { el.focus(); focusedByScript = true; }
  const value = typeof el.value === 'string' ? el.value : el.textContent || '';
  return { ok: has(), focusedByScript, empty: value.length === 0 };
})()`;
}

// After keyboard select-all: check that the whole value is selected, selecting it
// programmatically only if the shortcut did not.
export function ensureSelectedScript({ selector }) {
  return `/*kami:ensureSelected*/(() => {
  // focusState has put focus on the field (or on the replacement the page swapped in).
  const a = document.activeElement;
  const el = a && a !== document.body && (a.isContentEditable || typeof a.select === 'function') ? a : document.querySelector(${JSON.stringify(selector)});
  if (!el) return { ok: false };
  if (typeof el.select === 'function' && typeof el.value === 'string') {
    let all = false;
    try { all = el.selectionStart === 0 && el.selectionEnd === el.value.length; } catch { all = false; }
    if (!all) el.select();
    return { ok: true, bySelectAll: all };
  }
  const s = getSelection();
  const all = s && s.rangeCount > 0 && s.toString() === el.innerText;
  if (!all) { const range = document.createRange(); range.selectNodeContents(el); s.removeAllRanges(); s.addRange(range); }
  return { ok: true, bySelectAll: !!all };
})()`;
}

// Whether the task page has a committed document past 'loading' (the broker answers
// PAGE_NOT_READY before the first commit). `document` (timeOrigin) is unique per document.
export function readyScript() {
  return `/*kami:ready*/(() => ({ readyState: document.readyState, url: location.href, document: performance.timeOrigin }))()`;
}

export function viewportScript() {
  return `/*kami:viewport*/(() => ({ x: Math.round(scrollX), y: Math.round(scrollY),
  maxY: Math.max(0, document.documentElement.scrollHeight - innerHeight), width: innerWidth, height: innerHeight }))()`;
}

// Right before pressing: is the ref still under the cursor?
export function hitScript({ selector, documentEpoch }, { x, y }) {
  return `/*kami:hit*/(() => {
  if (String(performance.timeOrigin) !== ${JSON.stringify(documentEpoch)}) return { stale: 'The page navigated since the snapshot.' };
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return { stale: 'The element changed since the snapshot.' };
  const hit = document.elementFromPoint(${Number(x)}, ${Number(y)});
  return { hit: !!hit && (el === hit || el.contains(hit)) };
})()`;
}
