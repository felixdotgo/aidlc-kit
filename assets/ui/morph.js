/*
 * DOM morphing: patches a live region's children in place from server-rendered HTML, keyed by id / data-key.
 * Publishes AIDLC_UI.morph. Needs no other module.
 *
 * Morphing keeps focus, typed input, open <details>, and client state named in data-live-preserve;
 * [data-live-ignore] subtrees (the live log) are never touched.
 */
(() => {
  const keyOf = (node) => (node.nodeType === 1 ? node.id || node.getAttribute("data-key") || "" : "");
  const sameNode = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b);
  const preservedAttrs = (el) => {
    const names = (el.getAttribute("data-live-preserve") || "").split(/\s+/).filter(Boolean);
    if (el.tagName === "DETAILS") names.push("open");
    return names;
  };
  const syncAttrs = (from, to) => {
    const keep = preservedAttrs(from);
    for (const { name } of [...from.attributes]) {
      if (!keep.includes(name) && !to.hasAttribute(name)) from.removeAttribute(name);
    }
    for (const { name, value } of [...to.attributes]) {
      if (!keep.includes(name) && from.getAttribute(name) !== value) from.setAttribute(name, value);
    }
  };
  const morphNode = (from, to) => {
    if (from.nodeType === 3 || from.nodeType === 8) {
      if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
      return;
    }
    if (from.nodeType !== 1 || from.hasAttribute("data-live-ignore")) return;
    syncAttrs(from, to);
    // Form controls keep what the user typed or picked.
    if (from.tagName === "INPUT" || from.tagName === "TEXTAREA" || from.tagName === "SELECT") return;
    morphChildren(from, to);
  };
  const morphChildren = (from, to) => {
    const keyed = new Map();
    for (const child of from.children) {
      const key = keyOf(child);
      if (key) keyed.set(key, child);
    }
    let cursor = from.firstChild;
    for (const next of [...to.childNodes]) {
      const key = keyOf(next);
      let match = null;
      if (key) {
        const found = keyed.get(key);
        if (found && sameNode(found, next)) {
          match = found;
          keyed.delete(key);
        }
      } else if (cursor && !keyOf(cursor) && sameNode(cursor, next)) match = cursor;
      if (match) {
        if (match === cursor) cursor = cursor.nextSibling;
        else from.insertBefore(match, cursor);
        morphNode(match, next);
      } else from.insertBefore(next, cursor);
    }
    while (cursor) {
      const after = cursor.nextSibling;
      cursor.remove();
      cursor = after;
    }
  };
  const applyRegion = (name, html, hash) => {
    const el = document.querySelector("[data-live='" + name + "']");
    if (!el) return false;
    const template = document.createElement("template");
    template.innerHTML = html;
    morphChildren(el, template.content);
    el.setAttribute("data-live-hash", hash);
    return true;
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, { morph: { morphChildren, applyRegion } });
})();
