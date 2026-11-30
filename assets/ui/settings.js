/*
 * Settings store and theme: client-side preferences shared by every page, persisted in localStorage
 * ("aidlc-settings"). Publishes AIDLC_UI.settings. Loaded after constants.js; needs no other module.
 *
 * `get()` returns a normalised copy (unknown or malformed values fall back to the defaults), `set(partial)`
 * merges, persists and notifies `onChange(fn)` listeners with (settings, changedKeys); `reset()` restores the
 * defaults. `window.aidlcSettings` stays as an alias for the same object. The head script in layout.ts reads
 * the same key before first paint for the theme.
 */
(() => {
  const SETTINGS_KEY = AIDLC.STORAGE_KEY.SETTINGS;
  const LIVE_POLL_DEFAULT_MS = AIDLC.LIVE_POLL.DEFAULT_MS;
  const LIVE_POLL_PAUSED = AIDLC.LIVE_POLL.PAUSED_MS;
  const LOG_TAIL_DEFAULT_KB = AIDLC.LOG_TAIL_KB.DEFAULT;
  const KEY = AIDLC.SETTING_KEY;
  const SETTINGS_DEFAULTS = Object.freeze({
    [KEY.THEME]: AIDLC.THEME.SYSTEM,
    [KEY.LOG_FILTER]: AIDLC.LOG_FILTER.IMPORTANT,
    [KEY.LOG_RAW]: false,
    [KEY.LIVE_POLL]: LIVE_POLL_DEFAULT_MS,
    [KEY.NOTIFY]: false,
    [KEY.DIFF_WRAP]: true,
    [KEY.DIFF_IGNORE_WS]: false,
    [KEY.LOG_TAIL_KB]: LOG_TAIL_DEFAULT_KB,
    [KEY.OPEN_CARDS]: AIDLC.OPEN_CARDS.PANEL,
  });
  const SETTINGS_CHOICES = {
    [KEY.THEME]: [AIDLC.THEME.SYSTEM, AIDLC.THEME.LIGHT, AIDLC.THEME.DARK],
    [KEY.LOG_FILTER]: [AIDLC.LOG_FILTER.IMPORTANT, AIDLC.LOG_FILTER.ALL],
    [KEY.LIVE_POLL]: AIDLC.LIVE_POLL.CHOICES,
    [KEY.LOG_TAIL_KB]: AIDLC.LOG_TAIL_KB.CHOICES,
    [KEY.OPEN_CARDS]: [AIDLC.OPEN_CARDS.PANEL, AIDLC.OPEN_CARDS.PAGE],
  };
  const listeners = [];
  const normalize = (raw) => {
    const out = Object.assign({}, SETTINGS_DEFAULTS);
    const source = raw && typeof raw === "object" ? raw : {};
    for (const key of Object.keys(SETTINGS_DEFAULTS)) {
      const value = source[key];
      if (typeof SETTINGS_DEFAULTS[key] === "boolean") {
        if (typeof value === "boolean") out[key] = value;
        continue;
      }
      const choice = typeof SETTINGS_DEFAULTS[key] === "number" ? Number(value) : value;
      if (SETTINGS_CHOICES[key].includes(choice)) out[key] = choice;
    }
    return out;
  };
  const read = () => {
    try {
      return normalize(JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}"));
    } catch (error) {
      return normalize({});
    }
  };
  let current = read();
  const get = () => Object.assign({}, current);
  const emit = (changed) => {
    if (!changed.length) return;
    for (const fn of listeners) {
      try {
        fn(get(), changed);
      } catch (error) {
        /* a listener must not break the others */
      }
    }
  };
  const set = (partial) => {
    const next = normalize(Object.assign({}, current, partial || {}));
    const changed = Object.keys(SETTINGS_DEFAULTS).filter((key) => next[key] !== current[key]);
    current = next;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(current));
    } catch (error) {
      /* storage disabled */
    }
    emit(changed);
    return get();
  };
  const onChange = (fn) => {
    listeners.push(fn);
    return () => {
      const index = listeners.indexOf(fn);
      if (index >= 0) listeners.splice(index, 1);
    };
  };
  // Another tab saved: adopt its values and notify listeners here too.
  window.addEventListener("storage", (event) => {
    if (event.key !== SETTINGS_KEY && event.key !== null) return;
    const next = read();
    const changed = Object.keys(SETTINGS_DEFAULTS).filter((key) => next[key] !== current[key]);
    current = next;
    emit(changed);
  });
  const api = { get, set, onChange, reset: () => set(SETTINGS_DEFAULTS), defaults: () => Object.assign({}, SETTINGS_DEFAULTS) };
  window.aidlcSettings = api;
  // Theme: `light`/`dark` pin Bulma's scheme through html[data-theme]; `system` leaves it to the OS.
  const applyTheme = (theme) => {
    if (theme === AIDLC.THEME.LIGHT || theme === AIDLC.THEME.DARK) document.documentElement.setAttribute("data-theme", theme);
    else document.documentElement.removeAttribute("data-theme");
  };
  applyTheme(api.get().theme);
  api.onChange((settings, changed) => {
    if (changed.includes(AIDLC.SETTING_KEY.THEME)) applyTheme(settings.theme);
  });
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, {
    settings: Object.assign({ applyTheme, LIVE_POLL_DEFAULT_MS, LIVE_POLL_PAUSED, LOG_TAIL_DEFAULT_KB }, api),
  });
})();
