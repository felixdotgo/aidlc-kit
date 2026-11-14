/*
 * HTTP helper: the one way the dashboard sends state-changing requests. Publishes AIDLC_UI.http. Needs no
 * other module.
 */
(() => {
  // Every state-changing request carries the custom header the server requires (it is not a
  // "simple" header, so a cross-site page cannot send it without a CORS preflight).
  const post = async (url, body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-aidlc-request": "1" },
      body: JSON.stringify(body),
    });
    let parsed = {};
    try {
      parsed = await response.json();
    } catch (error) {
      parsed = { error: "Unexpected response (" + response.status + ")" };
    }
    return { status: response.status, body: parsed };
  };
  window.AIDLC_UI = Object.assign(window.AIDLC_UI || {}, { http: { post } });
})();
