/**
 * Secret redaction for text that leaves the process: diagnostics, live-log events and the raw worker output log.
 * Two layers: pattern redaction of secret-looking text (`redactPatterns`) and exact redaction of the secret VALUES a
 * job holds (`createStreamRedactor`, which also works across chunk boundaries). Over-redaction is acceptable; leaks are not.
 */

export const REDACTED = "[REDACTED]";
/** Values shorter than this are not treated as secrets (they would redact ordinary words and digits). */
export const MIN_SECRET_LENGTH = 4;
const BYTE_ENCODING = "latin1";

const SECRET_NAME = String.raw`[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|AUTH)[A-Z0-9_.-]*`;

/** Redact secret-looking text (auth headers, NAME=value, flags, URL credentials, token formats); whitespace is preserved. */
export const redactPatterns = (value) => String(value ?? "")
  // HTTP auth headers first, so the scheme word is not mistaken for the secret.
  .replace(/\b(Authorization\s*:\s*(?:Basic|Bearer|Token|Digest)?\s*)[^\s'"]+/gi, "$1[REDACTED]")
  .replace(/\b(x-api-key|api-key|x-auth-token|private-token|x-access-token)(\s*:\s*)[^\s'"]+/gi, "$1$2[REDACTED]")
  .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]")
  // NAME=value / NAME: value for secret-looking names (env assignments, config, JSON-ish).
  .replace(new RegExp(`\\b(${SECRET_NAME})(\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s'"]+)`, "gi"), "$1$2[REDACTED]")
  // --password value / --token=value style flags.
  .replace(/((?<![\w-])--?(?:password|passwd|pass|pwd|token|secret|api-?key|access-?key|private-?key|auth|credentials?)(?:[= ]+))("[^"]*"|'[^']*'|[^\s'"]+)/gi, "$1[REDACTED]")
  // Credentials embedded in URLs (scheme://user:pass@host).
  .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@")
  // curl -u user:pass / --user user:pass.
  .replace(/(\s(?:-u|--user)(?:\s+|=))[^\s:]+:[^\s]+/g, "$1[REDACTED]")
  // mysql -pSECRET (password glued to -p).
  .replace(/(\bmysql(?:dump|admin)?\b[^\n]*?\s-p)(\S+)/gi, "$1[REDACTED]")
  // Well-known token formats.
  .replace(/\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]+\b/g, "[REDACTED]")
  .replace(/\b(?:sk|gh[pousr]|github_pat|npm|pypi|glpat|hf|xox[abposr])[_-][A-Za-z0-9_-]{8,}/g, "[REDACTED]")
  .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
  .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "[REDACTED]")
  .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, "[REDACTED]")
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED]");

/** Pattern redaction folded to one trimmed line, the form used for diagnostics and event summaries. */
export const redact = (value) => redactPatterns(value).replace(/\s+/g, " ").trim();

/** The non-empty values of `keys` in `env` that are long enough to be secrets, without duplicates. */
export function secretValues(keys, env) {
  const values = (keys ?? []).map((key) => env?.[key]).filter((value) => typeof value === "string" && value.length >= MIN_SECRET_LENGTH);
  return [...new Set(values)];
}

const toBytes = (text) => Buffer.from(text, "utf8").toString(BYTE_ENCODING);

/** Replace every occurrence of every secret value in `text` and then apply the pattern redaction (whitespace preserved). */
export function redactSecretText(text, secrets = []) {
  let result = String(text ?? "");
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH) result = result.split(secret).join(REDACTED);
  }
  return redactPatterns(result);
}

/** Start of the earliest secret match that straddles `cut` in `text`, or `cut` when none does. */
function safeCut(text, needles, cut) {
  let position = cut;
  let moved = true;
  while (moved && position > 0) {
    moved = false;
    for (const needle of needles) {
      const from = Math.max(0, position - needle.length + 1);
      for (let index = text.indexOf(needle, from); index !== -1 && index < position; index = text.indexOf(needle, index + 1)) {
        if (index + needle.length > position) {
          position = index;
          moved = true;
        }
      }
    }
  }
  return position;
}

/** Length of the longest suffix of `text` (at most `limit`) that is a proper prefix of some needle: the bytes a later chunk may complete. */
function partialMatchLength(text, needles, limit) {
  for (let length = Math.min(limit, text.length); length > 0; length--) {
    const suffix = text.slice(text.length - length);
    if (needles.some((needle) => needle.length > length && needle.startsWith(suffix))) return length;
  }
  return 0;
}

/**
 * Incremental redactor for one byte stream. `push(chunk)` returns the redacted bytes that are safe to write now and keeps
 * back only a tail (at most `maxSecretBytes - 1` bytes) that could be the start of a secret, so a secret split between two
 * chunks is still found while ordinary output is written without delay; `flush()` returns the rest.
 * Bytes pass through unchanged apart from the redaction (text is handled as latin1, a byte-for-byte mapping).
 */
export function createStreamRedactor({ secrets = [] } = {}) {
  const needles = [...new Set(secrets.filter((secret) => typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH).map(toBytes))]
    .sort((a, b) => b.length - a.length);
  const holdBack = needles.length ? needles[0].length - 1 : 0;
  const scrub = (text) => redactSecretText(text, needles);
  const out = (text) => Buffer.from(text, BYTE_ENCODING);
  let carry = "";
  return {
    push(chunk) {
      const text = carry + (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")).toString(BYTE_ENCODING);
      const cut = safeCut(text, needles, text.length - partialMatchLength(text, needles, holdBack));
      carry = text.slice(cut);
      return out(scrub(text.slice(0, cut)));
    },
    flush() {
      const text = carry;
      carry = "";
      return out(scrub(text));
    }
  };
}
