import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

/**
 * `realpath`, or for a missing path the realpath of its nearest existing
 * ancestor with the missing tail re-attached. Returns null when the path or
 * an ancestor is a dangling symlink, so callers fail closed.
 */
export async function realPathOrAncestor(absolutePath: string): Promise<string | null> {
  const suffix: string[] = [];
  let current = path.resolve(absolutePath);
  while (true) {
    const real = await realpath(current).catch(() => null);
    if (real) return path.join(real, ...suffix.reverse());
    const entryStat = await lstat(current).catch(() => null);
    if (entryStat?.isSymbolicLink()) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    suffix.push(path.basename(current));
    current = parent;
  }
}
