/*
 * Reactive regions: the live polling loop. The server renders each region ([data-live]) to HTML; the client
 * polls /api/live with the hash it shows per region, gets back only changed regions, and morphs them into
 * the DOM in place instead of reloading the page. Also owns the header "live updates" pill and the review
 * queue reaction (title count, toasts, browser notification). Publishes AIDLC_UI.live. Loaded after
 * settings.js, notify.js, morph.js and drawer.js.
 *
 * Hooks re-apply view state (filters, collapsed columns) after every update: pages push to `hooks`.
 */
(() => {
  const { settings } = AIDLC_UI;
  const { toast, notifyReview } = AIDLC_UI.notify;
  const { applyRegion } = AIDLC_UI.morph;
  const drawer = AIDLC_UI.drawer;
  const { LIVE_POLL_PAUSED } = settings;
  const LIVE_BACKOFF_MAX_MS = 12000;
  const LIVE_BACKOFF_MAX_DOUBLINGS = 3;
  // A background tab still polls, slowly: review notifications and the title count depend on it.
  const LIVE_HIDDEN_POLL_MS = 15000;
  // Poll interval from Settings (`livePoll`: 1500 | 3000 | 0 = paused).
  const liveInterval = () => settings.get().livePoll;
  const livePaused = () => liveInterval() === LIVE_POLL_PAUSED;
  // Page size for header notifications; the server owns the value (body data-notify-page).
  const NOTIFY_PAGE = Number(document.body.getAttribute("data-notify-page")) || 1;
  const live = { notify: NOTIFY_PAGE, timer: 0, inflight: null, again: false, failures: 0, reviews: null, reviewCount: null, hooks: [] };
  const liveQuery = () => {
    const params = new URLSearchParams();
    const task = document.body.getAttribute("data-task");
    if (task) params.set("task", task);
    const known = [];
    document.querySelectorAll("[data-live]").forEach((el) => {
      const name = el.getAttribute("data-live");
      if (name === AIDLC.LIVE_REGION.DRAWER && !(drawer.drawerOpen() && drawer.currentTask())) return;
      known.push(name + ":" + (el.getAttribute("data-live-hash") || ""));
    });
    if (drawer.drawerOpen() && drawer.currentTask()) params.set("drawer", drawer.currentTask());
    params.set("notify", String(live.notify));
    params.set("known", known.join(","));
    return params.toString();
  };
  // Header pill: hidden while live updates flow; "reconnecting…" while the server is
  // unreachable; "live updates paused" while Settings has polling off.
  const LIVE_STATUS = {
    [AIDLC.LIVE_STATE.RECONNECTING]: [
      "reconnecting…",
      "Live updates paused: the dashboard server is unreachable; retrying",
    ],
    [AIDLC.LIVE_STATE.PAUSED]: [
      "live updates paused",
      "Live updates are paused in Settings; actions still refresh the page",
    ],
  };
  const setLiveStatus = (state) => {
    const el = document.getElementById("live-status");
    if (!el) return;
    if (state === AIDLC.LIVE_STATE.OK) {
      el.hidden = true;
      return;
    }
    const [text, title] = LIVE_STATUS[state] || LIVE_STATUS[AIDLC.LIVE_STATE.RECONNECTING];
    [...el.childNodes].forEach((node) => {
      if (node.nodeType === 3) node.remove();
    });
    el.append(text);
    el.title = title;
    el.hidden = false;
  };
  const baseTitle = document.title.replace(/^\(\d+\) /, "");
  const onReviews = (reviews) => {
    if (!reviews) return;
    document.title = reviews.count ? "(" + reviews.count + ") " + baseTitle : baseTitle;
    const ids = new Set(reviews.items.map((item) => item.id));
    // The first poll only seeds the set: toast reviews that arrive while the page is open.
    const fresh = [];
    if (live.reviews) {
      for (const item of reviews.items) {
        if (!live.reviews.has(item.id)) {
          fresh.push(item);
          toast(
            "Review needed: " + item.title,
            AIDLC.TOAST_KIND.WARNING,
            item.gate + " · " + item.id,
            "/tasks/" + encodeURIComponent(item.id),
          );
        }
      }
    }
    if (live.reviewCount !== null && reviews.count > live.reviewCount) notifyReview(fresh.length ? fresh : reviews.items);
    live.reviews = ids;
    live.reviewCount = reviews.count;
  };
  const liveRefresh = async () => {
    if (live.inflight) {
      live.again = true;
      return live.inflight;
    }
    live.inflight = (async () => {
      try {
        const requestedDrawer = drawer.drawerOpen() ? drawer.currentTask() : "";
        const response = await fetch("/api/live?" + liveQuery(), { cache: "no-store" });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json();
        const changed = [];
        for (const [name, region] of Object.entries(data.regions || {})) {
          // A drawer answer for a task the user has since switched away from is stale.
          const staleDrawer = !drawer.drawerOpen() || drawer.currentTask() !== requestedDrawer || data.drawer !== drawer.currentTask();
          if (name === AIDLC.LIVE_REGION.DRAWER && staleDrawer) continue;
          if (applyRegion(name, region.html, region.hash)) changed.push(name);
        }
        if (changed.length) live.hooks.forEach((hook) => hook(changed));
        onReviews(data.reviews);
        live.failures = 0;
        setLiveStatus(livePaused() ? AIDLC.LIVE_STATE.PAUSED : AIDLC.LIVE_STATE.OK);
      } catch (error) {
        live.failures += 1;
        setLiveStatus(AIDLC.LIVE_STATE.RECONNECTING);
      } finally {
        live.inflight = null;
      }
    })();
    await live.inflight;
    if (live.again) {
      live.again = false;
      await liveRefresh();
    }
  };
  // Polls at the Settings interval (1.5s by default); backs off to 12s while the server
  // is unreachable; does not poll at all while paused (actions still call liveRefresh).
  const scheduleLive = () => {
    clearTimeout(live.timer);
    const interval = liveInterval();
    if (!interval) {
      setLiveStatus(AIDLC.LIVE_STATE.PAUSED);
      return;
    }
    const backoff = interval * 2 ** Math.min(live.failures, LIVE_BACKOFF_MAX_DOUBLINGS);
    const visibleDelay = live.failures ? Math.min(LIVE_BACKOFF_MAX_MS, backoff) : interval;
    const delay = document.hidden ? Math.max(visibleDelay, LIVE_HIDDEN_POLL_MS) : visibleDelay;
    live.timer = setTimeout(async () => {
      await liveRefresh();
      scheduleLive();
    }, delay);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) scheduleLive();
    else if (!livePaused()) liveRefresh().then(scheduleLive);
  });
  settings.onChange((next, changed) => {
    if (!changed.includes(AIDLC.SETTING_KEY.LIVE_POLL)) return;
    if (next.livePoll) {
      setLiveStatus(live.failures ? AIDLC.LIVE_STATE.RECONNECTING : AIDLC.LIVE_STATE.OK);
      liveRefresh().then(scheduleLive);
    } else scheduleLive();
  });
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, {
    live: { state: live, hooks: live.hooks, NOTIFY_PAGE, refresh: liveRefresh, schedule: scheduleLive },
  });
})();
