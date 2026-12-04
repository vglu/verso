/**
 * What the shipped plugins need to know about a document, asked of the same
 * parser the editor uses. Guessing it from the lines got code, HTML and nested
 * lists wrong, and a formatter that guesses wrong rewrites what it must not.
 */
import { markdownLanguage } from '@codemirror/lang-markdown';
import type { SyntaxNode, Tree } from '@lezer/common';

export interface Doc {
  text: string;
  lines: string[];
  tree: Tree;
  /** The offset each line starts at. */
  starts: number[];
  /** Lines that are not Markdown: code, HTML, formulas, front matter. */
  verbatim: Set<number>;
  lineAt(pos: number): number;
}

const RAW = new Set([
  'FencedCode',
  'CodeBlock',
  'HTMLBlock',
  'CommentBlock',
  'ProcessingInstructionBlock'
]);

/** The first line after the front matter, or 0 where there is none. */
export function afterFrontMatter(lines: readonly string[]): number {
  if (!/^---\s*$/.test(lines[0] ?? '')) return 0;
  return lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line)) + 1;
}

export function read(text: string): Doc {
  const lines = text.split('\n');
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }

  const lineAt = (pos: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= pos) low = mid;
      else high = mid - 1;
    }
    return low;
  };

  const tree = markdownLanguage.parser.parse(text);
  const verbatim = new Set<number>();
  const mark = (from: number, to: number): void => {
    for (let n = from; n <= to; n++) verbatim.add(n);
  };

  tree.iterate({
    enter: (node) => {
      if (!RAW.has(node.name)) return;
      mark(lineAt(node.from), lineAt(Math.max(node.from, node.to - 1)));
      return false;
    }
  });

  // Neither front matter nor display math is Markdown, and the parser knows
  // neither.
  const matter = afterFrontMatter(lines);
  if (matter) mark(0, matter - 1);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (verbatim.has(i) || !line.startsWith('$$')) continue;
    if (line.length > 3 && line.endsWith('$$')) {
      verbatim.add(i);
      continue;
    }
    let end = i + 1;
    while (end < lines.length - 1 && !lines[end]!.trimEnd().endsWith('$$')) end += 1;
    mark(i, Math.min(end, lines.length - 1));
    i = end;
  }

  return { text, lines, tree, starts, verbatim, lineAt };
}

/** Whether a position is inside a node of one of these kinds. */
export function inside(doc: Doc, pos: number, names: ReadonlySet<string>): boolean {
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = doc.tree.resolveInner(pos, side); node; node = node.parent) {
      if (names.has(node.name) && node.from < pos && node.to > pos) return true;
    }
  }
  return false;
}

/** The blocks that stand at the margin of the document, in order. */
export function topBlocks(doc: Doc): SyntaxNode[] {
  const blocks: SyntaxNode[] = [];
  for (let node = doc.tree.topNode.firstChild; node; node = node.nextSibling) blocks.push(node);
  return blocks;
}

/** Unescaped pipes split a row into cells. */
export function cells(row: string): string[] {
  const parts = row.trim().split(/(?<!\\)\|/);
  if (parts[0] === '') parts.shift();
  if (parts.length && parts[parts.length - 1]!.trim() === '') parts.pop();
  return parts.map((cell) => cell.trim());
}

/**
 * Everything a formatter must hand back as it found it: the insides of code and
 * HTML, formulas, front matter and quoted lines.
 */
export function untouchable(text: string): string {
  const doc = read(text);
  const kept: string[] = [];
  doc.tree.iterate({
    enter: (node) => {
      if (node.name === 'CodeText' || node.name === 'HTMLBlock' || node.name === 'CommentBlock') {
        kept.push(text.slice(node.from, node.to).trimEnd());
      }
    }
  });
  doc.lines.forEach((line, i) => {
    if (/^ {0,3}>/.test(line)) kept.push(line);
    // Code is covered above by its content; the rest of the verbatim lines
    // are formulas and front matter.
    else if (doc.verbatim.has(i) && !inside(doc, doc.starts[i]! + 1, RAW)) kept.push(line);
  });
  return kept.filter((x) => x.trim() !== '' && !/^\s*(`{3,}|~{3,})\s*$/.test(x)).join('\n');
}

/** The contents of every block of code. */
export function codeContents(text: string): string[] {
  const found: string[] = [];
  read(text).tree.iterate({
    enter: (node) => {
      if (node.name === 'CodeText') found.push(text.slice(node.from, node.to).trimEnd());
    }
  });
  return found;
}
