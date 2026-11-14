/**
 * Installer constants: write strategies, ownership classes, planned actions, and manifest values.
 */

/** How an installed file is written. */
export const FILE_STRATEGY = Object.freeze(/** @type {const} */ ({
  REPLACE: "replace",
  MANAGED_BLOCK: "managed-block",
}));
export const FILE_STRATEGIES = Object.freeze(Object.values(FILE_STRATEGY));

/** Who owns an installed file. */
export const OWNERSHIP_CLASS = Object.freeze(/** @type {const} */ ({
  MANAGED: "managed",
  PROJECT: "project",
  STATE: "state",
}));
export const OWNERSHIP_CLASSES = Object.freeze(Object.values(OWNERSHIP_CLASS));

/** Planned write actions. */
export const PLAN_ACTION = Object.freeze(/** @type {const} */ ({
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  SKIP: "skip",
  CONFLICT: "conflict",
  MIGRATE: "migrate",
  PRESERVE: "preserve",
}));
export const PLAN_ACTIONS = Object.freeze(Object.values(PLAN_ACTION));

/** Workflow manifest sources. */
export const MANIFEST_SOURCE = Object.freeze(/** @type {const} */ ({
  LOCAL_PACKAGE_ASSETS: "local-package-assets",
}));
export const MANIFEST_SOURCES = Object.freeze(Object.values(MANIFEST_SOURCE));

/** Workflow manifest managedBy values. */
export const MANAGED_BY = Object.freeze(/** @type {const} */ ({
  AIDLC_KIT: "aidlc-kit",
  AIDLC_WORKFLOW: "aidlc-workflow",
}));
export const MANAGED_BY_VALUES = Object.freeze(Object.values(MANAGED_BY));

/** Owner id of core workflow files. */
export const CORE_OWNER = Object.freeze(/** @type {const} */ ({
  AIDLC_CORE: "aidlc-core",
}));
export const CORE_OWNERS = Object.freeze(Object.values(CORE_OWNER));

/** Owner ids of installed files. */
export const FILE_OWNER = Object.freeze(/** @type {const} */ ({
  PROJECT: "aidlc-project",
  STATE: "aidlc-state",
  MEMORY: "aidlc-memory",
  CORE: "aidlc-core",
}));
export const FILE_OWNERS = Object.freeze(Object.values(FILE_OWNER));

/** Install planning flows. */
export const INSTALL_FLOW = Object.freeze(/** @type {const} */ ({
  INIT: "init",
  UPGRADE: "upgrade",
}));
export const INSTALL_FLOWS = Object.freeze(Object.values(INSTALL_FLOW));

/** Outcomes of reading the workflow manifest file. */
export const MANIFEST_READ_STATUS = Object.freeze(/** @type {const} */ ({
  PARSED: "parsed",
  MISSING: "missing",
  INVALID: "invalid",
}));
export const MANIFEST_READ_STATUSES = Object.freeze(Object.values(MANIFEST_READ_STATUS));

/** Tracker providers. */
export const TRACKER_PROVIDER = Object.freeze(/** @type {const} */ ({
  BACKLOG: "backlog",
}));
export const TRACKER_PROVIDERS = Object.freeze(Object.values(TRACKER_PROVIDER));

/** Tracker workflows. */
export const TRACKER_WORKFLOW = Object.freeze(/** @type {const} */ ({
  WATERFALL: "waterfall",
  SCRUM: "scrum",
}));
export const TRACKER_WORKFLOWS = Object.freeze(Object.values(TRACKER_WORKFLOW));
