#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { stripArgSeparator } from "./lib/cli-args.mjs";
import { shellSpawnArgs } from "./lib/shell-spawn.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const rendererDir = path.join(repoRoot, ".vite", "renderer", "main_window");
const indexHtml = path.join(rendererDir, "index.html");

function runOrExit(command, args, { viaShell = false } = {}) {
  const res = viaShell
    ? spawnSync(
        ...shellSpawnArgs(command, args, { cwd: repoRoot, stdio: "inherit" }),
      )
    : spawnSync(command, args, { cwd: repoRoot, stdio: "inherit" });
  if (res.error) {
    console.error(
      `dev:desktop:rust: failed to spawn ${command}: ${res.error.message}`,
    );
    process.exit(1);
  }
  if ((res.status ?? 1) !== 0) {
    process.exit(res.status ?? 1);
  }
}

runOrExit(process.execPath, [
  path.join("scripts", "build-rust-desktop-bridge.mjs"),
]);

if (!fs.existsSync(indexHtml)) {
  console.log(
    "dev:desktop:rust: building renderer bundle (.vite/renderer/main_window)...",
  );
  runOrExit("pnpm", ["run", "build:desktop-bundles"], { viaShell: true });
}

const extraArgs = stripArgSeparator(process.argv.slice(2));
runOrExit("cargo", [
  "run",
  "--manifest-path",
  path.join("rust", "desktop", "Cargo.toml"),
  "--",
  "--renderer-dir",
  rendererDir,
  ...extraArgs,
]);
