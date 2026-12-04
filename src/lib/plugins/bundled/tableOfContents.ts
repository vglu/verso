/**
 * Table of Contents: links to the headings, between two comment markers.
 *
 * Run by name, it adds the list where there is none. As one of the formatters
 * of Format Document it only refreshes a list that is already there: asking
 * to format a document is not asking for new text in it.
 */
import type { SyntaxNode } from '@lezer/common';
import { headingLevel } from '../../editor/markdownRead';
import { headingSlug } from '../../editor/references';
import type { FormatContext, FormatResult } from '../../format/types';
import { afterFrontMatter, read, topBlocks, type Doc } from './blocks';

const MARKDOWN = ['md', 'markdown', 'mdown', 'mkd'];
const OPEN = /^<!--\s*toc\s*-->$/i;
const CLOSE = /^<!--\s*\/toc\s*-->$/i;

/** Syntax around words: not part of what a heading says. */
const MARKS = new Set([
  'HeaderMark',
  'EmphasisMark',
  'StrikethroughMark',
  'LinkMark',
  'URL',
  'LinkTitle',
  'LinkLabel',
  'HTMLTag',
  'Image'
]);

interface Heading {
  level: number;
  /** As a link label: code keeps its backticks. */
  label: string;
  /** As the reader sees it, for the anchor. */
  title: string;
  from: number;
  to: number;
}

function words(doc: Doc, node: SyntaxNode, code: boolean): string {
  let out = '';
  let at = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    out += doc.text.slice(at, child.from);
    if (child.name === 'CodeMark') {
      if (code) out += doc.text.slice(child.from, child.to);
    } else if (!MARKS.has(child.name)) {
      out += words(doc, child, code);
    }
    at = child.to;
  }
  if (!node.firstChild) return doc.text.slice(node.from, node.to);
  return out + doc.text.slice(at, node.to);
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Square brackets outside code would end the label early. */
const escapeLabel = (label: string): string =>
  label.replace(/(`+)[\s\S]*?\1|(?<!\\)[[\]<]/g, (found) =>
    found.startsWith('`') ? found : `\\${found}`
  );

function headingsOf(doc: Doc): Heading[] {
  return topBlocks(doc).flatMap((node) => {
    const level = headingLevel(node.name);
    if (level === null || doc.verbatim.has(doc.lineAt(node.from))) return [];
    return [
      {
        level,
        label: escapeLabel(oneLine(words(doc, node, true))),
        title: oneLine(words(doc, node, false)),
        from: doc.lineAt(node.from),
        to: doc.lineAt(Math.max(node.from, node.to - 1))
      }
    ];
  });
}

function entries(headings: Heading[]): string[] | null {
  // A single title at the top is the name of the document, not a section.
  const titled =
    headings[0]?.level === 1 && headings.filter((h) => h.level === 1).length === 1 ? 1 : 0;
  const sections = headings.slice(titled).filter((h) => h.title);
  if (sections.length === 0) return null;
  const top = sections.reduce((least, h) => Math.min(least, h.level), 6);

  // Numbered over every heading, so a repeated one gets the anchor it has.
  const used = new Map<string, number>();
  const anchors = new Map(
    headings.map((h) => {
      const base = headingSlug(h.title);
      const seen = used.get(base) ?? 0;
      used.set(base, seen + 1);
      return [h, seen ? `${base}-${seen}` : base];
    })
  );

  return sections.map((h) => `${'  '.repeat(h.level - top)}- [${h.label}](#${anchors.get(h)})`);
}

export function tableOfContents(text: string, context: FormatContext): FormatResult | null {
  if (!MARKDOWN.includes(context.ext)) return null;

  const doc = read(text);
  const comments = topBlocks(doc).filter((node) => node.name === 'CommentBlock');
  const is = (mark: RegExp) => (node: SyntaxNode) =>
    mark.test(text.slice(node.from, node.to).trim());
  const open = comments.find(is(OPEN));
  if (!open && !context.requested) return null;
  const close = open && comments.find((node) => node.from > open.from && is(CLOSE)(node));

  const openLine = open ? doc.lineAt(open.from) : -1;
  const closeLine = close ? doc.lineAt(close.from) : -1;
  const headings = headingsOf(doc);
  const list = entries(headings.filter((h) => !close || h.from < openLine || h.from > closeLine));
  if (!list) return null;
  const block = ['<!-- toc -->', '', ...list, '', '<!-- /toc -->'];

  let from: number;
  let to: number;
  if (open) {
    from = openLine;
    to = close ? closeLine + 1 : openLine + 1;
  } else {
    // Under the title, or at the top — after the front matter either way.
    const title = headings[0]?.level === 1 ? headings[0] : null;
    from = title ? title.to + 1 : afterFrontMatter(doc.lines);
    while (from < doc.lines.length && doc.lines[from]!.trim() === '') from += 1;
    to = from;
  }

  const before = doc.lines.slice(0, from);
  const after = doc.lines.slice(to);
  if (before.length && before[before.length - 1]!.trim() !== '') before.push('');
  if (after.length && after[0]!.trim() !== '') block.push('');

  const result = [...before, ...block, ...after].join('\n');
  return result === text ? null : { text: result };
}
