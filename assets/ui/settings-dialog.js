/*
 * Settings dialog: the form mirrors the settings store; Save applies at once, Reset restores the defaults,
 * the theme radios preview immediately. Publishes AIDLC_UI.settingsDialog. Loaded after settings.js, notify.js
 * and modal.js.
 */
(() => {
  const { settings, modal } = AIDLC_UI;
  const { toast, notificationState, requestNotifications } = AIDLC_UI.notify;
  const settingsControl = (key) => document.getElementById("settings-" + key);
  const NOTIFY_STATE_TEXT = {
    granted: "Notifications are allowed in this browser.",
    denied: "Notifications are blocked by the browser; allow them for this site in its settings.",
    default: "The browser will ask for permission when you save.",
    unsupported: "This browser does not offer notifications here (some need HTTPS or localhost).",
  };
  const renderNotifyState = () => {
    const el = document.getElementById("settings-notify-state");
    const box = settingsControl("notify");
    if (!el) return;
    const state = notificationState();
    el.textContent = box && !box.checked ? "" : NOTIFY_STATE_TEXT[state] || "";
    el.classList.toggle("is-danger", state === "denied" && !!box && box.checked);
  };
  const fillSettingsForm = (values) => {
    if (!document.getElementById("settings-form")) return;
    for (const key of Object.keys(settings.defaults())) {
      if (key === AIDLC.SETTING_KEY.THEME) {
        const radio = document.getElementById("settings-theme-" + values.theme);
        if (radio) radio.checked = true;
        continue;
      }
      const el = settingsControl(key);
      if (!el) continue;
      if (el.type === "checkbox") el.checked = values[key] === true;
      else el.value = String(values[key]);
    }
    renderNotifyState();
  };
  const readSettingsForm = () => {
    const values = {};
    const defaults = settings.defaults();
    const theme = document.querySelector("input[name='settings-theme']:checked");
    if (theme) values.theme = theme.value;
    for (const key of Object.keys(defaults)) {
      if (key === AIDLC.SETTING_KEY.THEME) continue;
      const el = settingsControl(key);
      if (!el) continue;
      if (el.type === "checkbox") values[key] = el.checked;
      else values[key] = typeof defaults[key] === "number" ? Number(el.value) : el.value;
    }
    return values;
  };
  // Wires the dialog controls; called once the DOM is ready.
  const init = () => {
    const settingsSave = document.getElementById("settings-save");
    if (settingsSave) {
      settingsSave.addEventListener("click", () => {
        const values = readSettingsForm();
        settings.set(values);
        // Permission prompts need a user gesture: ask here, then report the outcome.
        const asked = values.notify ? requestNotifications() : Promise.resolve(notificationState());
        asked.then((state) => {
          renderNotifyState();
          if (values.notify && state === "denied") {
            toast(
              "Notifications are blocked by the browser",
              AIDLC.TOAST_KIND.WARNING,
              "Allow them for this site in the browser's settings; the other settings were saved.",
            );
          }
        });
        modal.closeModal("settings-modal");
        toast("Settings saved", AIDLC.TOAST_KIND.SUCCESS);
      });
    }
    const settingsReset = document.getElementById("settings-reset");
    if (settingsReset) {
      settingsReset.addEventListener("click", () => {
        fillSettingsForm(settings.reset());
        toast("Settings reset to defaults", AIDLC.TOAST_KIND.INFO);
      });
    }
    const notifyBox = settingsControl("notify");
    if (notifyBox) notifyBox.addEventListener("change", renderNotifyState);
    // The theme radios preview immediately; closing without Save restores the saved value.
    document.querySelectorAll("input[name='settings-theme']").forEach((radio) => {
      radio.addEventListener("change", () => settings.applyTheme(radio.value));
    });
    const settingsModal = document.getElementById("settings-modal");
    if (settingsModal) {
      new MutationObserver(() => {
        if (!settingsModal.classList.contains("is-active")) settings.applyTheme(settings.get().theme);
      }).observe(settingsModal, { attributes: true, attributeFilter: ["class"] });
    }
    if (settings.get().notify) requestNotifications();
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, { settingsDialog: { fill: fillSettingsForm, init } });
})();
