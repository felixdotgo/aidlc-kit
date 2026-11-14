/**
 * Read-only use case execution. The read use cases first "ensure" the workspace row (an insert when it is missing), which is a write.
 * Here that call is replaced by an existence check: when the row exists the whole use case runs in a read-only transaction,
 * and when it does not the use case is run again in a normal write transaction, which creates the row exactly as before.
 */

/** Thrown inside a read-only transaction when the use case would have to create a missing row. */
export class WriteRequired extends Error {
  constructor() {
    super("the read needs a write transaction");
    this.name = "WriteRequired";
  }
}

const ENSURE_GUARDS = Object.freeze([
  ["ensureWorkspace", "hasWorkspace"],
  ["ensureBoard", "hasBoard"],
  ["ensureFleet", "hasFleet"],
]);

/** Wrap a port so that its ensure* methods never write: they succeed when the row exists and throw WriteRequired otherwise. */
export const readOnlyPort = (tx) => {
  const port = { ...tx };
  for (const [ensure, has] of ENSURE_GUARDS) {
    if (typeof tx[ensure] !== "function") continue;
    port[ensure] = async (workspace) => {
      if (!(await tx[has](workspace))) throw new WriteRequired();
    };
  }
  return port;
};

/**
 * Run a read-only use case: in `withReadTransaction` when the rows it needs exist, otherwise in `withTransaction`.
 * `useCase(tx)` must only read (apart from the ensure* calls this module intercepts).
 */
export const runRead = async (withTransaction, withReadTransaction, useCase) => {
  try {
    return await withReadTransaction((tx) => useCase(readOnlyPort(tx)));
  } catch (error) {
    if (error instanceof WriteRequired) return withTransaction(useCase);
    throw error;
  }
};
