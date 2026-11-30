import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { redact } from "./config.js";
import { ApprovalError, SocialOpsError } from "./errors.js";
import type { Ctx } from "./types.js";
import { canonicalJson, truncate } from "./util.js";

/** The only platforms that can ever be staged or published. Reddit is deliberately absent. */
export const PUBLISH_PLATFORMS = ["x", "linkedin", "instagram", "youtube"] as const;
export type PublishPlatform = (typeof PUBLISH_PLATFORMS)[number];

/** Platforms this server will never write to, enforced in code (see PublisherRegistry). */
export const READ_ONLY_PLATFORMS = ["reddit", "gsc", "github"] as const;

export const MAX_FAILED_ATTEMPTS = 5;
const DRAFT_ID_RE = /^drf_[A-Za-z0-9_-]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

export type DraftStatus = "staged" | "publishing" | "published" | "failed" | "discarded" | "locked";

export interface Draft {
  schema: 1;
  draft_id: string;
  platform: PublishPlatform;
  status: DraftStatus;
  created_at: string;
  expires_at: string;
  nonce: string;
  approval_hash: string;
  content: Record<string, unknown>;
  preview: string;
  warnings: string[];
  failed_attempts: number;
  progress?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  published_at?: string;
}

/** Per-platform publish logic. Only ever invoked by publishApprovedDraft after every gate passes. */
export interface Publisher {
  platform: PublishPlatform;
  /** Extra checks right before publishing, for example "the video file did not change". */
  revalidate?(content: Record<string, unknown>, ctx: Ctx): void | Promise<void>;
  /** Do the real API calls. Call `progress` after each irreversible remote step. */
  publish(
    ctx: Ctx,
    draft: Draft,
    progress: (patch: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown>>;
}

export class PublisherRegistry {
  private readonly map = new Map<PublishPlatform, Publisher>();

  register(publisher: Publisher): void {
    const platform: string = publisher.platform;
    if ((READ_ONLY_PLATFORMS as readonly string[]).includes(platform)) {
      throw new Error(`${platform} is read-only by design and can never have a publisher.`);
    }
    if (!(PUBLISH_PLATFORMS as readonly string[]).includes(platform)) {
      throw new Error(`Unknown publish platform: ${platform}`);
    }
    this.map.set(publisher.platform, publisher);
  }

  get(platform: string): Publisher | undefined {
    return this.map.get(platform as PublishPlatform);
  }

  platforms(): string[] {
    return [...this.map.keys()];
  }
}

/** SHA-256 over the canonical draft, or HMAC-SHA-256 when SOCIAL_OPS_APPROVAL_SECRET is set. */
export function computeApprovalHash(
  draft: Pick<Draft, "draft_id" | "platform" | "content" | "expires_at" | "nonce">,
  secret?: string,
): string {
  const payload = canonicalJson({
    v: 1,
    draft_id: draft.draft_id,
    platform: draft.platform,
    content: draft.content,
    expires_at: draft.expires_at,
    nonce: draft.nonce,
  });
  return secret
    ? createHmac("sha256", secret).update(payload).digest("hex")
    : createHash("sha256").update(payload).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (!HASH_RE.test(a) || !HASH_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export class DraftStore {
  constructor(
    readonly dir: string,
    private readonly now: () => Date,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort on filesystems without chmod */
    }
  }

  private path(id: string): string {
    if (!DRAFT_ID_RE.test(id)) throw new ApprovalError("Invalid draft_id format.", "bad_draft_id");
    return join(this.dir, `${id}.json`);
  }

  private lockPath(id: string): string {
    return join(this.dir, `${id}.lock`);
  }

  get auditPath(): string {
    return join(this.dir, "audit.jsonl");
  }

  newId(): string {
    return `drf_${randomBytes(9).toString("base64url")}`;
  }

  save(draft: Draft): void {
    const file = this.path(draft.draft_id);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(draft, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  }

  load(id: string): Draft | undefined {
    const file = this.path(id);
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Draft;
    } catch {
      throw new ApprovalError(`Draft ${id} is unreadable or corrupted. Stage it again.`, "corrupt_draft");
    }
  }

  list(): Draft[] {
    const drafts: Draft[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!/^drf_[A-Za-z0-9_-]{12}\.json$/.test(name)) continue;
      try {
        drafts.push(JSON.parse(readFileSync(join(this.dir, name), "utf8")) as Draft);
      } catch {
        /* skip unreadable files */
      }
    }
    return drafts.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  /** Atomic one-time marker. Returns false if a publish was already attempted for this draft. */
  acquirePublishLock(id: string): boolean {
    try {
      writeFileSync(this.lockPath(id), `${process.pid} ${this.now().toISOString()}\n`, { flag: "wx", mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }

  audit(event: string, fields: Record<string, unknown>): void {
    const line = JSON.stringify({ ts: this.now().toISOString(), event, ...fields });
    appendFileSync(this.auditPath, `${line}\n`, { mode: 0o600 });
  }
}

export interface StageInput {
  platform: PublishPlatform;
  content: Record<string, unknown>;
  preview: string;
  warnings: string[];
}

export interface StageResult {
  draft_id: string;
  approval_hash: string;
  platform: PublishPlatform;
  expires_at: string;
  preview: string;
  warnings: string[];
  next_step: string;
}

/** Step 1 of 2. Saves a draft locally and returns the one-time ids. Nothing is sent to any platform. */
export function stageDraft(ctx: Ctx, input: StageInput): StageResult {
  if (!(PUBLISH_PLATFORMS as readonly string[]).includes(input.platform)) {
    throw new ApprovalError(
      `${input.platform} cannot be staged. This server only stages: ${PUBLISH_PLATFORMS.join(", ")}.`,
      "platform_not_writable",
    );
  }
  const created = ctx.now();
  const expires = new Date(created.getTime() + ctx.settings.ttlMinutes * 60_000);
  const base = {
    draft_id: ctx.store.newId(),
    platform: input.platform,
    content: input.content,
    expires_at: expires.toISOString(),
    nonce: randomBytes(16).toString("hex"),
  };
  const approval_hash = computeApprovalHash(base, ctx.settings.approvalSecret);
  const draft: Draft = {
    schema: 1,
    ...base,
    status: "staged",
    created_at: created.toISOString(),
    approval_hash,
    preview: input.preview,
    warnings: input.warnings,
    failed_attempts: 0,
  };
  ctx.store.save(draft);
  ctx.store.audit("staged", {
    draft_id: draft.draft_id,
    platform: draft.platform,
    approval_hash_prefix: approval_hash.slice(0, 8),
    expires_at: draft.expires_at,
    warnings: input.warnings.length,
  });
  return {
    draft_id: draft.draft_id,
    approval_hash,
    platform: draft.platform,
    expires_at: draft.expires_at,
    preview: input.preview,
    warnings: input.warnings,
    next_step:
      "Nothing has been posted. Show this preview to the human. Only after they explicitly approve, call publish_approved_draft with draft_id, approval_hash and confirm_human_approved set to true.",
  };
}

export interface PublishArgs {
  draft_id: string;
  approval_hash: string;
  confirm_human_approved: boolean;
}

function refuse(ctx: Ctx, args: Partial<PublishArgs>, platform: string | undefined, reason: string, code: string): never {
  ctx.store.audit("publish_refused", {
    draft_id: typeof args.draft_id === "string" ? truncate(args.draft_id, 24) : undefined,
    platform,
    code,
    reason,
  });
  throw new ApprovalError(`Refused: ${reason}`, code);
}

/** Step 2 of 2. Every gate must pass before a Publisher is allowed to touch a platform API. */
export async function publishApprovedDraft(ctx: Ctx, args: PublishArgs): Promise<Record<string, unknown>> {
  // Gate 1: explicit human approval flag.
  if (args.confirm_human_approved !== true) {
    refuse(ctx, args, undefined, "confirm_human_approved must be true, and only after a human approved the preview.", "not_confirmed");
  }
  // Gate 2: well-formed id (also blocks path traversal).
  if (typeof args.draft_id !== "string" || !DRAFT_ID_RE.test(args.draft_id)) {
    refuse(ctx, args, undefined, "draft_id is not a valid draft id.", "bad_draft_id");
  }
  const draft = ctx.store.load(args.draft_id);
  if (!draft) refuse(ctx, args, undefined, `No draft ${args.draft_id}. Stage a post first.`, "not_found");

  // Gate 3: state machine. Anything but "staged" is a replay or a dead draft.
  if (draft.status !== "staged") {
    const why: Record<string, string> = {
      published: "this draft was already published. Replays are refused, stage a new draft.",
      publishing: "a publish for this draft started earlier and never confirmed. Check the platform by hand before staging again.",
      failed: "a publish for this draft failed earlier. Check the platform by hand, then stage a new draft.",
      discarded: "this draft was discarded.",
      locked: "this draft is locked after too many wrong approval hashes. Stage a new draft.",
    };
    refuse(ctx, args, draft.platform, why[draft.status] ?? `draft status is ${draft.status}.`, `status_${draft.status}`);
  }
  // Gate 4: expiry.
  if (ctx.now().getTime() > new Date(draft.expires_at).getTime()) {
    refuse(ctx, args, draft.platform, `draft expired at ${draft.expires_at}. Stage it again.`, "expired");
  }
  // Gate 5: the stored draft still matches the hash it was issued with (catches edits on disk).
  const recomputed = computeApprovalHash(draft, ctx.settings.approvalSecret);
  if (!safeEqualHex(recomputed, draft.approval_hash)) {
    refuse(ctx, args, draft.platform, "the draft was modified after staging, its content no longer matches its approval hash.", "modified");
  }
  // Gate 6: the caller must hand back the exact hash that was issued.
  if (typeof args.approval_hash !== "string" || !safeEqualHex(args.approval_hash.toLowerCase(), draft.approval_hash)) {
    draft.failed_attempts += 1;
    if (draft.failed_attempts >= MAX_FAILED_ATTEMPTS) draft.status = "locked";
    ctx.store.save(draft);
    refuse(
      ctx,
      args,
      draft.platform,
      draft.status === "locked"
        ? "wrong approval_hash too many times, the draft is now locked."
        : `approval_hash does not match (${draft.failed_attempts}/${MAX_FAILED_ATTEMPTS} attempts).`,
      "wrong_hash",
    );
  }

  const publisher = ctx.publishers.get(draft.platform);
  if (!publisher) refuse(ctx, args, draft.platform, `no publisher exists for ${draft.platform}.`, "no_publisher");

  try {
    await publisher.revalidate?.(draft.content, ctx);
  } catch (err) {
    refuse(ctx, args, draft.platform, err instanceof Error ? err.message : String(err), "revalidate_failed");
  }

  // Dry run: every gate passed, nothing is sent and the draft stays publishable.
  if (ctx.settings.dryRun) {
    ctx.store.audit("publish_dry_run", { draft_id: draft.draft_id, platform: draft.platform });
    return {
      dry_run: true,
      published: false,
      draft_id: draft.draft_id,
      platform: draft.platform,
      message: "SOCIAL_OPS_DRY_RUN is on. All approval checks passed, nothing was sent to the platform.",
      preview: draft.preview,
    };
  }

  // Write-ahead: the lock and the "publishing" status are on disk before any API call,
  // so a crash can never lead to a second publish of the same draft.
  if (!ctx.store.acquirePublishLock(draft.draft_id)) {
    refuse(ctx, args, draft.platform, "a publish was already started for this draft.", "locked_in_progress");
  }
  draft.status = "publishing";
  ctx.store.save(draft);
  ctx.store.audit("publish_started", {
    draft_id: draft.draft_id,
    platform: draft.platform,
    approval_hash_prefix: draft.approval_hash.slice(0, 8),
  });

  const progress = (patch: Record<string, unknown>): void => {
    draft.progress = { ...draft.progress, ...patch };
    ctx.store.save(draft);
  };

  try {
    const result = await publisher.publish(ctx, draft, progress);
    draft.status = "published";
    draft.result = result;
    draft.published_at = ctx.now().toISOString();
    ctx.store.save(draft);
    ctx.store.audit("published", { draft_id: draft.draft_id, platform: draft.platform, result });
    return { published: true, draft_id: draft.draft_id, platform: draft.platform, ...result };
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : String(err), ctx.env);
    draft.status = "failed";
    draft.error = message;
    ctx.store.save(draft);
    ctx.store.audit("publish_failed", {
      draft_id: draft.draft_id,
      platform: draft.platform,
      error: message,
      progress: draft.progress,
    });
    const partial = draft.progress && Object.keys(draft.progress).length > 0 ? ` Partial progress: ${JSON.stringify(draft.progress)}.` : "";
    throw new SocialOpsError(
      `Publish failed: ${message}${partial} The draft is closed so nothing can double post. Check the platform by hand, then stage a new draft if needed.`,
      "publish_failed",
    );
  }
}

/** Discard a staged draft. Only drafts that never started publishing can be discarded. */
export function discardDraft(ctx: Ctx, draftId: string): { draft_id: string; status: DraftStatus } {
  const draft = ctx.store.load(draftId);
  if (!draft) throw new ApprovalError(`No draft ${draftId}.`, "not_found");
  if (draft.status !== "staged") {
    throw new ApprovalError(`Draft ${draftId} is ${draft.status} and cannot be discarded.`, "not_discardable");
  }
  draft.status = "discarded";
  ctx.store.save(draft);
  ctx.store.audit("discarded", { draft_id: draftId, platform: draft.platform });
  return { draft_id: draftId, status: draft.status };
}
