/*
 * Copy to clipboard ([data-copy]): task ids on the detail page and side panel. Publishes AIDLC_UI.clipboard.
 * Loaded after notify.js (reports the outcome with a toast).
 */
(() => {
  const { toast } = AIDLC_UI.notify;
  const COPIED_FLASH_MS = 1200;
  const copy = async (text, button) => {
    if (!text) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (error) {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        copied = document.execCommand("copy");
      } catch (fallbackError) {
        copied = false;
      }
      area.remove();
    }
    if (!copied) {
      toast("Could not copy", AIDLC.TOAST_KIND.WARNING, text);
      return;
    }
    toast("Copied " + text, AIDLC.TOAST_KIND.SUCCESS);
    if (button) {
      button.classList.add("is-copied");
      setTimeout(() => button.classList.remove("is-copied"), COPIED_FLASH_MS);
    }
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, { clipboard: { copy } });
})();
