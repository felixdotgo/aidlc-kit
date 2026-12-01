import { ValidationError } from "./errors.mjs";
import { ENV, WORK_ITEM_OPERATION, WORK_ITEM_PROVIDER } from "./constants/index.mjs";

const required = (value, message) => { if (!value) throw new ValidationError(message); return value; };
const providerRequest = (provider, reference, operation, payload, credentials) => {
  if (provider === WORK_ITEM_PROVIDER.JIRA) {
    const baseUrl = required(credentials.jiraBaseUrl, "JIRA_BASE_URL is required"); const token = required(credentials.jiraToken, "JIRA_TOKEN is required");
    return { url: `${baseUrl.replace(/\/$/, "")}/rest/api/3/issue/${encodeURIComponent(reference)}${operation === WORK_ITEM_OPERATION.COMMENT ? "/comment" : ""}`, method: operation === WORK_ITEM_OPERATION.GET ? "GET" : "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: operation === WORK_ITEM_OPERATION.COMMENT ? { body: payload.comment } : payload };
  }
  if (provider === WORK_ITEM_PROVIDER.TRELLO) {
    const key = required(credentials.trelloKey, "TRELLO_KEY is required"); const token = required(credentials.trelloToken, "TRELLO_TOKEN is required");
    return { url: `https://api.trello.com/1/cards/${encodeURIComponent(reference)}?key=${encodeURIComponent(key)}&token=${encodeURIComponent(token)}`, method: operation === WORK_ITEM_OPERATION.GET ? "GET" : "PUT", headers: { "Content-Type": "application/json" }, body: payload };
  }
  if (provider === WORK_ITEM_PROVIDER.GITHUB_ISSUES) {
    const token = required(credentials.githubToken, "GITHUB_TOKEN is required"); const [owner, repo, number] = reference.split("/"); if (!owner || !repo || !number) throw new ValidationError("GitHub reference must be owner/repo/issue-number");
    return { url: `https://api.github.com/repos/${owner}/${repo}/issues/${number}${operation === WORK_ITEM_OPERATION.COMMENT ? "/comments" : ""}`, method: operation === WORK_ITEM_OPERATION.GET ? "GET" : operation === WORK_ITEM_OPERATION.COMMENT ? "POST" : "PATCH", headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" }, body: operation === WORK_ITEM_OPERATION.COMMENT ? { body: payload.comment } : payload };
  }
  throw new ValidationError(`Unsupported work-item provider: ${provider}`);
};

/**
 * Return a credential-free, auditable preflight for an external operation.
 * `credentials` is `config.providers` ({ jiraBaseUrl, jiraToken, trelloKey, trelloToken, githubToken }); nothing is read from the environment.
 */
export const providerPreflight = (provider, reference, operation, payload = {}, credentials = {}) => {
  const request = providerRequest(provider, reference, operation, payload, credentials);
  const credentialEnv = provider === WORK_ITEM_PROVIDER.JIRA ? [ENV.JIRA_BASE_URL, ENV.JIRA_TOKEN] : provider === WORK_ITEM_PROVIDER.TRELLO ? [ENV.TRELLO_KEY, ENV.TRELLO_TOKEN] : [ENV.GITHUB_TOKEN];
  return { provider, reference, operation, ready: true, credentialEnv, target: new URL(request.url).origin, payloadFields: Object.keys(payload).sort() };
};
