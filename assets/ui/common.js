/*
 * Page shell bootstrap, loaded after every shared module (see the dependency table in src/ui/assets.ts):
 * the delegated handlers shared by all pages (cards, copy, header bell, resume, modal close), keyboard
 * shortcuts, and DOM-ready initialisation of the settings dialog, the new-task panel, the task drawer and
 * the live polling loop. It declares nothing global and publishes no namespace.
 */
(() => {
  const { settings, modal, drawer, live } = AIDLC_UI;
  const { post } = AIDLC_UI.http;
  const { toast, failureToast, withLoading, notifyOpen, setNotify } = AIDLC_UI.notify;
  const { modalOpen, anyDrawerOpen, topDrawer, openModal, closeAllModals } = modal;
  const { openTaskDrawer, closeDrawerEl, drawerEl, drawerTaskFromUrl } = drawer;
  const liveRefresh = live.refresh;
  const isTyping = (target) => !!target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

  /* ---- Cards: the whole kanban card / list row opens its task. Plain click → side
   * panel, or the task page when Settings → Board says so; ctrl/cmd-click or
   * middle-click → full page in a new tab; shift-click → full page in this tab. ---- */
  const openCard = (card, event) => {
    const href = card.getAttribute("data-card-href");
    if (!href) return;
    if (event.ctrlKey || event.metaKey || event.button === 1) {
      window.open(href, "_blank", "noopener");
      return;
    }
    if (event.shiftKey || settings.get().openCards === AIDLC.OPEN_CARDS.PAGE) {
      location.href = href;
      return;
    }
    openTaskDrawer(card.getAttribute("data-task-id"));
  };
  // Middle-click: links handle it natively; elsewhere on a card open a new tab, and
  // suppress the autoscroll cursor that middle mousedown would start.
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 1 || !(event.target instanceof Element)) return;
    if (event.target.closest("[data-card-href]") && !event.target.closest("a")) event.preventDefault();
  });
  document.addEventListener("auxclick", (event) => {
    if (event.button !== 1 || !(event.target instanceof Element)) return;
    const card = event.target.closest("[data-card-href]");
    if (card && !event.target.closest("a, button")) {
      event.preventDefault();
      openCard(card, event);
    }
  });

  /* ---- Delegated events: controls inside live regions are re-rendered, so no
   * handler is bound to an individual element. ---- */
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (notifyOpen() && !target.closest("[data-notify]")) setNotify(false);
    const bell = target.closest("#notify-toggle");
    if (bell) {
      setNotify(!notifyOpen(), { focus: event.detail === 0 });
      return;
    }
    if (target.closest("[data-notify-more]")) {
      live.state.notify += live.NOTIFY_PAGE;
      liveRefresh();
      return;
    }
    const copy = target.closest("[data-copy]");
    if (copy) {
      event.preventDefault();
      AIDLC_UI.clipboard.copy(copy.getAttribute("data-copy") || "", copy);
      return;
    }
    const opener = target.closest("[data-open]");
    if (opener) {
      const id = opener.getAttribute("data-open");
      if (id === "settings-modal") AIDLC_UI.settingsDialog.fill(settings.get());
      openModal(id);
      return;
    }
    if (target.closest("[data-close]")) {
      closeAllModals();
      return;
    }
    const drawerClose = target.closest("[data-drawer-close]");
    if (drawerClose) {
      closeDrawerEl(drawerClose.closest(".ad-drawer"));
      return;
    }
    const taskLink = target.closest("[data-task-link]");
    const card = target.closest("[data-card-href]");
    if (taskLink) {
      if (event.button !== 0 || event.altKey) return;
      // Inside a card the link follows the card rules (shift = this tab); elsewhere
      // modifier clicks keep the browser's own behaviour.
      if (card && (event.shiftKey || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        openCard(card, event);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      openTaskDrawer(taskLink.getAttribute("data-task-link"));
      return;
    }
    if (card && !target.closest("a, button, input, select, textarea, summary, label") && !String(window.getSelection() || "")) {
      openCard(card, event);
      return;
    }
    const resume = target.closest("[data-resume]");
    if (resume) {
      event.preventDefault();
      const taskId = resume.getAttribute("data-resume");
      withLoading(resume, async () => {
        const res = await post("/api/loop/resume", { taskId });
        if (res.status >= 200 && res.status < 300) {
          toast("Resumed " + taskId, AIDLC.TOAST_KIND.SUCCESS, "The daemon will pick it up on its next poll");
          await liveRefresh();
        } else failureToast(res, "Could not resume " + taskId);
      });
    }
  });

  // Tab inside an open side panel cycles through that panel's focusable controls.
  const trapDrawerFocus = (event) => {
    const panel = topDrawer().querySelector(".ad-drawer-panel");
    const selector = "a[href], button:not([disabled]), input, select, textarea, summary, [tabindex]:not([tabindex='-1'])";
    const focusable = [...panel.querySelectorAll(selector)].filter((node) => node.offsetParent !== null);
    if (!focusable.length) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const onKeydown = (event) => {
    if (event.key === "Escape") {
      if (notifyOpen()) setNotify(false, { restore: true });
      else if (modalOpen()) closeAllModals();
      else closeDrawerEl(topDrawer());
      return;
    }
    if (event.key === "Tab" && anyDrawerOpen() && !modalOpen()) {
      trapDrawerFocus(event);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target) || modalOpen() || anyDrawerOpen()) return;
    if (event.key === "n" && document.getElementById("new-task-drawer")) {
      event.preventDefault();
      openModal("new-task-drawer");
    } else if (event.key === "/") {
      const search = document.getElementById("task-search");
      if (search) {
        event.preventDefault();
        search.focus();
        search.select();
      }
    }
  };

  document.addEventListener("DOMContentLoaded", () => {
    AIDLC_UI.settingsDialog.init();
    document.addEventListener("keydown", onKeydown);
    AIDLC_UI.editor.init();
    const initialTask = drawerTaskFromUrl();
    if (initialTask && drawerEl()) openTaskDrawer(initialTask, { push: false });
    liveRefresh().then(live.schedule);
  });
})();
