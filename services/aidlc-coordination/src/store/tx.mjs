/**
 * Transaction ports: the small interfaces both databases implement so that every transaction script is written once in usecases/.
 * Every operation returns a promise. SQL lives only in the implementations; decisions live only in domain/ and usecases/.
 *
 * @typedef {(work: (tx: any) => Promise<any>) => Promise<any>} WithTransaction
 *   Run `work` with a port inside one database transaction: commit when it resolves, roll back when it rejects.
 *   The runner may carry a `read` property of the same type: a read-only transaction (no SQLite write lock, PostgreSQL READ ONLY).
 *
 * @typedef {{response: object, principal: string | null, digest: string | null}} StoredIdempotency
 *   The result stored under a key with the principal and the request digest that first used it (null for a row written before they existed).
 * @typedef {{response: object, principal: string | null, digest: string | null, createdAt: number}} IdempotencyEntry
 *
 * @typedef {object} WorkspaceRow
 * @property {string} workspace
 * @property {number} revision
 * @property {object} state Stored state value, before any schema upgrade.
 * @property {object} index Stored task index.
 * @property {string} updatedAt
 *
 * @typedef {object} StateTx Canonical lifecycle state port.
 * @property {() => Promise<number>} now Fence clock in epoch ms: the database clock on both backends.
 * @property {(workspace: string) => Promise<object | undefined>} lockFleet Fleet record of a workspace, row-locked where supported.
 * @property {(workspace: string) => Promise<object | null | undefined>} lockFleetIfPresent Like lockFleet; null when no fleet tables exist.
 * @property {(workspace: string) => Promise<object | undefined>} readFleet Fleet record without locking.
 * @property {(workspace: string, taskId: string) => Promise<boolean>} hasPendingGitOperation Tolerates missing fleet tables.
 * @property {(workspace: string, initial: {state: object, index: object, updatedAt: string}) => Promise<void>} ensureWorkspace
 * @property {(workspace: string) => Promise<boolean>} hasWorkspace Whether the workspace row exists (no write).
 * @property {(workspace: string) => Promise<WorkspaceRow>} readWorkspace
 * @property {(workspace: string) => Promise<number>} readRevision Revision only (one column, no document); 0 when the workspace has no row.
 * @property {(workspace: string) => Promise<WorkspaceRow>} lockWorkspace Like readWorkspace, row-locked where supported.
 * @property {(workspace: string, key: string) => Promise<StoredIdempotency | undefined>} getIdempotent
 * @property {(workspace: string, key: string, entry: IdempotencyEntry) => Promise<void>} putIdempotent
 * @property {(cutoff: number, limit: number) => Promise<number>} purgeIdempotent
 *   Remove at most `limit` idempotency rows stored before the cutoff (epoch ms), oldest first; returns how many were removed.
 * @property {(workspace: string, next: {revision: number, state: object, index: object, updatedAt: string}) => Promise<void>} saveWorkspace
 * @property {(workspace: string, revision: number, key: string, command: object, recordedAt: string,
 *   audit?: {principal?: string, requestId?: string}) => Promise<void>} appendEvent
 *   Audit columns (principal, request id) are stored next to the event and never returned by listEvents.
 * @property {(workspace: string, cursor: number) => Promise<Array<{id: number, revision: number, command: object, recordedAt: string}>>}
 *   listEvents At most 100 events after the cursor, ascending.
 * @property {(workspace: string, taskId: string) => Promise<object | undefined>} lockGateCheckpoint Checkpoint row (snake_case columns).
 * @property {(workspace: string, taskId: string) => Promise<object | null>} readGateCheckpoint Public checkpoint view.
 * @property {(workspace: string, snapshotId: string) => Promise<object | undefined>} readGateSnapshot
 * @property {(workspace: string) => Promise<object[]>} listGateSnapshots Newest first, at most 100.
 * @property {(workspace: string, item: object) => Promise<void>} insertGateSnapshot Ignores a duplicate id.
 * @property {(snapshotId: string) => Promise<string>} readGateSnapshotCreatedAt
 * @property {(workspace: string, taskId: string, item: object, current: object) => Promise<void>} upsertPendingCheckpoint
 * @property {(workspace: string, taskId: string, checkpointId: string, failureMessage: string) => Promise<void>} consumeCheckpoint
 * @property {(workspace: string, taskId: string, snapshotId: string, revision: number) => Promise<void>} markCheckpointApproved
 * @property {(workspace: string, taskId: string, snapshotId: string) => Promise<void>} markCheckpointRejected
 *
 * @typedef {object} FleetTx Fleet lease, job and Git operation port.
 * @property {() => Promise<number>} now Lease clock in epoch ms: the database clock on both backends.
 * @property {(workspace: string, initial: {fleet: object, updatedAt: string}) => Promise<void>} ensureFleet
 * @property {(workspace: string) => Promise<boolean>} hasFleet Whether the fleet row exists (no write).
 * @property {(workspace: string) => Promise<object>} readFleetView
 * @property {(workspace: string) => Promise<number>} readRevision Revision only (one column, no document); 0 when the workspace has no row.
 * @property {(workspace: string) => Promise<object | undefined>} lockFleetView Fleet view, row-locked where supported; undefined when absent.
 * @property {(workspace: string, key: string) => Promise<StoredIdempotency | undefined>} getIdempotent
 * @property {(workspace: string, key: string, entry: IdempotencyEntry) => Promise<void>} putIdempotent
 * @property {(cutoff: number, limit: number) => Promise<number>} purgeIdempotent
 *   Remove at most `limit` idempotency rows stored before the cutoff (epoch ms), oldest first; returns how many were removed.
 * @property {(event: {workspace: string, tool: string, operation: string, principal: string, requestId?: string, taskId?: string,
 *   jobId?: string, revision: number, recordedAt: string}) => Promise<void>} appendFleetEvent Record one committed fleet mutation in the audit log.
 * @property {(workspace: string, taskId: string) => Promise<boolean>} hasPendingGitOperation
 * @property {(workspace: string) => Promise<{revision: number, state: object} | undefined>} readCanonicalState
 *   Revision and stored (not yet upgraded) state of the canonical workspace, without locking; undefined when it has no row yet.
 * @property {(workspace: string, taskId: string) => Promise<{stateRow?: object, checkpoint?: object, review: object | null}>} readResumeContext
 * @property {(workspace: string, taskId: string, checkpointId: string, failureMessage: string) => Promise<void>} consumeDispatchCheckpoint
 * @property {(workspace: string, next: {revision: number, fleet: object, updatedAt: string}) => Promise<void>} saveFleet
 * @property {(workspace: string, operationId: string) => Promise<object | undefined>} readGitOperation
 * @property {(workspace: string, operationId: string) => Promise<object | undefined>} lockGitOperation
 * @property {(intent: object) => Promise<void>} insertGitOperation Inserts a pending operation.
 * @property {(workspace: string, operationId: string) => Promise<void>} completeGitOperation
 *
 * @typedef {{workspace: string, taskId: string, type: string, revision: number, actor: string, digest: string, at: string}} BoardEvent
 *
 * @typedef {object} BoardTx Coordination board port.
 * @property {() => Promise<number>} now Board clock in epoch ms (the process clock on both databases).
 * @property {(workspace: string, initial: {board: object, updatedAt: string}) => Promise<void>} ensureBoard
 * @property {(workspace: string) => Promise<boolean>} hasBoard Whether the board row exists (no write).
 * @property {(workspace: string) => Promise<{workspace: string, revision: number, board: object, updatedAt: string}>} readBoard
 * @property {(workspace: string) => Promise<{workspace: string, revision: number, board: object, updatedAt: string}>} lockBoard
 * @property {(workspace: string, key: string) => Promise<StoredIdempotency | undefined>} getIdempotent
 * @property {(workspace: string, key: string, entry: IdempotencyEntry) => Promise<void>} putIdempotent
 * @property {(cutoff: number, limit: number) => Promise<number>} purgeIdempotent
 *   Remove at most `limit` idempotency rows stored before the cutoff (epoch ms), oldest first; returns how many were removed.
 * @property {(workspace: string, next: {revision: number, board: object, updatedAt: string}) => Promise<void>} saveBoard
 * @property {(event: BoardEvent) => Promise<void>} appendEvent
 * @property {(workspace: string) => Promise<number>} lastEventId Highest event id of the workspace, 0 when none.
 * @property {(workspace: string, cursor: number) => Promise<Array<object>>} listEvents At most 100 events after the cursor, ascending.
 */
export {};
