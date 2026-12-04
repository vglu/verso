/**
 * Facts about Markdown structure that more than one reader of the tree needs.
 *
 * The parser knows what is a heading, which characters of a link are its label
 * and which its destination. Asking it here keeps the live preview, the
 * renderer, the outline and link lookup from each working it out again — a
 * pattern over the line's text disagrees with the parser on nested brackets,
 * titles, parentheses in an address and angle brackets.
 */
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

const HEADING = /^(?:ATXHeading([1-6])|SetextHeading([12]))$/;

/** 1–6 for a heading node of either kind, null for anything else. */
export function headingLevel(nodeName: string): number | null {
  const match = HEADING.exec(nodeName);
  return match ? Number(match[1] ?? match[2]) : null;
}

export interface LinkParts {
  /** The label of a link, or the alt text of a picture. */
  textFrom: number;
  textTo: number;
  /** The destination as written, or null for a reference-style link. */
  url: string | null;
}

export function linkParts(state: EditorState, node: SyntaxNode): LinkParts {
  const marks = node.getChildren('LinkMark');
  // `![` or `[`, should the opening mark ever be missing.
  const textFrom = marks[0]?.to ?? node.from + (node.name === 'Image' ? 2 : 1);
  const textTo = marks[1]?.from ?? textFrom;
  // A label may itself hold an address — `[https://a.dev](b.md)` — so the
  // destination is the one after the label, not the first one there is.
  const url = node.getChildren('URL').find((child) => child.from >= textTo);
  return { textFrom, textTo, url: url ? state.doc.sliceString(url.from, url.to) : null };
}

/** `<a b.md>` is how an address with spaces is written. */
export function bareDestination(url: string): string {
  return url.replace(/^<|>$/g, '');
}

/** Only what is plainly a web address is followed when it stands by itself. */
const WEB = /^https?:\/\//;

/** Where the link at a position points, or null if there is none to follow. */
export function hrefAt(state: EditorState, pos: number): string | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Link') {
        const { url } = linkParts(state, node);
        return url === null ? null : bareDestination(url);
      }
      if (node.name === 'Autolink' || node.name === 'URL') {
        const url = node.name === 'URL' ? node : node.getChild('URL');
        // A URL inside a link is its destination: the link above answers.
        if (node.parent?.name === 'Link' || node.parent?.name === 'Image') continue;
        const text = url ? state.doc.sliceString(url.from, url.to) : '';
        return WEB.test(text) ? text : null;
      }
    }
  }
  return null;
}
