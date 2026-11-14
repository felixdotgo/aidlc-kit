import { normalizeProjectRelative } from "../project-path.js";

const ARTIFACT_PREFIX_SEGMENTS = [".agents", "data", "tasks"];

/** Rejects artifact paths that escape the project-owned tasks directory. */
export const assertTaskArtifactPath = (id: string, path: string): void => {
  const message = `Invalid artifact path for ${id}: ${path}`;
  const cleaned = normalizeProjectRelative(path, message);
  const separator = process.platform === "win32" ? "\\" : "/";
  if (!cleaned.startsWith(`${ARTIFACT_PREFIX_SEGMENTS.join(separator)}${separator}`)) {
    throw new Error(message);
  }
};
