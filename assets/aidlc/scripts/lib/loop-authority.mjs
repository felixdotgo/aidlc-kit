/**
 * Loop authorities: two implementations of one `LoopRunner` port (see `loop-authority-shared.mjs`), chosen in
 * exactly one place, `createLoopAuthority`.
 *
 *   mode                                  "local" | "fleet" (display only)
 *   listActionable()                      loop-owned tasks whose nextAction is run_phase (oldest first)
 *   runTask({ taskId, signal, cancelSignal, onEvent })
 *                                         one supervised run until a gate, block, pause, completion or stop
 *   intake({ requirement, taskId?, title?, deriveModel? })  create a loop-owned task without running it
 *   resumeTask(taskId)                    re-activate a paused task
 *   status(taskId, { onEvent? })          the printable status of one task
 *   prepare()                             mode-specific start-up work (local env loading, fleet preflight)
 *   review                                the optional `ReviewPort` (fleet only; undefined for local):
 *                                         listTasks / getTask / gate / approve / feedback
 *
 * The adapters never approve a gate on their own and never fall back from one authority to the other.
 * Implementations live in `loop-authority-local.mjs` and `loop-authority-fleet.mjs`; this module wires in the
 * intake identity derivation and keeps every export it ever had.
 */
import { isLoopProvider } from "./loop-drivers.mjs";
import { agentModel, loopRoster } from "./loop-env.mjs";
import { deriveTaskIdentity } from "./loop-intake.mjs";
import { deriveLoopIdentity } from "./loop-identity-model.mjs";
import { validateLimits } from "./loop-runtime.mjs";
import { assembleFleetAuthority, fleetLeadEnv } from "./loop-authority-fleet.mjs";
import { assembleLocalAuthority, createLocalEnvLoaders, isLocalLoopOwned } from "./loop-authority-local.mjs";
import { readIntakeRecord } from "./loop-authority-shared.mjs";
import { ID_PATTERN, LOOP_ROLE, LOOP_MODE } from "./constants/index.mjs";
import { requiresModel } from "./loop-providers.mjs";

export { fleetLeadEnv, isLocalLoopOwned, readIntakeRecord };

/** The model an opencode lead would use (loop.lead.model, else AIDLC_OPENCODE_MODEL),
 * or undefined — the only input `deriveLoopIdentity` accepts, so other leads always
 * use the fallback. */
const resolveModel = (agent, env, models) => {
  if (!requiresModel(agent)) return undefined;
  return agentModel({ agentId: LOOP_ROLE.LEAD, provider: agent, models, env: env ?? process.env });
};

/** Identity for an intake: the model-derived one when requested and available, else the slugify derivation. */
const intakeIdentity = async (requirement, { agent, env, deriveModel = false, models }) => {
  const modeled = deriveModel ? await deriveLoopIdentity(requirement, { model: resolveModel(agent, env, models) }) : null;
  return modeled ?? deriveTaskIdentity(requirement);
};

/** The `deriveIdentity(requirement, deriveModel)` primitive the authorities use for intake. */
const identityDeriver = ({ agent, env = process.env, models } = {}) => (requirement, deriveModel) =>
  intakeIdentity(requirement, { agent, env, deriveModel, models });

/** The local authority (a LoopRunner without a ReviewPort). */
export const createLocalAuthority = (options = {}) => assembleLocalAuthority({ ...options, deriveIdentity: identityDeriver(options) });

/** The fleet authority (a LoopRunner whose `review` is the ReviewPort). */
export const createFleetAuthority = (options = {}) => assembleFleetAuthority({ ...options, deriveIdentity: identityDeriver(options) });

/** Create the authority for the configured loop mode; never falls back to the other mode. */
export async function createLoopAuthority({ root, config, env = process.env, deferValidation = false, ...overrides }) {
  const mode = config?.loop?.mode;
  // `loop.lead` / `loop.workers` entries are `{ provider, model? }`; loopRoster() maps them to the runtime roster.
  const { lead: agent, workers, models, tags: workerTags, problems } = loopRoster(config);
  // Fail fast on a bad roster or `loop.limits` instead of failing every task run.
  if (problems.length) throw new Error(`Loop requires a configured lead and worker providers: ${problems.join("; ")}`);
  if (!isLoopProvider(agent) || !Object.keys(workers).length) throw new Error("Loop requires a configured lead and worker providers");
  // The strict worker-id and `loop.limits` checks. `deferValidation` (the diagnostic `status`) postpones them for a local authority
  // to its first non-status operation; every other construction validates eagerly.
  const validate = () => {
    if (Object.keys(workers).some((id) => !ID_PATTERN.test(id))) throw new Error("Loop requires a configured lead and worker providers");
    if (config?.loop?.limits !== undefined) validateLimits(config.loop.limits);
  };
  if (!(deferValidation && mode === LOOP_MODE.LOCAL)) validate();
  const options = { root, agent, workers, workerTags, workerImages: config?.loop?.workerImage ?? {}, limits: config?.loop?.limits, pollMs: config?.loop?.pollMs, models, env, ...overrides };
  if (mode === LOOP_MODE.LOCAL) return createLocalAuthority({ ...createLocalEnvLoaders({ root, config }), validate, ...options });
  if (mode === LOOP_MODE.FLEET) return createFleetAuthority({ ...options, env });
  throw new Error("Loop mode is off; configure an enabled loop mode first");
}
