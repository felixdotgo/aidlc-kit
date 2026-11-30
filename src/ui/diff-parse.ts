/** Parsers for the `-z` output of `git diff`, `git diff-tree` and `git status`, and patch truncation. */
import { CHANGE_FILE_STATUS } from "./ui-constants.js";

/** `whitespaceOnly`: listed by git but without a diff while whitespace is ignored (`ws=ignore`). */
export interface ChangedFile { path: string; oldPath?: string; status: string; added: number; removed: number; binary: boolean; whitespaceOnly?: boolean }

const STATUS_NAMES: Record<string, string> = { A: CHANGE_FILE_STATUS.ADDED, M: CHANGE_FILE_STATUS.MODIFIED, D: CHANGE_FILE_STATUS.DELETED, R: CHANGE_FILE_STATUS.RENAMED, C: CHANGE_FILE_STATUS.COPIED, T: CHANGE_FILE_STATUS.TYPE_CHANGED, U: CHANGE_FILE_STATUS.UNMERGED, X: CHANGE_FILE_STATUS.UNKNOWN };

/** `--name-status -z`: `S\0path\0` or `R<score>\0old\0new\0`. */
export const parseNameStatus = (raw: string): Array<{ status: string; path: string; oldPath?: string }> => {
  const tokens = raw.split("\0");
  const entries: Array<{ status: string; path: string; oldPath?: string }> = [];
  for (let i = 0; i < tokens.length;) {
    const code = tokens[i++] ?? "";
    if (!code) continue;
    const status = STATUS_NAMES[code[0] ?? ""] ?? CHANGE_FILE_STATUS.MODIFIED;
    if (code[0] === "R" || code[0] === "C") {
      const oldPath = tokens[i++]; const path = tokens[i++];
      if (oldPath === undefined || path === undefined) break;
      entries.push({ status, path, oldPath });
    } else {
      const path = tokens[i++];
      if (path === undefined) break;
      entries.push({ status, path });
    }
  }
  return entries;
};

/** `--numstat -z`: `added\tremoved\tpath\0`, or `added\tremoved\t\0old\0new\0` for a rename; binary is `-\t-`. */
export const parseNumstat = (raw: string): Array<{ path: string; added: number; removed: number; binary: boolean }> => {
  const tokens = raw.split("\0");
  const entries: Array<{ path: string; added: number; removed: number; binary: boolean }> = [];
  for (let i = 0; i < tokens.length;) {
    const token = tokens[i++] ?? "";
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(token);
    if (!match) continue;
    let path = match[3] ?? "";
    if (!path) { i++; path = tokens[i++] ?? ""; }
    const binary = match[1] === "-" && match[2] === "-";
    entries.push({ path, added: binary ? 0 : Number(match[1]), removed: binary ? 0 : Number(match[2]), binary });
  }
  return entries;
};

/** Untracked paths from `git status --porcelain=v1 -z` (`XY path\0`, renames carry an extra `\0orig`). */
export const parseUntracked = (raw: string): string[] => {
  const tokens = raw.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length;) {
    const token = tokens[i++] ?? "";
    if (token.length < 4) continue;
    const x = token[0]; const y = token[1];
    if (x === "R" || x === "C" || y === "R" || y === "C") i++;
    if (x === "?" && y === "?") paths.push(token.slice(3));
  }
  return paths;
};

/** Cuts a patch that hit the byte cap at its last complete file section. */
export const cutAtFileBoundary = (partial: Buffer): string => {
  const text = partial.toString("utf8");
  const last = text.lastIndexOf("\ndiff --git ");
  return last > 0 ? text.slice(0, last + 1) : "";
};
