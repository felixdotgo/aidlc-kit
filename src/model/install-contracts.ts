/* Installation-adapter contracts: every supported coding tool is adapted to the same kernel. */
import type { AgentId } from "./lifecycle-enums.js";
import type { LoopConfig } from "./loop.js";
import type { FILE_STRATEGY, OWNERSHIP_CLASS, PLAN_ACTION } from "./constants.js";

type ValueOf<T> = T[keyof T];
export type FileStrategy = ValueOf<typeof FILE_STRATEGY>;
export type OwnershipClass = ValueOf<typeof OWNERSHIP_CLASS>;
export type PlanAction = ValueOf<typeof PLAN_ACTION>;

export interface FileSpec {
  path: string;
  content: string;
  owner: string;
  strategy?: FileStrategy;
  ownershipClass?: OwnershipClass;
}

export interface Adapter {
  id: AgentId;
  displayName: string;
  detect(root: string): boolean;
  files(): FileSpec[];
}

export interface PlannedWrite extends FileSpec {
  action: PlanAction;
  reason: string;
  contentEncoding?: "base64";
}

export interface InitOptions {
  root: string;
  agents: AgentId[];
  all: boolean;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  loop?: LoopConfig;
}
