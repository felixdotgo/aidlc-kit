/*
 * New-task panel with its Markdown editor: toolbar actions, write/preview tabs, byte counter, draft
 * autosave and task creation. Publishes AIDLC_UI.editor. Loaded after http.js, notify.js, modal.js and
 * live.js.
 *
 * `init()` binds the panel once the DOM is ready. Toolbar actions edit the selection through insertText so
 * the browser's undo stack keeps working; setRangeText is the fallback.
 */
(() => {
  const { post } = AIDLC_UI.http;
  const { toast, failureToast, withLoading } = AIDLC_UI.notify;
  const { hideDrawer } = AIDLC_UI.modal;
  const liveRefresh = AIDLC_UI.live.refresh;
  const REQUIREMENT_LIMIT = AIDLC.UI_BODY_LIMIT_BYTES;
  const init = () => {
    const requirement = document.getElementById("new-task-requirement");
    const counter = document.getElementById("new-task-count");
    const startBtn = document.getElementById("new-task-submit");
    const preview = document.getElementById("new-task-preview");
    const titleField = document.getElementById("new-task-title-field");
    const DRAFT_KEY = AIDLC.STORAGE_KEY.NEW_TASK_DRAFT;
    const saveDraft = () => {
      try {
        if (requirement.value) localStorage.setItem(DRAFT_KEY, requirement.value);
        else localStorage.removeItem(DRAFT_KEY);
      } catch (error) {
        /* storage disabled */
      }
    };
    const updateCounter = () => {
      if (!requirement || !counter) return;
      const used = new TextEncoder().encode(requirement.value).length;
      counter.textContent = used + " / " + REQUIREMENT_LIMIT + " bytes";
      counter.classList.toggle("is-over", used > REQUIREMENT_LIMIT);
    };
    const replaceSelection = (text, selectFrom, selectTo) => {
      const start = requirement.selectionStart;
      requirement.focus();
      if (!document.execCommand || !document.execCommand("insertText", false, text)) {
        requirement.setRangeText(text, start, requirement.selectionEnd, "end");
      }
      if (selectFrom !== undefined) requirement.setSelectionRange(start + selectFrom, start + selectTo);
      requirement.dispatchEvent(new Event("input"));
    };
    const wrapSelection = (before, after, placeholder) => {
      const selected = requirement.value.slice(requirement.selectionStart, requirement.selectionEnd) || placeholder;
      replaceSelection(before + selected + after, before.length, before.length + selected.length);
    };
    const prefixLines = (prefix) => {
      const value = requirement.value;
      const from = value.lastIndexOf("\n", requirement.selectionStart - 1) + 1;
      let to = value.indexOf("\n", requirement.selectionEnd);
      if (to < 0) to = value.length;
      requirement.setSelectionRange(from, to);
      const lines = value
        .slice(from, to)
        .split("\n")
        .map((line, index) => (typeof prefix === "function" ? prefix(index) : prefix) + line);
      replaceSelection(lines.join("\n"));
    };
    const MARKDOWN_ACTIONS = {
      heading: () => prefixLines("## "),
      bold: () => wrapSelection("**", "**", "bold text"),
      italic: () => wrapSelection("_", "_", "italic text"),
      code: () => wrapSelection("`", "`", "code"),
      codeblock: () => wrapSelection("\n```\n", "\n```\n", "code"),
      ul: () => prefixLines("- "),
      ol: () => prefixLines((index) => index + 1 + ". "),
      quote: () => prefixLines("> "),
      link: () => {
        const selected = requirement.value.slice(requirement.selectionStart, requirement.selectionEnd) || "link text";
        replaceSelection("[" + selected + "](https://)", selected.length + 3, selected.length + 11);
      },
    };
    let previewRequest = 0;
    const setEditorTab = async (tab) => {
      if (!requirement || !preview) return;
      document.querySelectorAll("[data-editor-tab]").forEach((button) => {
        button.setAttribute("aria-selected", String(button.getAttribute("data-editor-tab") === tab));
      });
      const previewing = tab === "preview";
      requirement.hidden = previewing;
      preview.hidden = !previewing;
      document.querySelectorAll("[data-md]").forEach((button) => {
        button.disabled = previewing;
      });
      if (!previewing) {
        requirement.focus();
        return;
      }
      if (!requirement.value.trim()) {
        preview.innerHTML = "<p class='has-text-grey'>Nothing to preview yet.</p>";
        return;
      }
      preview.innerHTML = "<p class='has-text-grey'>Rendering…</p>";
      const request = ++previewRequest;
      let res;
      try {
        res = await post("/api/markdown", { markdown: requirement.value });
      } catch (error) {
        res = { status: 0, body: { error: "Preview failed: the dashboard server is unreachable" } };
      }
      if (request !== previewRequest || preview.hidden) return; // a newer preview or the Write tab won
      // The server renders with the same escaping renderer as task artifacts.
      if (res.status === 200 && typeof res.body.html === "string") preview.innerHTML = res.body.html;
      else {
        preview.textContent = "";
        const note = document.createElement("p");
        note.className = "has-text-danger";
        note.textContent = res.body.error || "Preview failed";
        preview.appendChild(note);
      }
    };
    document.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const action = target && target.closest("[data-md]");
      if (action && requirement && MARKDOWN_ACTIONS[action.getAttribute("data-md")]) {
        event.preventDefault();
        MARKDOWN_ACTIONS[action.getAttribute("data-md")]();
        return;
      }
      const tab = target && target.closest("[data-editor-tab]");
      if (tab) {
        event.preventDefault();
        setEditorTab(tab.getAttribute("data-editor-tab"));
      }
    });
    if (requirement) {
      try {
        const draft = localStorage.getItem(DRAFT_KEY);
        if (draft && !requirement.value) requirement.value = draft;
      } catch (error) {
        /* storage disabled */
      }
      requirement.addEventListener("input", () => {
        updateCounter();
        saveDraft();
      });
      requirement.addEventListener("keydown", (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        if (event.key === "Enter" && startBtn) {
          event.preventDefault();
          startBtn.click();
          return;
        }
        const shortcut = { b: "bold", i: "italic", k: "link" }[event.key.toLowerCase()];
        if (shortcut && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          MARKDOWN_ACTIONS[shortcut]();
        }
      });
      updateCounter();
    }
    if (startBtn) {
      startBtn.addEventListener("click", () => withLoading(startBtn, async () => {
        const value = requirement ? requirement.value : "";
        if (!value.trim()) {
          toast("Describe the requirement first", AIDLC.TOAST_KIND.WARNING);
          setEditorTab("write");
          return;
        }
        const title = titleField && typeof titleField.value === "string" ? titleField.value.trim() : "";
        const res = await post("/api/loop/start", { requirement: value, ...(title ? { title } : {}) });
        if (res.status >= 200 && res.status < 300) {
          const daemon = res.body.daemon || {};
          toast(
            "Task " + res.body.taskId + " created",
            AIDLC.TOAST_KIND.SUCCESS,
            daemon.started ? "Started the loop daemon (pid " + daemon.pid + ")" : "Picked up by the running daemon",
            "/tasks/" + encodeURIComponent(res.body.taskId),
          );
          hideDrawer(document.getElementById("new-task-drawer"));
          if (requirement) {
            requirement.value = "";
            updateCounter();
            saveDraft();
            setEditorTab("write");
          }
          if (titleField && typeof titleField.value === "string") titleField.value = "";
          await liveRefresh();
        } else failureToast(res, "Could not create the task");
      }));
    }
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, { editor: { init } });
})();
