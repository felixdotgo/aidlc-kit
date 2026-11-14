/*
 * Notifications: in-page toasts (with the request-failure and button-loading helpers built on them),
 * browser notifications for tasks waiting for review, and the header bell dropdown. Publishes
 * AIDLC_UI.notify. Loaded after settings.js.
 *
 * Client-built text (toasts) uses textContent; HTML only ever comes from the server's own escaping renderers.
 */
(() => {
  const { settings } = AIDLC_UI;
  const TOAST_DISMISS_MS = 220;
  const TOAST_DANGER_MS = 9000;
  const TOAST_LINK_MS = 8000;
  const TOAST_DEFAULT_MS = 4500;
  // Toasts; an optional same-origin href turns the message into a link.
  const toast = (message, kind = AIDLC.TOAST_KIND.INFO, detail = "", href = "") => {
    const stack = document.getElementById("toasts");
    if (!stack) return;
    const icons = {
      [AIDLC.TOAST_KIND.SUCCESS]: "✓",
      [AIDLC.TOAST_KIND.DANGER]: "!",
      [AIDLC.TOAST_KIND.WARNING]: "!",
      [AIDLC.TOAST_KIND.INFO]: "i",
    };
    const item = document.createElement("div");
    item.className = "ad-toast is-" + kind;
    item.setAttribute("role", kind === AIDLC.TOAST_KIND.DANGER ? "alert" : "status");
    const icon = document.createElement("span");
    icon.className = "ad-toast-icon";
    icon.textContent = icons[kind] || "i";
    const body = document.createElement("div");
    body.className = "ad-toast-body";
    if (href && href.startsWith("/")) {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = message;
      body.appendChild(link);
    } else body.textContent = message;
    if (detail) {
      const small = document.createElement("small");
      small.textContent = detail;
      body.appendChild(small);
    }
    const close = document.createElement("button");
    close.className = "ad-toast-close";
    close.setAttribute("aria-label", "dismiss");
    close.textContent = "×";
    const dismiss = () => {
      item.classList.add("is-leaving");
      setTimeout(() => item.remove(), TOAST_DISMISS_MS);
    };
    close.addEventListener("click", dismiss);
    item.append(icon, body, close);
    stack.appendChild(item);
    setTimeout(dismiss, kind === AIDLC.TOAST_KIND.DANGER ? TOAST_DANGER_MS : href ? TOAST_LINK_MS : TOAST_DEFAULT_MS);
  };
  const failureToast = (res, fallback) => {
    const message = (res.body && res.body.error) || fallback;
    const detail = res.status === 403
      ? "The dashboard refused the request (HTTP 403): open it at the address printed by aidlc-kit ui."
      : "HTTP " + res.status;
    toast(message, AIDLC.TOAST_KIND.DANGER, detail);
  };
  const withLoading = async (button, work) => {
    if (button) {
      button.classList.add("is-loading");
      button.disabled = true;
    }
    try {
      return await work();
    } catch (error) {
      toast("Request failed", AIDLC.TOAST_KIND.DANGER, String((error && error.message) || error));
      return undefined;
    } finally {
      if (button) {
        button.classList.remove("is-loading");
        button.disabled = false;
      }
    }
  };

  /* Browser notifications (Settings → notify): one when the number of tasks waiting for
   * review grows; clicking it brings this window back. `tag` collapses duplicates from
   * other open tabs. */
  const notificationsSupported = () => typeof Notification === "function";
  const notificationState = () => (!notificationsSupported() ? "unsupported" : Notification.permission);
  const requestNotifications = () => {
    if (!notificationsSupported() || Notification.permission !== "default") return Promise.resolve(notificationState());
    try {
      return Promise.resolve(Notification.requestPermission()).then(() => notificationState(), () => notificationState());
    } catch (error) {
      return Promise.resolve(notificationState());
    }
  };
  const notifyReview = (items) => {
    if (!settings.get().notify || notificationState() !== "granted") return;
    try {
      const first = items[0];
      const body = items.length === 1 && first
        ? first.title + " · " + first.gate
        : items.length + " tasks are waiting for your review";
      const note = new Notification("Task waiting for your review", { body, tag: "aidlc-review" });
      note.onclick = () => {
        window.focus();
        if (first && items.length === 1) location.href = "/tasks/" + encodeURIComponent(first.id);
        note.close();
      };
    } catch (error) {
      /* notifications unavailable in this context */
    }
  };
  settings.onChange((next, changed) => {
    if (changed.includes(AIDLC.SETTING_KEY.NOTIFY) && next.notify) requestNotifications();
  });

  // Header notifications: the bell toggles a dropdown of tasks waiting at a gate;
  // each item is a plain link to the task detail page.
  const notifyToggle = () => document.getElementById("notify-toggle");
  const notifyOpen = () => {
    const panel = document.getElementById("notify-panel");
    return !!panel && !panel.hidden;
  };
  const setNotify = (open, options = {}) => {
    const button = notifyToggle();
    const panel = document.getElementById("notify-panel");
    if (!button || !panel) return;
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      const first = panel.querySelector("a[href]");
      if (first && options.focus) first.focus();
    } else if (options.restore) button.focus();
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, {
    notify: {
      toast, failureToast, withLoading, notificationState, requestNotifications, notifyReview, notifyOpen, setNotify,
    },
  });
})();
