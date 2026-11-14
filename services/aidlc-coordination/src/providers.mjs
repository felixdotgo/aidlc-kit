import { ENV } from "./constants/index.mjs";

const WORK_ITEM_PROVIDER = Object.freeze({ JIRA: "jira", TRELLO: "trello", GITHUB_ISSUES: "github-issues" });
const WORK_ITEM_OPERATION = Object.freeze({ GET: "get", UPDATE: "update", COMMENT: "comment" });
const required = (value, message) => { if (!value) throw new Error(message); return value; };
const providerRequest = (provider, reference, operation, payload = {}) => {
  if (provider === WORK_ITEM_PROVIDER.JIRA) {
    const baseUrl = required(process.env[ENV.JIRA_BASE_URL], "JIRA_BASE_URL is required"); const token = required(process.env[ENV.JIRA_TOKEN], "JIRA_TOKEN is required");
    return { url: `${baseUrl.replace(/\/$/, "")}/rest/api/3/issue/${encodeURIComponent(reference)}${operation === WORK_ITEM_OPERATION.COMMENT ? "/comment" : ""}`, method: operation === WORK_ITEM_OPERATION.GET ? "GET" : "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: operation === WORK_ITEM_OPERATION.COMMENT ? { body: payload.comment } : payload };
  }
  if (provider === WORK_ITEM_PROVIDER.TRELLO) {
    const key = required(process.env[ENV.TRELLO_KEY], "TRELLO_KEY is required"); const token = required(process.env[ENV.TRELLO_TOKEN], "TRELLO_TOKEN is required");
    return { url: `https://api.trello.com/1/cards/${encodeURIComponent(reference)}?key=${encodeURIComponent(key)}&token=${encodeURIComponent(token)}`, method: operation === WORK_ITEM_OPERATION.GET ? "GET" : "PUT", headers: { "Content-Type": "application/json" }, body: payload };
  }
  if (provider === WORK_ITEM_PROVIDER.GITHUB_ISSUES) {
    const token = required(process.env[ENV.GITHUB_TOKEN], "GITHUB_TOKEN is required"); const [owner, repo, number] = reference.split("/"); if (!owner || !repo || !number) throw new Error("GitHub reference must be owner/repo/issue-number");
    return { url: `https://api.github.com/repos/${owner}/${repo}/issues/${number}${operation === WORK_ITEM_OPERATION.COMMENT ? "/comments" : ""}`, method: operation === WORK_ITEM_OPERATION.GET ? "GET" : operation === WORK_ITEM_OPERATION.COMMENT ? "POST" : "PATCH", headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" }, body: operation === WORK_ITEM_OPERATION.COMMENT ? { body: payload.comment } : payload };
  }
  throw new Error(`Unsupported work-item provider: ${provider}`);
};

/** Return a credential-free, auditable preflight for an external operation. */
export const providerPreflight = (provider, reference, operation, payload = {}) => {
  const request = providerRequest(provider, reference, operation, payload);
  const credentialEnv = provider === WORK_ITEM_PROVIDER.JIRA ? [ENV.JIRA_BASE_URL, ENV.JIRA_TOKEN] : provider === WORK_ITEM_PROVIDER.TRELLO ? [ENV.TRELLO_KEY, ENV.TRELLO_TOKEN] : [ENV.GITHUB_TOKEN];
  return { provider, reference, operation, ready: true, credentialEnv, target: new URL(request.url).origin, payloadFields: Object.keys(payload).sort() };
};
