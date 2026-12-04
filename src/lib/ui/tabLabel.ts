/**
 * What a tab says when its file name alone does not say enough.
 */

/** Names this short fit a tab whole; there is nothing to split. */
const SHORT = 16;
/** Characters before the extension that stay visible with it. */
const KEEP = 6;

/**
 * Split a name for truncation in the middle: the head gives way to an
 * ellipsis, the tail never does. The end of a file name is where two long
 * names usually differ — `…_v2.md` against `…_v3.md`.
 */
export function splitName(name: string): { head: string; tail: string } {
  const chars = Array.from(name);
  if (chars.length <= SHORT) return { head: name, tail: '' };
  const dot = chars.lastIndexOf('.');
  const extension = dot > 0 && chars.length - dot <= 10 ? chars.length - dot : 0;
  const at = chars.length - extension - KEEP;
  return { head: chars.slice(0, at).join(''), tail: chars.slice(at).join('') };
}

export interface NamedTab {
  id: string;
  fileName: string;
  path: string | null;
}

function folders(path: string): string[] {
  return path.split(/[\\/]/).filter(Boolean).slice(0, -1);
}

/**
 * A parent-folder hint for every tab whose name another tab also has.
 *
 * As many trailing folders as it takes to tell them apart: two `README.md`
 * under two `docs` folders need the folder above `docs` as well.
 */
export function tabHints(tabs: readonly NamedTab[]): Map<string, string> {
  const byName = new Map<string, NamedTab[]>();
  for (const tab of tabs) {
    const key = tab.fileName.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), tab]);
  }

  const hints = new Map<string, string>();
  for (const twins of byName.values()) {
    if (twins.length < 2) continue;
    for (const tab of twins) {
      if (!tab.path) continue;
      const own = folders(tab.path);
      if (own.length === 0) continue;
      const others = twins
        .filter((other) => other !== tab && other.path)
        .map((other) => folders(other.path!));
      let depth = 1;
      const tail = (parts: string[]): string => parts.slice(-depth).join('/').toLowerCase();
      while (depth < own.length && others.some((parts) => tail(parts) === tail(own))) depth++;
      hints.set(tab.id, own.slice(-depth).join('/'));
    }
  }
  return hints;
}
