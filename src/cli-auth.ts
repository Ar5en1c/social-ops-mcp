#!/usr/bin/env node
import { homedir } from "node:os";
import { runAuth } from "./auth.js";
import { createTerminalPrompter } from "./cli-init.js";

/** Run the `auth` CLI with the real terminal, home directory, fetch and environment. */
export async function runAuthCli(argv: string[]): Promise<number> {
  return runAuth(argv, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    home: homedir(),
    env: process.env,
    prompter: createTerminalPrompter(),
    fetch: (input, init) => globalThis.fetch(input, init),
  });
}
