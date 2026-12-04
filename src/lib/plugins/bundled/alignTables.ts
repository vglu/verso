/**
 * Align Tables: the same table, with its pipes under one another.
 *
 * Only the padding changes. A table it cannot read for certain is left as it
 * is: one with a pipe inside a code span, or without a pipe at the start of
 * every row.
 */
import type { FormatContext, FormatResult } from '../../format/types';
import { cells, read, type Doc } from './blocks';

const MARKDOWN = ['md', 'markdown', 'mdown', 'mkd'];
const SPEC = /^:?-+:?$/;
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;
const SILENT = /\p{Mn}|\p{Me}|[\u200b-\u200f]/u;

/** How many monospace columns the text takes. */
function width(text: string): number {
  let total = 0;
  for (const char of text) total += SILENT.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
  return total;
}

function pad(text: string, to: number, align: string): string {
  const gap = Math.max(0, to - width(text));
  if (align === 'right') return ' '.repeat(gap) + text;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + text + ' '.repeat(gap - left);
  }
  return text + ' '.repeat(gap);
}

function delimiter(spec: string, size: number): string {
  const left = spec.startsWith(':') ? ':' : '';
  const right = spec.endsWith(':') ? ':' : '';
  return left + '-'.repeat(size - left.length - right.length) + right;
}

/** The rows of one table rewritten, or null to leave it. */
function aligned(doc: Doc, first: number, last: number): string[] | null {
  const prefix = doc.lines[first]!.match(/^([ \t>]*)\|/)?.[1];
  if (prefix === undefined) return null;
  const rows: string[] = [];
  for (let n = first; n <= last; n++) {
    const line = doc.lines[n]!;
    if (doc.verbatim.has(n) || !line.startsWith(`${prefix}|`)) return null;
    rows.push(line.slice(prefix.length));
  }

  const [header, rule, ...body] = rows.map(cells);
  if (!header || !rule || header.length !== rule.length || !rule.every((s) => SPEC.test(s))) {
    return null;
  }
  const content = [header, ...body];
  if (content.some((row) => row.some((cell) => (cell.split('`').length - 1) % 2))) return null;

  const sizes = rule.map((_, col) =>
    content.reduce((most, row) => Math.max(most, width(row[col] ?? '')), 3)
  );
  const aligns = rule.map((spec) =>
    spec.startsWith(':') && spec.endsWith(':') ? 'center' : spec.endsWith(':') ? 'right' : 'left'
  );
  const draw = (row: string[]): string => {
    const own = sizes.map((size, col) => pad(row[col] ?? '', size, aligns[col]!));
    // Cells past the header are not shown, but they are the writer's text.
    return `${prefix}| ${[...own, ...row.slice(sizes.length)].join(' | ')} |`;
  };

  return [
    draw(header),
    `${prefix}| ${rule.map((spec, col) => delimiter(spec, sizes[col]!)).join(' | ')} |`,
    ...body.map(draw)
  ];
}

export function alignTables(text: string, context: FormatContext): FormatResult | null {
  if (!MARKDOWN.includes(context.ext)) return null;

  const doc = read(text);
  const lines = [...doc.lines];
  doc.tree.iterate({
    enter: (node) => {
      if (node.name !== 'Table') return;
      const first = doc.lineAt(node.from);
      const rows = aligned(doc, first, doc.lineAt(Math.max(node.from, node.to - 1)));
      rows?.forEach((row, i) => (lines[first + i] = row));
      return false;
    }
  });

  const result = lines.join('\n');
  return result === text ? null : { text: result };
}
