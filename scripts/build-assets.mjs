import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { copyCore, mirrorToDist, REPO_ROOT } from "./core-manifest.mjs";

const at = (path) => join(REPO_ROOT, path);
const DIST = at("dist");
const SERVICE_SOURCE = at("services/aidlc-coordination");

rmSync(DIST, { recursive: true, force: true });
const output = join(DIST, "assets/.agents");
mkdirSync(output, { recursive: true });
cpSync(at("assets/aidlc"), join(output, "aidlc"), { recursive: true });
cpSync(at("assets/ui"), join(DIST, "assets/ui"), { recursive: true });
cpSync(at("skills"), join(output, "skills"), { recursive: true });
cpSync(SERVICE_SOURCE, join(DIST, "services/aidlc-coordination"), { recursive: true, filter: (path) => !relative(SERVICE_SOURCE, path).includes("node_modules") });
const rootVersion = JSON.parse(readFileSync(at("package.json"), "utf8")).version;
const servicePackagePath = join(DIST, "services/aidlc-coordination/package.json");
const servicePackage = JSON.parse(readFileSync(servicePackagePath, "utf8"));
servicePackage.version = rootVersion;
writeFileSync(servicePackagePath, JSON.stringify(servicePackage, null, 2) + "\n");
const serviceLockPath = join(DIST, "services/aidlc-coordination/package-lock.json");
try { const lock = JSON.parse(readFileSync(serviceLockPath, "utf8")); if (Object.prototype.hasOwnProperty.call(lock, "version")) lock.version = rootVersion; if (lock.packages && lock.packages[""] && Object.prototype.hasOwnProperty.call(lock.packages[""], "version")) lock.packages[""].version = rootVersion; writeFileSync(serviceLockPath, JSON.stringify(lock, null, 2) + "\n"); } catch {}
copyCore(DIST);
// TS facade (`dist/src/state/shared.js`) resolves the canonical module at `../../assets/aidlc/scripts/lib/store.mjs`,
// and the typed context facade imports what `context-runtime.mjs` needs; mirror both next to the installed assets.
mirrorToDist();
cpSync(at("dev/evaluator/assets"), join(DIST, "dev/evaluator/assets"), { recursive: true });
