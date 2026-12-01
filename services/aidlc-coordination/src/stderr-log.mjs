/**
 * Structured log lines of the service: one JSON object per line on stderr.
 */

export const LOG_LEVEL_ERROR = "error";

/** Write one JSON log entry to stderr. */
export const writeStderrLine = (entry) => process.stderr.write(JSON.stringify(entry) + "\n");
