/**
 * Input schema fragments shared by the MCP tools. They are built once when the module loads and reused by every tool definition
 * and every per-request server, so no schema is rebuilt per request.
 */
import { z } from "zod";
import { COORDINATION_ROLES, OWNER_TOKEN_LENGTH } from "../constants/index.mjs";

const SHA1_PATTERN = /^[a-f0-9]{40}$/;
const IDEMPOTENCY_KEY_MAX_CHARS = 256;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export const ACTOR_ID_MAX_CHARS = 128;
export const ID_MAX_CHARS = 128;
export const SHORT_TEXT_MAX_CHARS = 2000;

export const workspace = z.string().min(1).max(ID_MAX_CHARS);
export const taskIdBounded = z.string().min(1).max(ID_MAX_CHARS);
export const cursor = z.number().int().nonnegative().default(0);
export const expectedRevision = z.number().int().nonnegative();
export const idempotencyKey = z.string().min(1).max(IDEMPOTENCY_KEY_MAX_CHARS);
export const ownerToken = z.string().min(OWNER_TOKEN_LENGTH.MIN).max(OWNER_TOKEN_LENGTH.MAX);
export const commitSha = z.string().regex(SHA1_PATTERN);
export const plainString = z.string();
export const intField = z.number().int();
export const boardActor = z.object({ id: z.string().min(1).max(ACTOR_ID_MAX_CHARS), role: z.enum(COORDINATION_ROLES) });
/** The fields every revisioned mutation carries. */
export const precondition = { workspace, expectedRevision, idempotencyKey };
