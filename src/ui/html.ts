/**
 * Auto-escaping HTML templates. `html` escapes every interpolated value, so a view cannot forget an
 * `escapeHtml` call; markup that is already safe is passed as the result of another `html` template or
 * through the explicit `raw()` wrapper. Arrays are rendered item by item and joined without separators.
 */
import { escapeHtml } from "./http.js";

/** HTML that is already safe to place in a document: it is never escaped again. */
export class SafeHtml {
  constructor(readonly value: string) {}
  toString(): string { return this.value; }
}

/** Marks `value` as already-safe markup. Use only for text that is a constant or was escaped by other means. */
export const raw = (value: string | number): SafeHtml => new SafeHtml(String(value));

/** Values a template can interpolate. `null`, `undefined` and `false` render as nothing (so `cond && html`...`` works). */
export type HtmlValue = SafeHtml | string | number | bigint | boolean | null | undefined | readonly HtmlValue[];

const renderValue = (value: HtmlValue): string => {
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return (value as readonly HtmlValue[]).map(renderValue).join("");
  if (value === null || value === undefined || value === false) return "";
  return escapeHtml(String(value));
};

/** Tagged template: literal parts are trusted markup, every interpolated value is escaped unless it is `SafeHtml`. */
export const html = (strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml => {
  let out = strings[0] ?? "";
  for (let index = 0; index < values.length; index += 1) out += renderValue(values[index] as HtmlValue) + (strings[index + 1] ?? "");
  return new SafeHtml(out);
};
