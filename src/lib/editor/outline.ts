import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { frontmatterRange, isInFrontmatter } from './frontmatter';
import { headingLevel } from './markdownRead';

export interface OutlineItem {
  level: number;
  text: string;
  from: number;
}

/**
 * Headings for the outline panel, read straight off the syntax tree —
 * no second Markdown parse, no regex scan of the whole document.
 */
export function extractOutline(state: EditorState): OutlineItem[] {
  const items: OutlineItem[] = [];
  // Front matter is metadata, not structure. Without this, `title: Notes`
  // above its closing `---` parses as a setext heading, and the outline of
  // every note that carries metadata opened with a line of it.
  const matter = frontmatterRange(state);

  syntaxTree(state).iterate({
    enter: (node) => {
      if (isInFrontmatter(matter, node.from, node.to)) return false;
      const level = headingLevel(node.name);
      if (level === null) return;

      items.push({
        level,
        text: headingText(state, node.node),
        from: node.from
      });
      return false;
    }
  });

  return items;
}

/** Nodes that are Markdown rather than words. */
const SYNTAX = new Set(['HeaderMark', 'EmphasisMark', 'CodeMark', 'StrikethroughMark', 'LinkMark']);
/** Of a link or a picture, only the label is read. */
const LINK_PARTS = new Set(['URL', 'LinkTitle', 'LinkLabel']);

/**
 * What the reader sees of a heading: its first line without the syntax.
 *
 * Which characters are syntax is the parser's knowledge. Guessing it again
 * with patterns ate the underscores out of `max_batch_size`.
 */
function headingText(state: EditorState, heading: SyntaxNode): string {
  const end = Math.min(heading.to, state.doc.lineAt(heading.from).to);
  let out = '';
  let at = heading.from;

  const walk = (parent: SyntaxNode): void => {
    for (let node = parent.firstChild; node && node.from < end; node = node.nextSibling) {
      const linkPart =
        LINK_PARTS.has(node.name) && (parent.name === 'Link' || parent.name === 'Image');
      if (SYNTAX.has(node.name) || linkPart) {
        out += state.doc.sliceString(at, node.from);
        at = node.to;
      } else {
        walk(node);
      }
    }
  };

  walk(heading);
  if (at < end) out += state.doc.sliceString(at, end);
  return out.trim();
}

/** The last heading at or above the given position — the "current section". */
export function activeOutlineIndex(items: OutlineItem[], pos: number): number {
  let index = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.from <= pos) index = i;
    else break;
  }
  return index;
}
