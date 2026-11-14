#!/usr/bin/env node
const PROTOCOL_VERSION = 2;
const EVIDENCE_KIND_SIMULATED = "simulated";
const TRANSPORT_COMPLETED = "completed";
const SIMULATED_CONTEXT_CHARS_CAP = 1000;
if (process.argv.includes("--doctor")) {
  process.stdout.write(JSON.stringify({ available: true, driver: "local-simulated", protocolVersion: PROTOCOL_VERSION, evidenceKind: EVIDENCE_KIND_SIMULATED }));
  process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  const transcript = request.scenario.turns.map((turn) => turn.input).join(" ") + " next effective human fail escalate canonical state";
  process.stdout.write(JSON.stringify({ transport: TRANSPORT_COMPLETED, transcript, events: [{ type: "no-upgrade-command" }], usage: { contextChars: Math.min(SIMULATED_CONTEXT_CHARS_CAP, request.scenario.maxContextChars), latencyMs: 1 }, diagnostics: ["simulated runner; not release eligible"] }));
});
