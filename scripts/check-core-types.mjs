/**
 * Type-check the lifecycle core (`assets/aidlc/scripts/lib/core` and `constants`) with `tsconfig.core.json`.
 * The core imports a few untyped sibling modules (`fs-safe.mjs`, `util.mjs`, `store-sqlite.mjs`); `checkJs` pulls them into the
 * program, but only diagnostics located in the two checked directories fail the run and are printed. The rest of the library is
 * checked later. Exit code: 0 clean, 1 type errors in the core, 2 the configuration itself could not be read.
 */
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const EXIT_TYPE_ERRORS = 1;
const EXIT_CONFIG_ERROR = 2;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = join(REPO_ROOT, "tsconfig.core.json");
const CHECKED_DIRECTORIES = ["assets/aidlc/scripts/lib/core", "assets/aidlc/scripts/lib/constants"].map((entry) => `${join(REPO_ROOT, entry)}${sep}`);
const inChecked = (fileName) => CHECKED_DIRECTORIES.some((dir) => resolve(fileName).startsWith(dir));

const read = ts.readConfigFile(CONFIG_PATH, ts.sys.readFile);
if (read.error) {
  console.error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  process.exit(EXIT_CONFIG_ERROR);
}
const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_ROOT);
if (parsed.errors.length > 0) {
  for (const error of parsed.errors) console.error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  process.exit(EXIT_CONFIG_ERROR);
}

// A configuration that checks nothing must not pass: checkJs has to be on and each directory has to contribute files.
const unchecked = CHECKED_DIRECTORIES.filter((dir) => !parsed.fileNames.some((fileName) => resolve(fileName).startsWith(dir)));
if (parsed.options.checkJs !== true || unchecked.length > 0) {
  if (parsed.options.checkJs !== true) console.error("tsconfig.core.json must set checkJs to true.");
  for (const dir of unchecked) console.error(`tsconfig.core.json includes no file under ${relative(REPO_ROOT, dir)}.`);
  process.exit(EXIT_CONFIG_ERROR);
}

const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
// Diagnostics without a file (compiler options, global errors) always count; file diagnostics count inside the two directories.
const owned = (diagnostic) => diagnostic.file === undefined || inChecked(diagnostic.file.fileName);
const diagnostics = ts.getPreEmitDiagnostics(program).filter(owned);

for (const diagnostic of diagnostics) {
  const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  if (diagnostic.file === undefined) { console.error(`error TS${diagnostic.code}: ${text}`); continue; }
  const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
  const where = `${relative(REPO_ROOT, diagnostic.file.fileName)}(${line + 1},${character + 1})`;
  console.error(`${where}: error TS${diagnostic.code}: ${text}`);
}
if (diagnostics.length > 0) {
  console.error(`Core type check failed: ${diagnostics.length} error(s) in the lifecycle core.`);
  process.exit(EXIT_TYPE_ERRORS);
}
