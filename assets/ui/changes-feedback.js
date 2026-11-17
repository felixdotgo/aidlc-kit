/*
 * Task changes page, line-anchored review feedback. While the task waits at a gate the server renders a
 * button on each commentable diff line's number and a sticky bar (`[data-feedback-bar]`); without the bar
 * this script does nothing. A note box opens under the clicked line; sending composes one
 * `path:line — note` line per note (removed-side lines as `path:-line`), ordered by file then line,
 * followed by the general note, and posts it as gate feedback to the existing endpoint. Publishes
 * AIDLC_UI.changesFeedback (the pure helpers). Loaded after http.js and notify.js.
 */
(() => {
  const FEEDBACK_URL = "/api/gate/feedback";
  const SEPARATOR = " — ";
  const REMOVED_PREFIX = "-";
  const encoder = new TextEncoder();

  const noteRef = (note) => note.path + ":" + (note.side === AIDLC.DIFF_SIDE.OLD ? REMOVED_PREFIX : "") + note.line;
  const sideRank = (note) => (note.side === AIDLC.DIFF_SIDE.OLD ? 0 : 1);
  const byPlace = (a, b) =>
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line || sideRank(a) - sideRank(b);
  /* Plain text: one line per non-empty note (newlines inside a note collapse), then the general note. */
  const compose = (notes, general) => {
    const lines = notes
      .map((note) => ({ ...note, text: String(note.text).replace(/\s*\n\s*/g, " ").trim() }))
      .filter((note) => note.text)
      .sort(byPlace)
      .map((note) => noteRef(note) + SEPARATOR + note.text);
    const extra = String(general || "").trim();
    return (extra ? lines.concat(lines.length ? ["", extra] : [extra]) : lines).join("\n");
  };
  const bodyBytes = (taskId, feedback) => encoder.encode(JSON.stringify({ taskId, feedback })).length;
  AIDLC_UI.changesFeedback = { compose, bodyBytes };

  const bar = document.querySelector("[data-feedback-bar]");
  if (!bar) return;
  const taskId = bar.getAttribute("data-task-id") || "";
  const limit = Number(bar.getAttribute("data-body-limit")) || AIDLC.UI_BODY_LIMIT_BYTES;
  const countEl = bar.querySelector("[data-feedback-count]");
  const generalEl = bar.querySelector("[data-feedback-general]");
  const statusEl = bar.querySelector("[data-feedback-status]");
  const sendEl = bar.querySelector("[data-feedback-send]");
  /* Open note boxes: key (item, side, line, path) -> { line element, box, textarea, path, line, side }. */
  const drafts = new Map();

  const collect = () =>
    Array.from(drafts.values()).map((draft) => ({
      path: draft.path, line: draft.line, side: draft.side, text: draft.field.value,
    }));
  const message = () => compose(collect(), generalEl ? generalEl.value : "");
  const noteCount = () => collect().filter((note) => note.text.trim()).length;
  const setStatus = (text, isError) => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle("is-error", Boolean(isError));
  };
  const refresh = () => {
    const count = noteCount();
    if (countEl) countEl.textContent = count === 1 ? "1 line note" : count + " line notes";
    if (sendEl) sendEl.disabled = !message();
  };

  const draftKey = (row) => {
    const item = row.closest("[data-change-item]");
    return [item ? item.getAttribute("data-change-item") : "", row.getAttribute("data-side"), row.getAttribute("data-line"), row.getAttribute("data-path")].join("\u0000");
  };
  const closeDraft = (key) => {
    const draft = drafts.get(key);
    if (!draft) return;
    draft.box.remove();
    drafts.delete(key);
    refresh();
  };
  const openDraft = (row) => {
    const key = draftKey(row);
    const existing = drafts.get(key);
    if (existing) {
      existing.field.focus();
      return;
    }
    const path = row.getAttribute("data-path");
    const line = Number(row.getAttribute("data-line"));
    const side = row.getAttribute("data-side");
    const box = document.createElement("div");
    box.className = "ad-diff-note-box";
    const field = document.createElement("textarea");
    field.className = "textarea is-small";
    field.rows = 2;
    field.setAttribute("data-diff-note-text", "");
    field.setAttribute("aria-label", "Note on " + noteRef({ path, line, side }));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button is-small";
    remove.textContent = "Remove";
    remove.setAttribute("data-diff-note-remove", "");
    remove.setAttribute("data-draft-key", key);
    box.append(field, remove);
    row.after(box);
    drafts.set(key, { box, field, path, line, side });
    field.focus();
    refresh();
  };

  const clearAll = () => {
    Array.from(drafts.keys()).forEach(closeDraft);
    if (generalEl) generalEl.value = "";
    refresh();
  };

  const send = () => {
    const feedback = message();
    if (!feedback) {
      setStatus("Write a note first.", true);
      return;
    }
    const bytes = bodyBytes(taskId, feedback);
    if (bytes > limit) {
      setStatus("Too long to send: " + bytes + " of " + limit + " bytes. Shorten or remove some notes.", true);
      return;
    }
    setStatus("", false);
    AIDLC_UI.notify.withLoading(sendEl, async () => {
      const res = await AIDLC_UI.http.post(FEEDBACK_URL, { taskId, feedback });
      if (res.status >= 200 && res.status < 300) {
        clearAll();
        AIDLC_UI.notify.toast(
          "Feedback sent — task stays at its gate",
          AIDLC.TOAST_KIND.SUCCESS,
          "The lead will revise the review artifact and re-present this gate.",
        );
        setStatus("Feedback sent.", false);
      } else {
        setStatus((res.body && res.body.error) || "Feedback failed (HTTP " + res.status + ")", true);
        AIDLC_UI.notify.failureToast(res, "Feedback failed");
      }
    });
  };

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!target || !target.closest) return;
    const open = target.closest("[data-diff-note]");
    if (open) {
      const row = open.closest("[data-line]");
      if (row) openDraft(row);
      return;
    }
    const remove = target.closest("[data-diff-note-remove]");
    if (remove) {
      closeDraft(remove.getAttribute("data-draft-key"));
      return;
    }
    if (target.closest("[data-feedback-send]")) send();
  });
  document.addEventListener("input", (event) => {
    const target = event.target;
    if (target && target.closest && (target.closest("[data-diff-note-text]") || target.closest("[data-feedback-general]"))) {
      setStatus("", false);
      refresh();
    }
  });
  refresh();
})();
