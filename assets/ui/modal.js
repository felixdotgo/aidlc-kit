/*
 * Overlays: modal dialogs and side-panel (drawer) show/hide primitives with their exit animations, focus
 * handling and page scroll lock. Publishes AIDLC_UI.modal. Needs no other module.
 *
 * Overlay timings match the CSS transitions (dashboard.css "Overlays"). The dashboard animates regardless
 * of the OS reduced-motion setting, so these timers always run.
 */
(() => {
  const MODAL_CLOSE_MS = 160;
  const DRAWER_CLOSE_MS = 240;
  const DRAWER_FOCUS_DELAY_MS = 60;
  const MODAL_FOCUS_DELAY_MS = 30;
  const modalOpen = () => !!document.querySelector(".modal.is-active:not(.is-closing)");
  const openDrawers = () => [...document.querySelectorAll(".ad-drawer.is-open")];
  const topDrawer = () => {
    const list = openDrawers();
    return list.length ? list[list.length - 1] : null;
  };
  const anyDrawerOpen = () => openDrawers().length > 0;
  const releaseScroll = () => {
    if (!modalOpen() && !anyDrawerOpen()) document.documentElement.classList.remove("is-clipped");
  };
  // Side panels animate in: unhide, commit the off-screen state with a reflow, then add
  // is-open so the transform/opacity transitions actually run (adding it in the same
  // frame as unhiding skips the transition).
  const showDrawer = (el) => {
    if (!el || el.classList.contains("is-open")) return false;
    if (el.hidden) el._returnFocus = document.activeElement;
    clearTimeout(el._hideTimer);
    el.hidden = false;
    void el.offsetWidth;
    el.classList.add("is-open");
    document.documentElement.classList.add("is-clipped");
    const target = el.querySelector("[data-autofocus]") || el.querySelector(".ad-drawer-panel");
    if (target) setTimeout(() => target.focus(), DRAWER_FOCUS_DELAY_MS);
    return true;
  };
  // A drawer mid-close counts as closed, so a quick reopen re-adds is-open instead of
  // being hidden by the pending timer.
  const hideDrawer = (el) => {
    if (!el || el.hidden || !el.classList.contains("is-open")) return false;
    el.classList.remove("is-open");
    const finish = () => {
      if (!el.classList.contains("is-open")) el.hidden = true;
    };
    el._hideTimer = setTimeout(finish, DRAWER_CLOSE_MS);
    releaseScroll();
    const back = el._returnFocus;
    el._returnFocus = null;
    if (back && typeof back.focus === "function") back.focus();
    return true;
  };
  const openModal = (id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.classList.contains("ad-drawer")) {
      showDrawer(el);
      return;
    }
    clearTimeout(el._hideTimer);
    el.classList.remove("is-closing");
    el.classList.add("is-active");
    document.documentElement.classList.add("is-clipped");
    const focusable = el.querySelector("[data-autofocus]");
    if (focusable) setTimeout(() => focusable.focus(), MODAL_FOCUS_DELAY_MS);
  };
  const closeModalEl = (el) => {
    if (!el.classList.contains("is-active") || el.classList.contains("is-closing")) return;
    el.classList.add("is-closing");
    el._hideTimer = setTimeout(() => el.classList.remove("is-active", "is-closing"), MODAL_CLOSE_MS);
  };
  const closeModal = (id) => {
    const el = document.getElementById(id);
    if (el) closeModalEl(el);
    releaseScroll();
  };
  const closeAllModals = () => {
    document.querySelectorAll(".modal").forEach(closeModalEl);
    releaseScroll();
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, {
    modal: { modalOpen, openDrawers, topDrawer, anyDrawerOpen, showDrawer, hideDrawer, openModal, closeModal, closeAllModals },
  });
})();
