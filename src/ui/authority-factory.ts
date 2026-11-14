/** The one place the dashboard picks its authority implementation from the server options. */
import { LOOP_MODE } from "../model.js";
import type { UiAuthority } from "./authority.js";
import { createFleetAuthority } from "./authority-fleet.js";
import { createLocalAuthority } from "./authority-local.js";
import type { UiOptions } from "./options.js";

/** The authority `options.mode` selects (local unless fleet); the fleet one gets `options.reviewerToken` for approvals. */
export const createUiAuthority = (options: UiOptions): UiAuthority =>
  options.mode === LOOP_MODE.FLEET ? createFleetAuthority(options.root, options.reviewerToken) : createLocalAuthority(options.root);

/** Options with the authority chosen (a no-op when already chosen). */
export const withAuthority = (options: UiOptions): UiOptions => (options.authority ? options : { ...options, authority: createUiAuthority(options) });

const chosen = new WeakMap<UiOptions, UiAuthority>();
/** The authority of `options`; options that bypassed the server (direct callers) get one chosen on first use. */
export const authorityOf = (options: UiOptions): UiAuthority => {
  if (options.authority) return options.authority;
  let authority = chosen.get(options);
  if (!authority) {
    authority = createUiAuthority(options);
    chosen.set(options, authority);
  }
  return authority;
};
