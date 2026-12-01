import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILD_START_GATE, GATE, GATE_META, GATE_TARGET, PHASE, PHASES, PHASE_GATE, PHASE_SPEC, gateBefore, gateMetaMap, gateTargetMap, phaseGateMap
} from "../../src/model/constants.js";

type Spec = Record<string, { gate: string; next: string | null; gateMeta: { icon: string; title: string; action: string } | null }>;
const spec = PHASE_SPEC as unknown as Spec;

test("PHASE_SPEC covers exactly the phases, with valid gates, and chains from the first phase to done", () => {
  assert.deepEqual(Object.keys(spec), [...PHASES]);
  for (const entry of Object.values(spec)) assert.ok((Object.values(GATE) as string[]).includes(entry.gate));
  assert.deepEqual(PHASE_GATE, Object.fromEntries(Object.entries(spec).map(([phase, entry]) => [phase, entry.gate])));
  const visited: string[] = [];
  let phase: string | null = Object.keys(spec)[0] ?? null;
  while (phase) {
    visited.push(phase);
    phase = spec[phase]?.next ?? null;
  }
  assert.deepEqual(visited, [...PHASES]);
  assert.equal(visited.at(-1), PHASE.DONE);
});

test("derived gate target map equals the former literal map", () => {
  assert.deepEqual({ ...GATE_TARGET }, {
    [GATE.G0_CONFIRM]: PHASE.PLAN,
    [GATE.G1_REVIEW]: PHASE.BUILD,
    [GATE.G2_CODEREVIEW]: PHASE.WRAP
  });
  assert.equal(BUILD_START_GATE, GATE.G1_REVIEW);
});

test("derived gate metadata equals the former literal GATE_META", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(GATE_META)), {
    [GATE.G0_CONFIRM]: {
      icon: "🟢",
      title: "Review step · Confirm requirements",
      action: "Reply `ok` to confirm requirements, or state changes."
    },
    [GATE.G1_REVIEW]: {
      icon: "🔵",
      title: "Review step · Approve plan",
      action: "Reply `approve` to approve the plan and start implementation, or state decision changes."
    },
    [GATE.G2_CODEREVIEW]: {
      icon: "🟣",
      title: "Review step · Review implementation",
      action: "Approve the implementation to complete the task, or point out what to fix."
    }
  });
});

test("an extra phase added to a copy of the table appears in every derived map", () => {
  const extra = { gate: "G3_extra", next: PHASE.WRAP, gateMeta: { icon: "x", title: "t", action: "a" } };
  const variant = { ...spec, review: extra, [PHASE.BUILD]: { ...spec[PHASE.BUILD], next: "review" } };
  assert.equal(phaseGateMap(variant).review, "G3_extra");
  assert.equal(gateTargetMap(variant).G3_extra, PHASE.WRAP);
  assert.equal(gateTargetMap(variant)[GATE.G2_CODEREVIEW], "review");
  assert.deepEqual(gateMetaMap(variant).G3_extra, extra.gateMeta);
  assert.equal(gateBefore(variant, "review"), GATE.G2_CODEREVIEW);
});
