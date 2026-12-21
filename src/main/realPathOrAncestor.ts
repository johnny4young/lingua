import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * `realpath`, or for a missing path the realpath of its nearest existing
 * ancestor with the missing tail re-attached. Returns null on a dangling
 * symlink or any error other than ENOENT, so callers fail closed.
 */
export async function realPathOrAncestor(absolutePath: string): Promise<string | null> {
  const suffix: string[] = [];
  let current = path.resolve(absolutePath);
  while (true) {
    try {
      return path.join(await realpath(current), ...suffix.reverse());
    } catch (error) {
      if (!isMissing(error)) return null;
    }
    // realpath says missing: an entry that still lstats is a dangling link.
    try {
      await lstat(current);
      return null;
    } catch (error) {
      if (!isMissing(error)) return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    suffix.push(path.basename(current));
    current = parent;
  }
}

/** Resolves the parent directory only, so a leaf symlink keeps its own name. */
export async function realParentPath(absolutePath: string): Promise<string | null> {
  const resolved = path.resolve(absolutePath);
  const realParent = await realPathOrAncestor(path.dirname(resolved));
  return realParent === null ? null : path.join(realParent, path.basename(resolved));
}
