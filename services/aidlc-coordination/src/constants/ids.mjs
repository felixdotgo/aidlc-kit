/**
 * Identifier constants: the canonical id pattern shared by tasks, features, lessons, and assignments.
 */

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isId = (/** @type {unknown} */ value) => typeof value === "string" && ID_PATTERN.test(value);
