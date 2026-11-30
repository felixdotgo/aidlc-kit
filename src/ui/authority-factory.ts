/** The one place the dashboard picks its authority implementation from the server options. */
import { LOOP_MODE } from "../model.js";
import { AUTHORITY_DISPLAY, type ResolvedAuthority, type UiAuthority, type UiAuthorityMode } from "./authority.js";
import { createFleetAuthority } from "./authority-fleet.js";
import { createLocalAuthority, localLoopOperations } from "./authority-local.js";
import type { UiOptions } from "./options.js";

/** One authority factory per mode; a new mode is a new entry. */
const AUTHORITY_FACTORIES: Readonly<Record<UiAuthorityMode, (options: UiOptions) => UiAuthority>> = {
  [LOOP_MODE.LOCAL]: (options) => createLocalAuthority(options.root),
  [LOOP_MODE.FLEET]: (options) => createFleetAuthority(options.root, options.reviewerToken),
};

/** The authority `options.mode` selects (local unless fleet); the fleet one gets `options.reviewerToken` for approvals. */
export const createUiAuthority = (options: UiOptions): UiAuthority => {
  const mode = options.mode;
  const factory = mode !== undefined && Object.hasOwn(AUTHORITY_FACTORIES, mode) ? AUTHORITY_FACTORIES[mode] : AUTHORITY_FACTORIES[LOOP_MODE.LOCAL];
  return factory(options);
};

/** Options with the authority chosen (a no-op when already chosen). */
export const withAuthority = (options: UiOptions): UiOptions => (options.authority ? options : { ...options, authority: createUiAuthority(options) });

const resolved = new WeakMap<UiAuthority, ResolvedAuthority>();
/** The authority with every member filled in: an implementation that leaves out display text or the loop operations gets the local ones. */
const resolve = (authority: UiAuthority, root: string): ResolvedAuthority => {
  if (isResolved(authority)) return authority;
  let full = resolved.get(authority);
  if (!full) {
    full = { ...AUTHORITY_DISPLAY[authority.mode], label: authority.mode, ...localLoopOperations(root), ...definedMembers(authority) } as ResolvedAuthority;
    resolved.set(authority, full);
  }
  return full;
};
const OPTIONAL_MEMBERS = ["label", "description", "tone", "daemon", "intake", "loopStatus"] as const;
const isResolved = (authority: UiAuthority): authority is ResolvedAuthority => OPTIONAL_MEMBERS.every((member) => authority[member] !== undefined);
const definedMembers = (authority: UiAuthority): Partial<UiAuthority> => Object.fromEntries(Object.entries(authority).filter(([, value]) => value !== undefined)) as Partial<UiAuthority>;

const chosen = new WeakMap<UiOptions, ResolvedAuthority>();
/** The authority of `options`; options that bypassed the server (direct callers) get one chosen on first use. */
export const authorityOf = (options: UiOptions): ResolvedAuthority => {
  if (options.authority) return resolve(options.authority, options.root);
  let authority = chosen.get(options);
  if (!authority) {
    authority = resolve(createUiAuthority(options), options.root);
    chosen.set(options, authority);
  }
  return authority;
};
