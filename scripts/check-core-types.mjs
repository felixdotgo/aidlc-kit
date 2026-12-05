/**
 * Type-check the lifecycle core (`assets/aidlc/scripts/lib/core` and `constants`) with `tsconfig.core.json`.
 * The core imports a few untyped sibling modules (`fs-safe.mjs`, `util.mjs`, `store-sqlite.mjs`); `checkJs` pulls them into the
 * program, but only diagnostics located in the two checked directories fail the run and are printed. The rest of the library is
 * checked later. Exit code: 0 clean, 1 type errors in the core, 2 the configuration itself could not be read.
 */
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const EXIT_TYPE_ERRORS = 1;
const EXIT_CONFIG_ERROR = 2;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = join(REPO_ROOT, "tsconfig.core.json");
const CHECKED_DIRECTORIES = ["assets/aidlc/scripts/lib/core", "assets/aidlc/scripts/lib/constants"].map((entry) => `${join(REPO_ROOT, entry)}/`);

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

const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
const owned = (diagnostic) => diagnostic.file !== undefined && CHECKED_DIRECTORIES.some((dir) => resolve(diagnostic.file.fileName).startsWith(dir));
const diagnostics = ts.getPreEmitDiagnostics(program).filter(owned);

for (const diagnostic of diagnostics) {
  const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
  const where = `${relative(REPO_ROOT, diagnostic.file.fileName)}(${line + 1},${character + 1})`;
  console.error(`${where}: error TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
}
if (diagnostics.length > 0) {
  console.error(`Core type check failed: ${diagnostics.length} error(s) in the lifecycle core.`);
  process.exit(EXIT_TYPE_ERRORS);
}
