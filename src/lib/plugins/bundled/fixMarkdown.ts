/**
 * Fix Markdown: repairs what stops a document rendering as it was meant to,
 * and tidies what is only untidy.
 *
 * The rule for adding a rule: when in doubt, leave the line as it is. Code,
 * HTML, formulas, front matter and quotes are never touched, and a result that
 * would have changed any of them is thrown away.
 */
import type { SyntaxNode } from '@lezer/common';
import type { FormatContext, FormatResult } from '../../format/types';
import { cells, codeContents, inside, read, topBlocks, untouchable, type Doc } from './blocks';

const MARKDOWN = ['md', 'markdown', 'mdown', 'mkd'];
const INLINE_RAW = new Set(['InlineCode', 'HTMLTag', 'Comment', 'ProcessingInstruction']);
const THEMATIC = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

const quoted = (line: string): boolean => /^ {0,3}>/.test(line);

/** `#Title` with the space it lacks; hashtags and `#include` stay. */
function spaceHeading(line: string): string {
  const deep = line.match(/^( {0,3}#{2,6})([^#\s].*)$/);
  if (deep) return `${deep[1]} ${deep[2]}`;
  const single = line.match(/^( {0,3}#)(\p{Lu}.*)$/u);
  if (!single || /\s#/.test(single[2]!) || /^[\p{Lu}\d_-]+\s*$/u.test(single[2]!)) return line;
  return `${single[1]} ${single[2]}`;
}

/** What keeps a block from being what it was meant to be. */
function repair(text: string): string {
  const doc = read(text);
  const lines = [...doc.lines];
  let closing: string | null = null;

  for (const block of topBlocks(doc)) {
    if (block.name === 'FencedCode') {
      const marks = block.getChildren('CodeMark');
      if (marks.length === 1 && text.slice(block.to).trim() === '') {
        closing = text.slice(marks[0]!.from, marks[0]!.to);
      }
      continue;
    }
    if (block.name !== 'Paragraph') continue;
    const first = doc.lineAt(block.from);
    const last = doc.lineAt(block.to);

    // A table whose rule does not match its header is only a paragraph.
    const header = lines[first]!;
    const rule = lines[first + 1];
    if (
      first < last &&
      !doc.verbatim.has(first) &&
      /^ {0,3}\|/.test(header) &&
      rule !== undefined &&
      /^ {0,3}\|[ \t:|-]*$/.test(rule) &&
      rule.includes('-')
    ) {
      const specs = cells(rule);
      const wanted = cells(header).length;
      if (specs.length !== wanted) {
        const fitted = Array.from({ length: wanted }, (_, i) => specs[i] || '---');
        lines[first + 1] = `| ${fitted.join(' | ')} |`;
      }
    }

    for (let n = first; n <= last; n++) {
      if (doc.verbatim.has(n) || inside(doc, doc.starts[n]!, INLINE_RAW)) continue;
      lines[n] = spaceHeading(lines[n]!);
    }
  }

  if (closing) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push(closing, '');
  }
  return lines.join('\n');
}

/** One bullet character, numbers that count, no stray trailing spaces. */
function tidyLines(text: string): string {
  const doc = read(text);
  const lines = [...doc.lines];
  const edits = new Map<number, { column: number; length: number; insert: string }[]>();
  const edit = (from: number, to: number, insert: string): void => {
    const n = doc.lineAt(from);
    const list = edits.get(n) ?? [];
    list.push({ column: from - doc.starts[n]!, length: to - from, insert });
    edits.set(n, list);
  };

  doc.tree.iterate({
    enter: (node) => {
      if (node.name === 'Blockquote') return false;
      if (node.name === 'BulletList') {
        for (const item of node.node.getChildren('ListItem')) {
          const mark = item.getChild('ListMark');
          if (!mark || text.slice(mark.from, mark.to) === '-') continue;
          const n = doc.lineAt(mark.from);
          const column = mark.from - doc.starts[n]!;
          const line = doc.lines[n]!;
          const changed = `${line.slice(0, column)}-${line.slice(column + 1)}`;
          // `* - -` is a list in a list; with a dash it would be a rule.
          if (!THEMATIC.test(changed) && !doc.verbatim.has(n)) edit(mark.from, mark.to, '-');
        }
      }
      if (node.name === 'OrderedList') renumber(doc, node.node, edit);
      return true;
    }
  });

  for (const [n, list] of edits) {
    for (const { column, length, insert } of list.sort((a, b) => b.column - a.column)) {
      lines[n] = lines[n]!.slice(0, column) + insert + lines[n]!.slice(column + length);
    }
  }

  return lines
    .map((line, n) => {
      if (doc.verbatim.has(n) || quoted(line)) return line;
      const end = doc.starts[n]! + doc.lines[n]!.length;
      if (inside(doc, end, INLINE_RAW)) return line;
      const trimmed = line.trimEnd();
      // `foo\ ` would become a line break by losing its space.
      if (trimmed.length < line.length && /(^|[^\\])(\\\\)*\\$/.test(trimmed)) return line;
      // Two or more trailing spaces are a line break.
      return trimmed && line.endsWith('  ') ? `${trimmed}  ` : trimmed;
    })
    .join('\n');
}

function renumber(
  doc: Doc,
  list: SyntaxNode,
  edit: (from: number, to: number, insert: string) => void
): void {
  const items = list.getChildren('ListItem');
  const marks = items.map((item) => item.getChild('ListMark'));
  const first = marks[0] ? parseInt(doc.text.slice(marks[0].from, marks[0].to), 10) : NaN;
  if (Number.isNaN(first)) return;

  const changes: [number, number, string][] = [];
  for (const [i, mark] of marks.entries()) {
    if (!mark) return;
    const written = doc.text.slice(mark.from, mark.to);
    const wanted = `${first + i}${written.slice(-1)}`;
    if (wanted === written) continue;
    // A wider number moves where the item's text starts, and everything
    // indented under it would no longer belong to it.
    const item = items[i]!;
    const several = doc.lineAt(item.from) !== doc.lineAt(item.to);
    if (several && wanted.length !== written.length) return;
    changes.push([mark.from, mark.to, wanted]);
  }
  for (const change of changes) edit(...change);
}

/** A blank line where blocks meet, and never two in a row. */
function spaceBlocks(text: string): string {
  const doc = read(text);
  const before = new Set<number>();

  for (const block of topBlocks(doc)) {
    const first = doc.lineAt(block.from);
    const next = doc.lineAt(Math.max(block.from, block.to - 1)) + 1;
    if (doc.verbatim.has(first) && block.name !== 'FencedCode') continue;
    const heading = /Heading/.test(block.name);
    if (heading || block.name === 'FencedCode') {
      before.add(first);
      before.add(next);
    }
    if (block.name === 'BulletList' || block.name === 'OrderedList') before.add(first);
  }

  const out: string[] = [];
  doc.lines.forEach((line, n) => {
    const verbatim = doc.verbatim.has(n);
    const last = out[out.length - 1];
    if (before.has(n) && line !== '' && out.length > 0 && last !== '') out.push('');
    if (line === '' && last === '' && !verbatim) return;
    out.push(line);
  });

  while (out.length && out[out.length - 1] === '') out.pop();
  return out.length ? `${out.join('\n')}\n` : '';
}

/**
 * One pass can uncover work for the next: a heading that gets its space ends
 * the paragraph above a broken table. Bounded, for a document that would not
 * settle.
 */
const PASSES = 4;

/** What was code is still code, to the character. */
function keepsCode(before: string, after: string): boolean {
  const left = codeContents(after);
  return codeContents(before).every((code) => {
    const at = left.indexOf(code);
    if (at < 0) return false;
    left.splice(at, 1);
    return true;
  });
}

export function fixMarkdown(text: string, context: FormatContext): FormatResult | null {
  if (!MARKDOWN.includes(context.ext)) return null;

  let result = text;
  for (let pass = 0; pass < PASSES; pass++) {
    const repaired = repair(result);
    const next = spaceBlocks(tidyLines(repaired));
    // The last word: nothing that is not Markdown may have changed.
    if (untouchable(next) !== untouchable(repaired)) return null;
    if (next === result) {
      return result !== text && keepsCode(text, result) ? { text: result } : null;
    }
    result = next;
  }
  return null;
}
