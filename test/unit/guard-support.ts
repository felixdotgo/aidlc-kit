/**
 * Shared helpers of the codebase guard tests: source walking, comment/prose stripping,
 * the inline-domain-literal detector, and the relative import graph.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import * as constants from "../../src/model.js";

/** Repository root: the guards run from the compiled `dist/test/unit` with cwd = repo root. */
export const REPO_ROOT = process.cwd();

const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", ".agents", ".git"]);

/** Absolute path of a repo-relative path. */
export const repoPath = (path: string): string => join(REPO_ROOT, path);

/** Read a repo-relative file as UTF-8 text. */
export const readRepoFile = (path: string): string => readFileSync(repoPath(path), "utf8");

/** Every file under a repo-relative directory (recursive, repo-relative, sorted), skipping dependency and build folders. */
export const listFiles = (directory: string): string[] => {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(repoPath(current)).sort()) {
      const entry = `${current}/${name}`;
      if (SKIPPED_DIRECTORIES.has(name)) continue;
      if (statSync(repoPath(entry)).isDirectory()) walk(entry);
      else found.push(entry);
    }
  };
  if (existsSync(repoPath(directory))) walk(directory);
  return found;
};

/** Files of a directory whose name ends with one of the extensions. */
export const listSources = (directory: string, extensions: readonly string[]): string[] =>
  listFiles(directory).filter((file) => extensions.some((extension) => file.endsWith(extension)));

// ---------------------------------------------------------------------------------------------------------------------
// Source stripping
// ---------------------------------------------------------------------------------------------------------------------

const REGEX_PRECEDERS = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "void", "delete", "throw", "new"]);
const BLANK = " ";

/**
 * Blank out comments, regular expression literals and the prose text of template literals, keeping every line break.
 * String literals and the code inside `${…}` stay, so literals can still be matched at their original line.
 */
export const stripSource = (source: string): string => {
  let out = "";
  let index = 0;
  let braceDepth = 0;
  const templateDepths: number[] = [];
  let lastCode = "";
  let lastWord = "";
  const blank = (text: string): string => text.replace(/[^\n]/g, BLANK);
  const readTemplate = (): void => {
    // Positioned just after a backtick or just after the closing brace of a `${…}` expression.
    while (index < source.length) {
      const char = source[index] as string;
      if (char === "\\") {
        out += blank(source.slice(index, index + 2));
        index += 2;
      } else if (char === "`") {
        out += char;
        index += 1;
        lastCode = "`";
        return;
      } else if (char === "$" && source[index + 1] === "{") {
        out += "${";
        index += 2;
        templateDepths.push(braceDepth);
        braceDepth += 1;
        lastCode = "{";
        return;
      } else {
        out += blank(char);
        index += 1;
      }
    }
  };
  while (index < source.length) {
    const char = source[index] as string;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(index, stop));
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += blank(source.slice(index, stop));
      index = stop;
    } else if (char === '"' || char === "'") {
      let stop = index + 1;
      while (stop < source.length && source[stop] !== char && source[stop] !== "\n") stop += source[stop] === "\\" ? 2 : 1;
      out += source.slice(index, stop + 1);
      index = stop + 1;
      lastCode = char;
      lastWord = "";
    } else if (char === "`") {
      out += char;
      index += 1;
      readTemplate();
    } else if (char === "/" && (REGEX_PRECEDERS.has(lastCode) || REGEX_KEYWORDS.has(lastWord))) {
      let stop = index + 1;
      let inClass = false;
      while (stop < source.length && source[stop] !== "\n") {
        const current = source[stop] as string;
        if (current === "\\") stop += 1;
        else if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) break;
        stop += 1;
      }
      out += blank(source.slice(index, stop + 1));
      index = stop + 1;
      lastCode = ")";
      lastWord = "";
    } else {
      if (char === "{") braceDepth += 1;
      if (char === "}") {
        braceDepth -= 1;
        if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === braceDepth) {
          templateDepths.pop();
          out += char;
          index += 1;
          readTemplate();
          continue;
        }
      }
      out += char;
      index += 1;
      if (/\s/.test(char)) continue;
      if (/[A-Za-z0-9_$]/.test(char)) {
        lastWord = /[A-Za-z0-9_$]/.test(lastCode) ? lastWord + char : char;
      } else {
        lastWord = "";
      }
      lastCode = char;
    }
  }
  return out;
};

// ---------------------------------------------------------------------------------------------------------------------
// Guarded domain values
// ---------------------------------------------------------------------------------------------------------------------

/** Guarded string value → the shared constants that define it (`NAME.KEY`). */
export type GuardedValues = ReadonlyMap<string, readonly string[]>;

const CONSTANT_KEY = /^[A-Z][A-Z0-9_]*$/;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof RegExp);

/**
 * Collect every string value of the shared constant objects (`NAME = { KEY: "value" }`), mapped to `NAME.KEY`.
 * Objects keyed by something other than CONSTANT_CASE (lookup tables such as PHASE_GATE) are not domains and are skipped.
 */
export const collectConstantValues = (module: Record<string, unknown>): Map<string, string[]> => {
  const values = new Map<string, string[]>();
  for (const [name, object] of Object.entries(module)) {
    if (!isPlainRecord(object)) continue;
    const entries = Object.entries(object);
    if (entries.length === 0) continue;
    if (!entries.every(([key, value]) => CONSTANT_KEY.test(key) && typeof value === "string")) continue;
    for (const [key, value] of entries) {
      const names = values.get(value as string) ?? [];
      names.push(`${name}.${key}`);
      values.set(value as string, names);
    }
  }
  return values;
};

/**
 * The guarded set: every string value of every shared constant object, including ordinary words such as "none" or "error".
 * Ordinary words are not excluded; they are guarded only in comparison, membership and domain-keyed assignment positions
 * (see isIdentifierLike), where measurement on the real tree found no prose false positives.
 */
export const buildGuardedValues = (): GuardedValues => {
  const all = collectConstantValues(constants as unknown as Record<string, unknown>);
  return all;
};

// ---------------------------------------------------------------------------------------------------------------------
// Detector
// ---------------------------------------------------------------------------------------------------------------------

/** One inline domain literal found in a source. */
export interface LiteralHit {
  line: number;
  literal: string;
  position: string;
  suggestion: string;
}

const STRING_LITERAL = /(["'])((?:(?!\1)[^\\\n])*)\1/g;
const TYPE_DECLARATION_START = /^\s*(?:export\s+)?(?:declare\s+)?(?:type|interface)\s+\w/;
const COMPARISON_BEFORE = /(?:===|!==|==|!=)\s*$/;
const COMPARISON_AFTER = /^\s*(?:===|!==|==|!=)/;
const CASE_BEFORE = /\bcase\s*$/;
const CASE_AFTER = /^\s*:/;
const VALUE_BEFORE = /(?:[^=!<>:]=|\?|\|\||\?\?|[^?:]:)\s*$/;
const NAMED_DEFINITION_BEFORE = /\b[A-Z][A-Z0-9_]*\s*[:=]\s*$/;
const UNION_BEFORE = /(?:^|[^|])\|\s*$/;
const UNION_AFTER = /^\s*\|(?!\|)/;
const IDENTIFIER_LIKE = /[_\-.A-Z0-9]/;
const NAMED_LIST_BEFORE = /\b[A-Z][A-Z0-9_]*\s*=\s*(?:Object\.freeze\(\s*)?(?:new\s+Set\s*\(\s*)?$/;
/** Property names that hold a domain value: a plain word assigned to one of them is a domain assignment, not prose. */
const KEYED_VALUE_BEFORE = /\b(?:status|state|phase|gate|mode|role|provider|kind|level|verdict|action|decision)\s*[:=]\s*$/;
const ENV_PROPERTY = /\benv\s*\??\.\s*([A-Z][A-Z0-9_]+)\b/g;
const HAS_BEFORE = /\.has\(\s*$/;
const HAS_AFTER = /^\s*\)/;
const ENV_ACCESS_BEFORE = /\benv\s*\[\s*$/;

/** Character offsets where each line starts (0-based line index → offset). */
const lineStarts = (text: string): number[] => {
  const starts = [0];
  for (let position = 0; position < text.length; position += 1) if (text[position] === "\n") starts.push(position + 1);
  return starts;
};

const lineOf = (starts: number[], offset: number): number => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((starts[middle] as number) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
};

/** Lines (1-based) that belong to a TypeScript `type` or `interface` declaration. */
const typeDeclarationLines = (lines: string[]): Set<number> => {
  const skipped = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    if (!TYPE_DECLARATION_START.test(lines[index] as string)) continue;
    let depth = 0;
    let sawOpen = false;
    for (let cursor = index; cursor < lines.length; cursor += 1) {
      const text = lines[cursor] as string;
      skipped.add(cursor + 1);
      for (const char of text) {
        if (char === "{") {
          depth += 1;
          sawOpen = true;
        } else if (char === "}") depth -= 1;
      }
      const ended = /;\s*$/.test(text) && depth <= 0;
      if (ended || (sawOpen && depth <= 0 && !/[=|&]\s*$/.test(text))) break;
    }
  }
  return skipped;
};

/**
 * Find guarded domain values written as string literals in comparison, membership, assignment or default positions.
 * Prose (comments, template text), TypeScript type declarations and unions, and CONSTANT_CASE definitions are not hits.
 */
export const findInlineLiterals = (source: string, guarded: GuardedValues): LiteralHit[] => {
  const text = stripSource(source);
  const starts = lineStarts(text);
  const lines = text.split("\n");
  const typeLines = typeDeclarationLines(lines);
  const hits: LiteralHit[] = [];
  for (const match of text.matchAll(STRING_LITERAL)) {
    const value = match[2] as string;
    const names = guarded.get(value);
    if (!names) continue;
    const offset = match.index as number;
    const line = lineOf(starts, offset);
    if (typeLines.has(line)) continue;
    const before = text.slice(Math.max(0, offset - 120), offset);
    const after = text.slice(offset + match[0].length, offset + match[0].length + 120);
    const position = classify(before, after, text, offset, value);
    if (position) hits.push({ line, literal: value, position, suggestion: names.join(" | ") });
  }
  for (const match of text.matchAll(ENV_PROPERTY)) {
    const name = match[1] as string;
    const names = guarded.get(name)?.filter((constant) => constant.startsWith("ENV."));
    if (!names || names.length === 0) continue;
    hits.push({ line: lineOf(starts, match.index as number), literal: name, position: "env property", suggestion: names.join(" | ") });
  }
  return hits.sort((left, right) => left.line - right.line);
};

/** Values with an underscore, dash, dot, digit or capital are identifiers, never prose, so assignments of them are guarded too. */
const isIdentifierLike = (value: string): boolean => IDENTIFIER_LIKE.test(value);

const classify = (before: string, after: string, text: string, offset: number, literal: string): string | undefined => {
  const lineBefore = before.slice(before.lastIndexOf("\n") + 1);
  if (UNION_BEFORE.test(lineBefore) || UNION_AFTER.test(after.split("\n")[0] as string)) return undefined;
  if (COMPARISON_BEFORE.test(before) || COMPARISON_AFTER.test(after)) return "comparison";
  if (CASE_BEFORE.test(before) && CASE_AFTER.test(after)) return "case";
  if (ENV_ACCESS_BEFORE.test(before)) return "env access";
  if (HAS_BEFORE.test(before) && HAS_AFTER.test(after)) return "membership";
  if (insideMembershipList(text, offset)) return "membership";
  if (KEYED_VALUE_BEFORE.test(before)) return "assignment";
  if (isIdentifierLike(literal) && VALUE_BEFORE.test(before) && !NAMED_DEFINITION_BEFORE.test(before)) return "assignment";
  return undefined;
};

/** True when the literal sits in an array literal that is immediately tested with `.includes(` or wrapped by `new Set(`. */
const insideMembershipList = (text: string, offset: number): boolean => {
  const open = text.lastIndexOf("[", offset);
  if (open === -1) return false;
  const closeBefore = text.indexOf("]", open);
  if (closeBefore !== -1 && closeBefore < offset) return false;
  const close = text.indexOf("]", offset);
  if (close === -1) return false;
  const inner = text.slice(open + 1, close);
  if (/[\[\]{}()]/.test(inner.replace(/(["'])(?:(?!\1)[^\\\n])*\1/g, '""'))) return false;
  const tail = text.slice(close + 1, close + 20);
  const head = text.slice(Math.max(0, open - 60), open);
  if (NAMED_LIST_BEFORE.test(head)) return false;
  return /^\s*\.includes\(/.test(tail) || /\bnew\s+Set\s*\(\s*$/.test(head);
};

/** Format hits as `file:line: literal → constants` lines for a failure message. */
export const formatHits = (file: string, hits: readonly LiteralHit[]): string[] =>
  hits.map((hit) => `${file}:${hit.line}: "${hit.literal}" (${hit.position}) → ${hit.suggestion}`);

// ---------------------------------------------------------------------------------------------------------------------
// Import graph
// ---------------------------------------------------------------------------------------------------------------------

const IMPORT_FROM = /\b(import|export)\s+(type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']/g;

/** A static module specifier and whether it is a TypeScript type-only import (erased at compile time). */
export interface ImportRef {
  specifier: string;
  typeOnly: boolean;
}

/** Every static import or re-export of a source (comments stripped). */
export const importRefs = (source: string): ImportRef[] =>
  [...stripSource(source).matchAll(IMPORT_FROM)].map((match) => ({ specifier: match[3] as string, typeOnly: match[2] !== undefined }));

/** Every static module specifier imported or re-exported by a source (comments stripped). */
export const importSpecifiers = (source: string): string[] => importRefs(source).map((ref) => ref.specifier);

/** Repo-relative target of a relative specifier, resolving a compiled `.js` specifier to its `.ts` source when needed. */
export const resolveImport = (fromFile: string, specifier: string): string | undefined => {
  if (!specifier.startsWith(".")) return undefined;
  const target = relative(REPO_ROOT, resolve(dirname(repoPath(fromFile)), specifier)).split("\\").join("/");
  if (existsSync(repoPath(target))) return target;
  if (target.endsWith(".js") && existsSync(repoPath(target.replace(/\.js$/, ".ts")))) return target.replace(/\.js$/, ".ts");
  return target;
};

/** Directed graph file → repo-relative files it imports at run time (type-only imports ignored; only targets inside the given file set). */
export const buildImportGraph = (files: readonly string[]): Map<string, string[]> => {
  const known = new Set(files);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const targets = importRefs(readRepoFile(file))
      .filter((ref) => !ref.typeOnly)
      .map((ref) => resolveImport(file, ref.specifier))
      .filter((target): target is string => target !== undefined && known.has(target));
    graph.set(file, [...new Set(targets)]);
  }
  return graph;
};

/** First import cycle found in a graph as `a → b → … → a`, or undefined when the graph is acyclic. */
export const findCycle = (graph: ReadonlyMap<string, readonly string[]>): string[] | undefined => {
  const finished = new Set<string>();
  const path: string[] = [];
  const onPath = new Set<string>();
  const visit = (node: string): string[] | undefined => {
    if (onPath.has(node)) return [...path.slice(path.indexOf(node)), node];
    if (finished.has(node)) return undefined;
    onPath.add(node);
    path.push(node);
    for (const target of graph.get(node) ?? []) {
      const cycle = visit(target);
      if (cycle) return cycle;
    }
    path.pop();
    onPath.delete(node);
    finished.add(node);
    return undefined;
  };
  for (const node of graph.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return undefined;
};
