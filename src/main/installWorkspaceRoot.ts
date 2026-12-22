/**
 * Finds the workspace root an installer writes to. `npm install` and
 * `cargo add` run in a member folder still update the lockfile, and for npm
 * the `node_modules`, of the root above it. `go get` and `bundle add` do not.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export type InstallTool = "npm" | "go" | "rust" | "ruby";

const CARGO_WORKSPACE_TABLE =
  /^\s*(?:\[\s*)?["']?workspace["']?\s*(?:[\].]|=\s*\{)/mu;
const CARGO_WORKSPACE_PATH =
  /^\s*(?:package\s*\.\s*)?workspace\s*=\s*["']([^"'\n]+)["']/mu;

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return (await stat(filePath)).isFile()
      ? await readFile(filePath, "utf-8")
      : null;
  } catch {
    return null;
  }
}

function ancestorsOf(dir: string): string[] {
  const parent = path.dirname(dir);
  return parent === dir ? [] : [parent, ...ancestorsOf(parent)];
}

// Same matching as npm, except that an excluded folder still counts as a member.
function npmManifestClaims(manifest: string, relativeMember: string): boolean {
  try {
    const { workspaces } = JSON.parse(manifest) as { workspaces?: unknown };
    const patterns = Array.isArray(workspaces)
      ? workspaces
      : (workspaces as { packages?: unknown } | undefined)?.packages;
    return (
      Array.isArray(patterns) &&
      patterns.some((pattern) => {
        const folder = String(pattern)
          .replace(/\\/gu, "/")
          .replace(/^!*(?:\.?\/+)?/u, "")
          .replace(/\/+$/u, "");
        return path.matchesGlob(
          `${relativeMember}/package.json`,
          `${folder}/package.json`,
        );
      })
    );
  } catch {
    return false;
  }
}

/** `realCwd` must have its symlinks resolved: the tools climb the physical path. */
export async function findInstallWorkspaceRoot(
  tool: InstallTool,
  realCwd: string,
): Promise<string | null> {
  if (tool === "rust") {
    const own = (await readTextFile(path.join(realCwd, "Cargo.toml"))) ?? "";
    const explicitRoot = CARGO_WORKSPACE_PATH.exec(own)?.[1];
    if (explicitRoot) return path.resolve(realCwd, explicitRoot);
    if (CARGO_WORKSPACE_TABLE.test(own)) return null;
    for (const dir of ancestorsOf(realCwd)) {
      const manifest = await readTextFile(path.join(dir, "Cargo.toml"));
      if (manifest !== null && CARGO_WORKSPACE_TABLE.test(manifest)) return dir;
    }
  }
  if (tool === "npm") {
    for (const dir of ancestorsOf(realCwd)) {
      const manifest = await readTextFile(path.join(dir, "package.json"));
      const member = path.relative(dir, realCwd).split(path.sep).join("/");
      if (manifest !== null && npmManifestClaims(manifest, member)) return dir;
    }
  }
  return null;
}
