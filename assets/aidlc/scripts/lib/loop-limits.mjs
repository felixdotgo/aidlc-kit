/** Validation of the integer limit sets (turns, stalls, timeouts) shared by the local and fleet loops. */

/** Strict limit check: a safe integer from 1 to `max`, returned unchanged. */
export function boundedInteger(value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

/** Check every key of `defaults` in `value` against `bounds` (strict integers), in the order of `defaults`. */
export function assertLimitSet(value, defaults, bounds) {
  for (const name of Object.keys(defaults)) {
    boundedInteger(value[name], name, bounds[name]);
  }
  return value;
}

/** Keys of `bounds` without a default: optional limits that stay absent (unlimited) unless set. */
const optionalLimitNames = (defaults, bounds) => Object.keys(bounds).filter((name) => !Object.hasOwn(defaults, name));
const isUnset = (value) => value === undefined || value === null;

/**
 * Local-loop limit validation: missing keys take the default and numeric strings are accepted. An optional limit
 * (a key of `bounds` without a default) is validated when set and omitted otherwise.
 */
export function resolveLimitSet(input, defaults, bounds) {
  const limits = {};
  for (const name of Object.keys(defaults)) {
    limits[name] = boundedInteger(Number(input[name] ?? defaults[name]), name, bounds[name]);
  }
  for (const name of optionalLimitNames(defaults, bounds)) {
    if (!isUnset(input[name])) limits[name] = boundedInteger(Number(input[name]), name, bounds[name]);
  }
  return limits;
}
