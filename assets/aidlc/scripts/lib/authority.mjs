import { ENV } from "./constants/index.mjs";

/** True when the fleet environment is configured, i.e. the coordination service is the lifecycle authority. */
export const isFleetConfigured = (env = process.env) => Boolean(env[ENV.AIDLC_FLEET_URL]);

export const requireLocalAuthority = () => {
  if (isFleetConfigured()) throw new Error("Fleet authority is configured; use remote-state.mjs instead of local lifecycle scripts");
};
