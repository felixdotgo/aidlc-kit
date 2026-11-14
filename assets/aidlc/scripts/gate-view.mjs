import { checkGate, failEntry, formatGateView, loadState, option, ownEntry, parseArguments, rootOption, validateArguments } from "./lib/runtime.mjs";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { OUTPUT_FORMAT, OUTPUT_FORMATS, TASK_STATUS } from "./lib/constants/index.mjs";

try {
  requireLocalAuthority();
  const raw = process.argv.slice(2);
  const parsed = parseArguments(raw, { valueOptions: ["--root", "--format"] });
  validateArguments(parsed, { minPositionals: 1, valueOptions: ["--format"], usage: "Usage: gate-view.mjs <task-id> [--format <format>] [--root <path>]" });
  const root = rootOption(parsed);
  const [id] = parsed.positionals;
  const state = loadState(root);
  const task = ownEntry(state.tasks, id);
  if (!task) throw new Error(`Unknown active task: ${id}`);
  if (task.status !== TASK_STATUS.BLOCKED_ON_USER) throw new Error(`Task must be blocked_on_user before presenting ${task.gate}`);
  const format = option(parsed, "--format") ?? OUTPUT_FORMAT.MARKDOWN;
  if (!OUTPUT_FORMATS.includes(format)) throw new Error("--format must be markdown, plain, or json");
  console.log(formatGateView(task, checkGate(root, state, id, task.gate), format).trimEnd());
} catch (error) { failEntry(error); }
