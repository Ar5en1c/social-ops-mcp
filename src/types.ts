import type { ZodRawShape } from "zod";
import type { DraftStore, PublisherRegistry } from "./approval.js";
import type { Settings } from "./config.js";

export type Env = Record<string, string | undefined>;

/** Everything a tool needs. Tests inject a mock fetch, a fixed clock and a temp state dir. */
export interface Ctx {
  env: Env;
  settings: Settings;
  fetch: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  store: DraftStore;
  publishers: PublisherRegistry;
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: ToolAnnotations;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, ctx: Ctx) => Promise<unknown>;
}

/** Read tool: calls a platform API with GET or a read-only query, never changes anything remote. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** Local-only write: touches only the draft files in the state directory. */
export const LOCAL_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/** Remote write: the one kind of tool that can post. Only publish_approved_draft uses it. */
export const REMOTE_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
