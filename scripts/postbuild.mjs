import { chmodSync } from "node:fs";

for (const file of ["index.js", "cli-init.js"]) {
  chmodSync(new URL(`../dist/${file}`, import.meta.url), 0o755);
  console.log(`dist/${file} is executable`);
}
