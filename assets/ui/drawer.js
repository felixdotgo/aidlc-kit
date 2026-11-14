/*
 * Task side panel (drawer): slides in from the right, mirrors ?task=<id> in the URL so refresh/share
 * reopens it and Back closes it. Publishes AIDLC_UI.drawer. Loaded after modal.js and morph.js.
 *
 * Only the newest fetch may write the body when the user switches tasks quickly; live updates then morph it
 * like any other region.
 */
(() => {
  const { showDrawer, hideDrawer } = AIDLC_UI.modal;
  const { morphChildren } = AIDLC_UI.morph;
  let drawerTask = "";
  let drawerRequest = 0;
  const drawerEl = () => document.getElementById("task-drawer");
  const drawerOpen = () => {
    const el = drawerEl();
    return !!el && el.classList.contains("is-open");
  };
  const drawerTaskFromUrl = () => new URLSearchParams(location.search).get("task");
  const openTaskDrawer = async (id, options = {}) => {
    const el = drawerEl();
    if (!el || !id) return;
    const body = document.getElementById("task-drawer-body");
    const title = document.getElementById("task-drawer-title");
    const link = document.getElementById("task-drawer-open");
    if (title) {
      const code = title.querySelector("code");
      if (code) code.textContent = id;
      else title.textContent = id;
      title.setAttribute("data-copy", id);
    }
    if (link) link.href = "/tasks/" + encodeURIComponent(id);
    showDrawer(el);
    if (options.push !== false && drawerTaskFromUrl() !== id) history.pushState({ task: id }, "", "?task=" + encodeURIComponent(id));
    const request = ++drawerRequest;
    const switching = drawerTask !== id;
    drawerTask = id;
    if (body && switching) {
      body.innerHTML = "<p class='has-text-grey'>Loading…</p>";
      body.setAttribute("data-live-hash", "");
    }
    let html;
    try {
      const response = await fetch("/partial/tasks/" + encodeURIComponent(id));
      html = response.ok ? await response.text() : "<p class='has-text-danger'>Failed to load task detail.</p>";
    } catch (error) {
      html = "<p class='has-text-danger'>Failed to load task detail.</p>";
    }
    if (request === drawerRequest && body) {
      if (switching) {
        body.innerHTML = html;
        body.scrollTop = 0;
      } else {
        const template = document.createElement("template");
        template.innerHTML = html;
        morphChildren(body, template.content);
      }
      body.setAttribute("data-live-hash", "");
    }
  };
  const closeTaskDrawer = (options = {}) => {
    const el = drawerEl();
    if (!el || el.hidden) return;
    drawerRequest += 1;
    hideDrawer(el);
    // Replace (not push) the ?task entry so Back after closing does not reopen it.
    if (options.push !== false && drawerTaskFromUrl()) history.replaceState({}, "", location.pathname);
  };
  const closeDrawerEl = (el) => {
    if (el && el === drawerEl()) closeTaskDrawer();
    else hideDrawer(el);
  };
  window.addEventListener("popstate", () => {
    const id = drawerTaskFromUrl();
    if (id) openTaskDrawer(id, { push: false });
    else closeTaskDrawer({ push: false });
  });
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, {
    drawer: { drawerEl, drawerOpen, drawerTaskFromUrl, openTaskDrawer, closeTaskDrawer, closeDrawerEl, currentTask: () => drawerTask },
  });
})();
