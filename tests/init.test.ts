import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { PLATFORMS } from "../src/status.js";
import {
  SERVER_VARS,
  STEPS,
  buildCheckReport,
  envValueProblem,
  findGitRoot,
  generateApprovalSecret,
  mcpJsonSnippet,
  parseEnvText,
  parseInitArgs,
  quoteEnvValue,
  renderEnvFile,
  resolveEnvFile,
  runInit,
  secretStrength,
  writeEnvFileSecure,
  type InitDeps,
  type Prompter,
} from "../src/init.js";
import { tempDir } from "./helpers.js";

const SERVER_ENTRY = "/opt/social-ops-mcp/dist/index.js";
const mode = (p: string) => statSync(p).mode & 0o777;

/** Feeds scripted answers. Returns null (end of input) once the script runs out. Records every question. */
function scripted(answers: string[]): Prompter & { asked: string[]; secretAsked: string[] } {
  const queue = [...answers];
  const asked: string[] = [];
  const secretAsked: string[] = [];
  return {
    asked,
    secretAsked,
    async ask(q) {
      asked.push(q);
      return queue.length ? (queue.shift() as string) : null;
    },
    async askSecret(q) {
      secretAsked.push(q);
      return queue.length ? (queue.shift() as string) : null;
    },
    close() {},
  };
}

function harness(opts: { answers?: string[]; env?: Record<string, string>; home?: string } = {}) {
  const home = opts.home ?? tempDir("social-ops-home-");
  const out: string[] = [];
  const err: string[] = [];
  const prompter = scripted(opts.answers ?? []);
  const deps: InitDeps = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    home,
    env: opts.env ?? {},
    serverEntry: SERVER_ENTRY,
    prompter,
    random: () => Buffer.alloc(32, 0xab),
  };
  return { deps, out, err, home, prompter, all: () => [...out, ...err, ...prompter.asked, ...prompter.secretAsked].join("\n") };
}

const STRONG = "ab".repeat(32);

describe("generateApprovalSecret", () => {
  it("is 32 random bytes as 64 hex characters, different each time", () => {
    const a = generateApprovalSecret();
    const b = generateApprovalSecret();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
  it("asks the generator for exactly 32 bytes", () => {
    let asked = 0;
    const s = generateApprovalSecret((n) => {
      asked = n;
      return Buffer.alloc(n, 1);
    });
    expect(asked).toBe(32);
    expect(s).toBe("01".repeat(32));
  });
  it("grades strength", () => {
    expect(secretStrength(undefined)).toBe("missing");
    expect(secretStrength("  ")).toBe("missing");
    expect(secretStrength("short")).toBe("weak");
    expect(secretStrength("x".repeat(40))).toBe("ok");
    expect(secretStrength(STRONG)).toBe("strong");
  });
});

describe("env serialisation", () => {
  const tricky = ["plain-token_1.2/3=", "has space", "hash # inside", "it's quoted", 'say "hi"', "https://example.com/a?b=c&d=e", "sc-domain:example.com", "trailing ", "$dollar"];
  it("round-trips through Node's own dotenv parser, the one the server uses", () => {
    for (const value of tricky) {
      const line = `K=${quoteEnvValue(value)}`;
      expect(parseEnv(line).K, line).toBe(value);
    }
  });
  it("rejects values it can't store safely", () => {
    expect(envValueProblem("a\nb")).toMatch(/line break/);
    expect(envValueProblem(`it's "both"`)).toMatch(/not supported/);
    expect(envValueProblem("fine value")).toBeUndefined();
  });
  it("renders sections, drops empties, keeps unknown variables and ends with one newline", () => {
    const text = renderEnvFile({
      SOCIAL_OPS_APPROVAL_SECRET: STRONG,
      SOCIAL_OPS_DRY_RUN: "1",
      GITHUB_TOKEN: "ghp_x",
      X_BEARER_TOKEN: "",
      CUSTOM_THING: "keep me",
    });
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).toContain("# ---- Server behaviour ----");
    expect(text).not.toContain("X_BEARER_TOKEN");
    expect(parseEnvText(text)).toEqual({
      SOCIAL_OPS_APPROVAL_SECRET: STRONG,
      SOCIAL_OPS_DRY_RUN: "1",
      GITHUB_TOKEN: "ghp_x",
      CUSTOM_THING: "keep me",
    });
    expect(text.indexOf("SOCIAL_OPS_APPROVAL_SECRET")).toBeLessThan(text.indexOf("GITHUB_TOKEN"));
    expect(text.indexOf("GITHUB_TOKEN")).toBeLessThan(text.indexOf("CUSTOM_THING"));
  });
});

describe("wizard definition stays in sync with the server", () => {
  const known = new Set<string>([
    ...PLATFORMS.flatMap((p) => [...p.read.flat(), ...(p.write?.flat() ?? []), ...(p.other ?? [])]),
    ...SERVER_VARS,
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
  ]);
  const example = readFileSync(join(import.meta.dirname, "..", ".env.example"), "utf8");
  const exampleNames = new Set([...example.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1] as string));

  it("only asks for variables the server reads and .env.example documents", () => {
    for (const step of STEPS) {
      for (const v of step.vars) {
        expect(known.has(v.name), `${v.name} unknown to status.ts`).toBe(true);
        expect(exampleNames.has(v.name), `${v.name} missing from .env.example`).toBe(true);
      }
    }
  });
  it("covers every platform, each platform step points at a real platform", () => {
    const covered = STEPS.map((s) => s.platform).filter(Boolean);
    expect(covered.sort()).toEqual(PLATFORMS.map((p) => p.id).sort());
  });
  it("marks every secret-named variable as secret", async () => {
    const { SECRET_ENV_NAMES } = await import("../src/config.js");
    const secret = new Set(SECRET_ENV_NAMES as readonly string[]);
    for (const step of STEPS) for (const v of step.vars) if (secret.has(v.name) && v.name !== "SOCIAL_OPS_APPROVAL_SECRET") expect(v.secret, v.name).toBe(true);
  });
  it("Reddit is read-only: nothing posting related is asked", () => {
    const reddit = STEPS.find((s) => s.id === "reddit");
    expect(reddit?.name).toMatch(/read-only/);
    expect(reddit?.vars.map((v) => v.name)).toEqual(["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USER_AGENT"]);
  });
});

describe("argument parsing", () => {
  it("parses flags", () => {
    expect(parseInitArgs(["--check", "--non-interactive", "--json", "--file", "/x/.env", "--require", "x, GitHub"])).toMatchObject({
      check: true,
      nonInteractive: true,
      json: true,
      envFile: "/x/.env",
      require: ["x", "github"],
    });
  });
  it("rejects unknown flags, unknown platforms and flags used out of context", () => {
    expect(() => parseInitArgs(["--bogus"])).toThrow(/Unknown option/);
    expect(() => parseInitArgs(["stray"])).toThrow();
    expect(() => parseInitArgs(["--check", "--require", "myspace"])).toThrow(/Unknown platform/);
    expect(() => parseInitArgs(["--require", "x"])).toThrow(/only makes sense with --check/);
    expect(() => parseInitArgs(["--json"])).toThrow(/only makes sense with --check/);
  });
});

describe("git guard and secure writes", () => {
  it("finds a git root above a path that doesn't exist yet", () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    expect(findGitRoot(join(repo, "a", "b", ".env"))).toBe(repo);
  });
  it("accepts a .git file too (worktrees and submodules)", () => {
    const repo = tempDir();
    writeFileSync(join(repo, ".git"), "gitdir: /elsewhere");
    expect(findGitRoot(join(repo, ".env"))).toBe(repo);
  });
  it("returns undefined outside a repo", () => {
    expect(findGitRoot(join(tempDir(), "x", ".env"))).toBeUndefined();
  });

  it("creates the directory 0700 and the file 0600 even under a permissive umask", () => {
    const old = process.umask(0);
    try {
      const path = join(tempDir(), "state", ".env");
      writeEnvFileSecure(path, "A=1\n");
      expect(mode(path)).toBe(0o600);
      expect(mode(join(path, ".."))).toBe(0o700);
      expect(readFileSync(path, "utf8")).toBe("A=1\n");
    } finally {
      process.umask(old);
    }
  });
  it("replaces an existing loose file, tightens it and leaves no temp file behind", () => {
    const dir = tempDir();
    const path = join(dir, ".env");
    writeFileSync(path, "OLD=1\n", { mode: 0o644 });
    chmodSync(path, 0o644);
    writeEnvFileSecure(path, "NEW=1\n");
    expect(mode(path)).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("NEW=1\n");
    expect(readdirSync(dir)).toEqual([".env"]);
  });
});

describe("init interactive wizard", () => {
  // Answer order for a fresh run: dry-run? then one yes/no per step (8 steps).
  const skipAllSteps = ["y", ...Array(STEPS.length).fill("n")];

  it("fresh setup: generates the secret, writes mode 600, prints the snippet, never prints values", async () => {
    // dry run yes, GitHub yes then token, everything else no
    const typedToken = "ghp_TYPED_SECRET_VALUE_123456";
    const h = harness({ answers: ["y", "y", typedToken, ...Array(STEPS.length - 1).fill("n"), "y"] });
    const code = await runInit([], h.deps);
    const file = join(h.home, ".social-ops-mcp", ".env");
    expect(code).toBe(0);
    expect(mode(file)).toBe(0o600);
    expect(mode(join(h.home, ".social-ops-mcp"))).toBe(0o700);
    const written = parseEnvText(readFileSync(file, "utf8"));
    expect(written).toEqual({ SOCIAL_OPS_APPROVAL_SECRET: STRONG, SOCIAL_OPS_DRY_RUN: "1", GITHUB_TOKEN: typedToken });
    // The typed token was asked for through the hidden prompt.
    expect(h.prompter.secretAsked.some((q) => q.includes("GITHUB_TOKEN"))).toBe(true);
    // No secret value reaches output or any prompt text.
    const everything = h.all();
    expect(everything).not.toContain(typedToken);
    expect(everything).not.toContain(STRONG);
    // The snippet points the server at the env file.
    const joined = h.out.join("\n");
    expect(joined).toContain(`"SOCIAL_OPS_ENV_FILE": "${file}"`);
    expect(joined).toContain("claude mcp add-json social-ops-mcp");
    expect(joined).toContain("Antigravity");
  });

  it("walks every platform when answered yes, with validation and re-prompting", async () => {
    const answers = [
      "n", // dry run off
      // github
      "y", "ghp_abc",
      // google client
      "y", "client-id-1", "client-secret-1",
      // gsc: bad site url first, then good
      "y", "refresh-gsc", "not a url", "sc-domain:example.com",
      // youtube
      "y", "refresh-yt",
      // linkedin
      "y", "li-token", "bad-urn", "urn:li:person:abc123", "202611",
      // instagram
      "y", "ig-token", "abc", "17841400000000000", "graph.instagram.com",
      // reddit
      "y", "rid", "rsecret", "social-ops-mcp/0.1 by u/test",
      // x
      "y", "x-user", "x-bearer",
      // write
      "y",
    ];
    const h = harness({ answers });
    expect(await runInit([], h.deps)).toBe(0);
    const w = parseEnvText(readFileSync(join(h.home, ".social-ops-mcp", ".env"), "utf8"));
    expect(w).toMatchObject({
      GITHUB_TOKEN: "ghp_abc",
      GOOGLE_CLIENT_ID: "client-id-1",
      GOOGLE_CLIENT_SECRET: "client-secret-1",
      GSC_REFRESH_TOKEN: "refresh-gsc",
      GSC_SITE_URL: "sc-domain:example.com",
      YOUTUBE_REFRESH_TOKEN: "refresh-yt",
      LINKEDIN_ACCESS_TOKEN: "li-token",
      LINKEDIN_AUTHOR_URN: "urn:li:person:abc123",
      LINKEDIN_API_VERSION: "202611",
      INSTAGRAM_ACCESS_TOKEN: "ig-token",
      INSTAGRAM_USER_ID: "17841400000000000",
      INSTAGRAM_GRAPH_HOST: "graph.instagram.com",
      REDDIT_CLIENT_ID: "rid",
      REDDIT_CLIENT_SECRET: "rsecret",
      REDDIT_USER_AGENT: "social-ops-mcp/0.1 by u/test",
      X_ACCESS_TOKEN: "x-user",
      X_BEARER_TOKEN: "x-bearer",
    });
    expect(w.SOCIAL_OPS_DRY_RUN).toBeUndefined();
    expect(h.out.join("\n")).toContain("Expected the numeric account id.");
    // Every secret var went through the hidden prompt.
    for (const name of ["GITHUB_TOKEN", "GOOGLE_CLIENT_SECRET", "GSC_REFRESH_TOKEN", "YOUTUBE_REFRESH_TOKEN", "LINKEDIN_ACCESS_TOKEN", "INSTAGRAM_ACCESS_TOKEN", "REDDIT_CLIENT_SECRET", "X_ACCESS_TOKEN", "X_BEARER_TOKEN"]) {
      expect(h.prompter.secretAsked.some((q) => q.includes(name)), name).toBe(true);
    }
    // And no typed secret shows up anywhere in output.
    for (const secret of ["ghp_abc", "client-secret-1", "refresh-gsc", "refresh-yt", "li-token", "ig-token", "rsecret", "x-user", "x-bearer"]) expect(h.all()).not.toContain(secret);
  });

  it("existing file: Enter keeps values, '-' clears, a typed value replaces, unknown vars survive, nothing leaks", async () => {
    const h = harness();
    const dir = join(h.home, ".social-ops-mcp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".env");
    writeFileSync(
      file,
      [`SOCIAL_OPS_APPROVAL_SECRET=${"cd".repeat(32)}`, "SOCIAL_OPS_DRY_RUN=1", "GITHUB_TOKEN=ghp_EXISTING_TOKEN_999", "X_ACCESS_TOKEN=x-EXISTING-TOKEN-999", "X_BEARER_TOKEN=bearer-EXISTING-999", "MY_OWN_VAR=hello"].join("\n"),
      { mode: 0o600 },
    );
    const answers = [
      "u", // update
      "n", // keep the approval secret
      // dry run is already set: not asked
      "y", "ghp_REPLACEMENT_TOKEN_000", // github: review, replace
      "n", "n", "n", "n", "n", "n", // google gsc youtube linkedin instagram reddit: skip
      "y", "", "-", // x: keep access token, clear the bearer
      "y", // write
    ];
    const sp = scripted(answers);
    h.deps.prompter = sp;
    expect(await runInit([], h.deps)).toBe(0);
    const w = parseEnvText(readFileSync(file, "utf8"));
    expect(w.SOCIAL_OPS_APPROVAL_SECRET).toBe("cd".repeat(32));
    expect(w.GITHUB_TOKEN).toBe("ghp_REPLACEMENT_TOKEN_000");
    expect(w.X_ACCESS_TOKEN).toBe("x-EXISTING-TOKEN-999");
    expect(w.X_BEARER_TOKEN).toBeUndefined();
    expect(w.MY_OWN_VAR).toBe("hello");
    expect(mode(file)).toBe(0o600);
    const everything = [...h.out, ...h.err, ...sp.asked, ...sp.secretAsked].join("\n");
    for (const v of ["ghp_EXISTING_TOKEN_999", "ghp_REPLACEMENT_TOKEN_000", "x-EXISTING-TOKEN-999", "bearer-EXISTING-999", "cd".repeat(32)]) expect(everything).not.toContain(v);
    expect(h.out.join("\n")).toMatch(/cleared\s+X_BEARER_TOKEN/);
    expect(h.out.join("\n")).toMatch(/changed\s+GITHUB_TOKEN/);
  });

  it("rotating an existing approval secret needs an explicit yes", async () => {
    const h = harness();
    const dir = join(h.home, ".social-ops-mcp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".env");
    writeFileSync(file, `SOCIAL_OPS_APPROVAL_SECRET=${"cd".repeat(32)}\nSOCIAL_OPS_DRY_RUN=1\n`, { mode: 0o600 });
    h.deps.prompter = scripted(["u", "y", ...Array(STEPS.length).fill("n"), "y"]);
    expect(await runInit([], h.deps)).toBe(0);
    expect(parseEnvText(readFileSync(file, "utf8")).SOCIAL_OPS_APPROVAL_SECRET).toBe(STRONG); // stub random
  });

  it("abort leaves an existing file byte for byte unchanged", async () => {
    const h = harness({ answers: ["a"] });
    const dir = join(h.home, ".social-ops-mcp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".env");
    const body = "GITHUB_TOKEN=keepme\n# my comment\n";
    writeFileSync(file, body, { mode: 0o600 });
    expect(await runInit([], h.deps)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(body);
  });

  it("rewrite from scratch only happens after typing 'discard'", async () => {
    const make = () => {
      const h = harness();
      const dir = join(h.home, ".social-ops-mcp");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, ".env");
      writeFileSync(file, "GITHUB_TOKEN=old\nX_ACCESS_TOKEN=oldx\n", { mode: 0o600 });
      return { h, file };
    };
    const wrong = make();
    wrong.h.deps.prompter = scripted(["r", "yes please"]);
    expect(await runInit([], wrong.h.deps)).toBe(1);
    expect(readFileSync(wrong.file, "utf8")).toBe("GITHUB_TOKEN=old\nX_ACCESS_TOKEN=oldx\n");

    const right = make();
    right.h.deps.prompter = scripted(["r", "discard", ...skipAllSteps, "y"]);
    expect(await runInit([], right.h.deps)).toBe(0);
    expect(parseEnvText(readFileSync(right.file, "utf8"))).toEqual({ SOCIAL_OPS_APPROVAL_SECRET: STRONG, SOCIAL_OPS_DRY_RUN: "1" });
  });

  it("tightens a loose existing file when saving", async () => {
    const h = harness();
    const dir = join(h.home, ".social-ops-mcp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".env");
    writeFileSync(file, `SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\nSOCIAL_OPS_DRY_RUN=1\n`);
    chmodSync(file, 0o644);
    h.deps.prompter = scripted(["u", "n", ...Array(STEPS.length).fill("n"), "y"]);
    expect(await runInit([], h.deps)).toBe(0);
    expect(mode(file)).toBe(0o600);
    expect(h.out.join("\n")).toMatch(/permissions are 644/);
  });

  it("refuses an env file inside a git repo and writes nothing", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    const h = harness({ answers: skipAllSteps });
    const file = join(repo, "nested", ".env");
    expect(await runInit(["--file", file], h.deps)).toBe(2);
    expect(existsSync(join(repo, "nested"))).toBe(false);
    expect(h.err.join("\n")).toMatch(/inside the git repository/);
    expect(h.prompter.asked).toHaveLength(0);
  });

  it("writes nothing when input ends before the wizard finishes", async () => {
    const h = harness({ answers: ["y", "y"] }); // dry run yes, GitHub yes, then EOF
    expect(await runInit([], h.deps)).toBe(1);
    expect(existsSync(join(h.home, ".social-ops-mcp", ".env"))).toBe(false);
    expect(h.err.join("\n")).toMatch(/Nothing was written/);
  });

  it("declining the final write leaves the disk untouched", async () => {
    const h = harness({ answers: [...skipAllSteps, "n"] });
    expect(await runInit([], h.deps)).toBe(1);
    expect(existsSync(join(h.home, ".social-ops-mcp", ".env"))).toBe(false);
  });

  it("honours SOCIAL_OPS_ENV_FILE and ~ expansion for the target path", async () => {
    const h = harness({ answers: [...skipAllSteps, "y"] });
    h.deps.env = { SOCIAL_OPS_ENV_FILE: "~/custom/social.env" };
    expect(await runInit([], h.deps)).toBe(0);
    expect(existsSync(join(h.home, "custom", "social.env"))).toBe(true);
  });
});

describe("init --non-interactive", () => {
  it("bootstraps a missing file with a generated secret and dry run on, never prompting", async () => {
    const h = harness();
    expect(await runInit(["--non-interactive"], h.deps)).toBe(0);
    const file = join(h.home, ".social-ops-mcp", ".env");
    expect(mode(file)).toBe(0o600);
    expect(parseEnvText(readFileSync(file, "utf8"))).toEqual({ SOCIAL_OPS_APPROVAL_SECRET: STRONG, SOCIAL_OPS_DRY_RUN: "1" });
    expect(h.prompter.asked).toHaveLength(0);
    expect(h.all()).not.toContain(STRONG);
    expect(h.out.join("\n")).toContain("SOCIAL_OPS_ENV_FILE");
  });

  it("adds only a missing secret and never touches existing values", async () => {
    const h = harness();
    const dir = join(h.home, ".social-ops-mcp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".env");
    writeFileSync(file, "GITHUB_TOKEN=ghp_keep\nSOCIAL_OPS_DRY_RUN=\n", { mode: 0o600 });
    expect(await runInit(["--non-interactive"], h.deps)).toBe(0);
    expect(parseEnvText(readFileSync(file, "utf8"))).toEqual({ GITHUB_TOKEN: "ghp_keep", SOCIAL_OPS_APPROVAL_SECRET: STRONG });
  });

  it("is a no-op the second time and keeps a secret that already exists", async () => {
    const h = harness();
    await runInit(["--non-interactive"], h.deps);
    const file = join(h.home, ".social-ops-mcp", ".env");
    const before = readFileSync(file, "utf8");
    h.deps.random = () => Buffer.alloc(32, 0x01);
    expect(await runInit(["--non-interactive"], h.deps)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(h.out.join("\n")).toMatch(/No changes needed/);
  });

  it("refuses to bootstrap inside a git repo", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    const h = harness();
    expect(await runInit(["--non-interactive", "--file", join(repo, ".env")], h.deps)).toBe(2);
    expect(existsSync(join(repo, ".env"))).toBe(false);
  });
});

describe("init --check", () => {
  function envAt(body: string, fileMode = 0o600) {
    const h = harness();
    const file = join(tempDir(), ".env");
    writeFileSync(file, body, { mode: fileMode });
    chmodSync(file, fileMode);
    return { h, file };
  }

  it("passes on a healthy file and prints no values", async () => {
    const { h, file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\nSOCIAL_OPS_DRY_RUN=1\nGITHUB_TOKEN=ghp_SHOULD_NOT_PRINT\n`);
    expect(await runInit(["--check", "--non-interactive", "--file", file], h.deps)).toBe(0);
    const text = h.out.join("\n");
    expect(text).toMatch(/permissions: 600/);
    expect(text).toMatch(/approval secret: strong/);
    expect(text).toMatch(/github\s+configured/);
    expect(text.trimEnd().endsWith("OK")).toBe(true);
    expect(h.all()).not.toContain("ghp_SHOULD_NOT_PRINT");
    expect(h.all()).not.toContain(STRONG);
  });

  it("fails when the file is missing", async () => {
    const h = harness();
    expect(await runInit(["--check", "--file", join(tempDir(), "nope.env")], h.deps)).toBe(1);
    expect(h.out.join("\n")).toMatch(/does not exist/);
  });

  it("fails on loose permissions and does not fix them (read-only)", async () => {
    const { h, file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\n`, 0o644);
    expect(await runInit(["--check", "--file", file], h.deps)).toBe(1);
    expect(h.out.join("\n")).toMatch(/Permissions are 644/);
    expect(mode(file)).toBe(0o644);
  });

  it("fails when the file sits inside a git repo", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    const file = join(repo, ".env");
    writeFileSync(file, `SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\n`, { mode: 0o600 });
    const h = harness();
    expect(await runInit(["--check", "--file", file], h.deps)).toBe(1);
    expect(h.out.join("\n")).toMatch(/inside a git repository/);
  });

  it("fails without an approval secret and only warns on a weak one", async () => {
    const missing = envAt("GITHUB_TOKEN=x\n");
    expect(await runInit(["--check", "--file", missing.file], missing.h.deps)).toBe(1);
    const weak = envAt("SOCIAL_OPS_APPROVAL_SECRET=short\nSOCIAL_OPS_DRY_RUN=1\n");
    expect(await runInit(["--check", "--file", weak.file], weak.h.deps)).toBe(0);
    expect(weak.h.out.join("\n")).toMatch(/warning: SOCIAL_OPS_APPROVAL_SECRET is shorter/);
  });

  it("--require fails until the platform is configured", async () => {
    const { h, file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\nGITHUB_TOKEN=ghp_x\n`);
    expect(await runInit(["--check", "--file", file, "--require", "github"], h.deps)).toBe(0);
    const h2 = harness();
    expect(await runInit(["--check", "--file", file, "--require", "github,x"], h2.deps)).toBe(1);
    expect(h2.out.join("\n")).toMatch(/Required platform x is not configured \(missing X_ACCESS_TOKEN\)/);
  });

  it("warns when dry run is off", () => {
    const { file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\n`);
    expect(buildCheckReport(file, []).warnings.join(" ")).toMatch(/DRY_RUN is off/);
  });

  it("--json gives a parseable report with names and statuses only", async () => {
    const { h, file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\nSOCIAL_OPS_DRY_RUN=1\nX_ACCESS_TOKEN=x-SECRET-VALUE-1\n`);
    expect(await runInit(["--check", "--json", "--file", file], h.deps)).toBe(0);
    const report = JSON.parse(h.out.join("\n"));
    expect(report).toMatchObject({ ok: true, approval_secret: "strong", dry_run: true, permissions: "600" });
    expect(report.platforms.find((p: any) => p.platform === "x").status).toBe("configured");
    expect(JSON.stringify(report)).not.toContain("x-SECRET-VALUE-1");
    expect(JSON.stringify(report)).not.toContain(STRONG);
  });

  it("check never writes: content and mtime stay the same", async () => {
    const { h, file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\n`);
    const before = statSync(file).mtimeMs;
    const body = readFileSync(file, "utf8");
    await runInit(["--check", "--non-interactive", "--file", file], h.deps);
    expect(statSync(file).mtimeMs).toBe(before);
    expect(readFileSync(file, "utf8")).toBe(body);
  });

  it("falls back to SOCIAL_OPS_ENV_FILE from the environment", async () => {
    const { h, file } = envAt(`SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\nSOCIAL_OPS_DRY_RUN=1\n`);
    h.deps.env = { SOCIAL_OPS_ENV_FILE: file };
    expect(await runInit(["--check"], h.deps)).toBe(0);
    expect(h.out.join("\n")).toContain(`Env file: ${file}`);
  });

  it("catches a symlink pointing into a git repo during --check", async () => {
    const h = harness();
    const repo = join(h.home, "myrepo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const realEnv = join(repo, ".env");
    writeFileSync(realEnv, `SOCIAL_OPS_APPROVAL_SECRET=${STRONG}\nSOCIAL_OPS_DRY_RUN=1\n`, { mode: 0o600 });
    const linkDir = join(h.home, "outside");
    mkdirSync(linkDir, { recursive: true });
    const linkEnv = join(linkDir, ".env");
    symlinkSync(realEnv, linkEnv);

    const report = buildCheckReport(linkEnv, []);
    expect(report.ok).toBe(false);
    expect(report.inside_git_repo).toBeTruthy();
    expect(report.problems.some((p) => p.includes("inside a git repository"))).toBe(true);
    expect(report.warnings.some((w) => w.includes("symlink"))).toBe(true);
    expect(await runInit(["--check", "--file", linkEnv], h.deps)).toBe(1);
  });

  it("refuses to overwrite a symlink instead of silently replacing it with a regular file", () => {
    const dir = tempDir();
    const realEnv = join(dir, "real.env");
    const linkEnv = join(dir, "link.env");
    writeFileSync(realEnv, "GITHUB_TOKEN=original\n", { mode: 0o600 });
    symlinkSync(realEnv, linkEnv);

    expect(() => writeEnvFileSecure(linkEnv, "GITHUB_TOKEN=new\n")).toThrow(/symlink/);
    expect(lstatSync(linkEnv).isSymbolicLink()).toBe(true);
    expect(readFileSync(realEnv, "utf8")).toBe("GITHUB_TOKEN=original\n");
  });
});

describe("snippets and help", () => {
  it("--print-config prints valid JSON pointing SOCIAL_OPS_ENV_FILE at the file and touches no disk", async () => {
    const h = harness();
    const file = join(h.home, "x", ".env");
    expect(await runInit(["--print-config", "--file", file], h.deps)).toBe(0);
    expect(existsSync(join(h.home, "x"))).toBe(false);
    const text = h.out.join("\n");
    const block = text.slice(text.indexOf('{\n  "mcpServers"'), text.lastIndexOf("}") + 1);
    expect(JSON.parse(block)).toEqual({
      mcpServers: { "social-ops-mcp": { command: "node", args: [SERVER_ENTRY], env: { SOCIAL_OPS_ENV_FILE: file } } },
    });
    expect(block).toBe(mcpJsonSnippet(SERVER_ENTRY, file));
    const oneLine = /add-json social-ops-mcp '(.+)' --scope user/.exec(text)?.[1];
    expect(JSON.parse(oneLine as string).env.SOCIAL_OPS_ENV_FILE).toBe(file);
  });

  it("--help exits 0 and bad flags exit 2 with usage", async () => {
    const h = harness();
    expect(await runInit(["--help"], h.deps)).toBe(0);
    expect(h.out.join("\n")).toMatch(/Usage: social-ops-mcp init/);
    const h2 = harness();
    expect(await runInit(["--nope"], h2.deps)).toBe(2);
    expect(h2.err.join("\n")).toMatch(/Usage:/);
  });
});

describe("env path auto-detection (AUTO-01)", () => {
  it("resolves --file > $SOCIAL_OPS_ENV_FILE > ~/.config/social-ops-mcp/env (if file or dir exists) > ~/.social-ops-mcp/.env", () => {
    const home = tempDir("social-ops-auto01-");
    // 1. Default when nothing exists
    expect(resolveEnvFile({ envFile: undefined }, { home, env: {} })).toBe(join(home, ".social-ops-mcp", ".env"));

    // 2. ~/.config/social-ops-mcp directory exists -> resolves to ~/.config/social-ops-mcp/env
    mkdirSync(join(home, ".config", "social-ops-mcp"), { recursive: true });
    expect(resolveEnvFile({ envFile: undefined }, { home, env: {} })).toBe(join(home, ".config", "social-ops-mcp", "env"));

    // 3. $SOCIAL_OPS_ENV_FILE overrides ~/.config/social-ops-mcp/env
    const customEnv = join(home, "custom.env");
    expect(resolveEnvFile({ envFile: undefined }, { home, env: { SOCIAL_OPS_ENV_FILE: customEnv } })).toBe(customEnv);

    // 4. --file overrides $SOCIAL_OPS_ENV_FILE
    const cliFile = join(home, "cli.env");
    expect(resolveEnvFile({ envFile: cliFile }, { home, env: { SOCIAL_OPS_ENV_FILE: customEnv } })).toBe(cliFile);

    // 5. Blank $SOCIAL_OPS_ENV_FILE falls through to ~/.config/social-ops-mcp/env
    expect(resolveEnvFile({ envFile: undefined }, { home, env: { SOCIAL_OPS_ENV_FILE: "   " } })).toBe(
      join(home, ".config", "social-ops-mcp", "env"),
    );
  });
});
