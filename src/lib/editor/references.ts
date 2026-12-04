/**
 * Following a reference — a link or a picture — written in a document.
 *
 * A reference means something only from where it was written, so every
 * question here takes the folder of the document it came from. Which document
 * happens to be active is not an input.
 */
import { convertFileSrc } from '@tauri-apps/api/core';
import { decodeUrlPath, isRemoteUrl, joinPath, stripUrlSuffix } from './pathUtil';

/** The file a local reference names, seen from the folder of its document. */
export function referencedFile(url: string, fromDir: string): string {
  return joinPath(fromDir, decodeUrlPath(stripUrlSuffix(url)));
}

export interface ReferenceOpeners {
  /** The system's browser or mail program. */
  external(url: string): Promise<void>;
  /** A tab of our own. */
  document(path: string): Promise<void>;
  /** A heading of the document the link is in. */
  anchor(slug: string): void;
}

/** The name `#…` links use for a heading, as GitHub makes it. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/**
 * The heading a `#…` link means. A name used twice gets `-1`, `-2` on its
 * later uses, as on GitHub — unless a heading is really called that.
 */
export function headingFor<T extends { text: string }>(
  headings: readonly T[],
  slug: string
): T | undefined {
  const exact = headings.find((heading) => headingSlug(heading.text) === slug);
  if (exact) return exact;
  const numbered = slug.match(/^(.*)-(\d+)$/);
  if (!numbered) return undefined;
  return headings.filter((heading) => headingSlug(heading.text) === numbered[1])[
    Number(numbered[2])
  ];
}

/** What a click on a link does. */
export async function followReference(
  href: string,
  fromDir: string,
  open: ReferenceOpeners
): Promise<void> {
  if (isRemoteUrl(href)) {
    await open.external(href).catch((e) => console.warn('open external failed', e));
    return;
  }
  if (href.startsWith('#')) {
    let slug = href.slice(1);
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // A stray `%` is part of the name, then.
    }
    open.anchor(slug.toLowerCase());
    return;
  }
  // A relative link to another document opens as a tab.
  await open.document(referencedFile(href, fromDir));
}

/** What an `<img>` on screen has to ask for to show a picture. */
export function resolveImageSrc(url: string, fromDir: string): string {
  if (isRemoteUrl(url) || !fromDir) return url;
  try {
    return convertFileSrc(referencedFile(url, fromDir));
  } catch {
    return url;
  }
}
