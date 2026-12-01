/**
 * Read-only use case execution. The read use cases first "ensure" the workspace row (an insert when it is missing), which is a write.
 * Here that call is replaced by an existence check: a missing row is not created. The use case instead reads the initial value the
 * ensure call carried, so the result is exactly what it would have been after creating the row, and the database is left untouched.
 */

/** Per row family: the ensure/has methods, the read methods that return the row, and how a missing row looks (the initial value, revision 0). */
const ROW_FAMILIES = Object.freeze([
  {
    ensure: "ensureWorkspace",
    has: "hasWorkspace",
    reads: ["readWorkspace", "lockWorkspace"],
    initialRow: (workspace, initial) => ({ workspace, revision: 0, state: initial.state, index: initial.index, updatedAt: initial.updatedAt }),
  },
  {
    ensure: "ensureBoard",
    has: "hasBoard",
    reads: ["readBoard", "lockBoard"],
    initialRow: (workspace, initial) => ({ workspace, revision: 0, board: initial.board, updatedAt: initial.updatedAt }),
  },
  {
    ensure: "ensureFleet",
    has: "hasFleet",
    reads: ["readFleetView", "lockFleetView"],
    initialRow: (workspace, initial) => ({ workspace, revision: 0, fleet: initial.fleet, updatedAt: initial.updatedAt }),
  },
]);

/** Wrap a port so that its ensure* methods never write: a missing row is served from the initial value the ensure call carried. */
export const readOnlyPort = (tx) => {
  const port = { ...tx };
  for (const { ensure, has, reads, initialRow } of ROW_FAMILIES) {
    if (typeof tx[ensure] !== "function") continue;
    const missing = new Map();
    port[ensure] = async (workspace, initial) => {
      if (await tx[has](workspace)) missing.delete(workspace);
      else missing.set(workspace, initialRow(workspace, initial));
    };
    for (const read of reads) {
      port[read] = async (workspace) => (missing.has(workspace) ? missing.get(workspace) : tx[read](workspace));
    }
  }
  return port;
};

/** Run a read-only use case in `withReadTransaction`; it never writes, so a workspace that does not exist stays missing. */
export const runRead = (withReadTransaction, useCase) => withReadTransaction((tx) => useCase(readOnlyPort(tx)));
