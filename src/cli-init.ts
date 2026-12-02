#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { runInit, type Prompter } from "./init.js";

/**
 * Line reader that works on a TTY and on piped input. A queue of lines plus waiters avoids the lost
 * answers readline's question() gives on piped stdin. Secret prompts mute the echo while typing.
 */
export function createTerminalPrompter(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Prompter {
  let muted = false;
  const sink = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) output.write(chunk);
      cb();
    },
  });
  const isTty = Boolean((input as NodeJS.ReadStream).isTTY);
  const rl = createInterface({ input, output: sink, terminal: isTty });
  const queue: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];
  let ended = false;
  rl.on("line", (line) => {
    const w = waiters.shift();
    if (w) w(line);
    else queue.push(line);
  });
  rl.on("close", () => {
    ended = true;
    while (waiters.length) (waiters.shift() as (l: string | null) => void)(null);
  });
  const next = (): Promise<string | null> => {
    if (queue.length) return Promise.resolve(queue.shift() as string);
    if (ended) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  };
  return {
    async ask(question) {
      output.write(question);
      return next();
    },
    async askSecret(question) {
      output.write(question);
      muted = isTty;
      try {
        return await next();
      } finally {
        muted = false;
        if (isTty) output.write("\n");
      }
    },
    close() {
      rl.close();
    },
  };
}

/** Run the wizard with the real terminal, home directory and environment. Returns the exit code. */
export async function runCli(argv: string[]): Promise<number> {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from dist/ and from src/ (tsx): the server entry is always <repo>/dist/index.js.
  const serverEntry = join(here, "..", "dist", "index.js");
  return runInit(argv, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    home: homedir(),
    env: process.env,
    serverEntry: realpathOrSelf(serverEntry),
    prompter: createTerminalPrompter(),
  });
}

export function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`social-ops-init failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
