import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { Tree } from '@lezer/common';
import {
  EditorState,
  Facet,
  Prec,
  StateField,
  type Extension,
  type Transaction,
  type TransactionSpec,
  type Range
} from '@codemirror/state';
import { editingField, isReaderMode, readerMode, setEditing } from './editing';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type PluginValue,
  type ViewUpdate,
  type WidgetType
} from '@codemirror/view';
import { computeActive, isLineActive, isRangeActive, type ActiveContext } from './active';
import {
  BulletWidget,
  CheckboxWidget,
  SoftBreakWidget,
  FenceChipWidget,
  HrWidget,
  ImageWidget
} from './widgets';
import { pendingCell, tableEdit } from './pendingCell';
import { focusPosition, pasteIntoCell, tableCaret, TableWidget } from './tableWidget';
import { cellAt, readGrid } from '../tableModel';
import { MathWidget, MermaidWidget } from './richWidgets';
import { frontmatterRange, isInFrontmatter } from '../frontmatter';
import { displayMathOnLine, findInlineMath } from '../mathScan';
import { bareDestination, linkParts } from '../markdownRead';

/**
 * Live preview: Markdown renders in place, and the raw syntax comes back on
 * whatever line the caret touches.
 *
 * Two layers, because CodeMirror requires it: block-level replacements
 * (tables span line breaks) must come from a state field, while everything
 * inline is built by a view plugin limited to the visible viewport.
 * See docs/design/EDITOR-CORE.md §3.
 */

/** Directory of the current document — resolves relative image sources. */
export const documentDir = Facet.define<string, string>({
  combine: (values) => values[0] ?? ''
});

export { editingField, readerMode, setEditing };

function isFrozen(state: EditorState): boolean {
  return isReaderMode(state) || !state.field(editingField, false);
}

/**
 * Above this size we stop scanning for blocks on every edit; the scan is
 * whole-document and would show up as typing lag. Inline rendering, which is
 * viewport-bound, keeps working.
 *
 * This is a real loss, not a graceful one: past this point tables, formulas
 * and diagrams stay as their source. The status strip says so — a document
 * that quietly stops rendering half its content reads as the renderer being
 * broken. See `blocksRendered`.
 */
const TABLE_SCAN_LIMIT_BYTES = 2 * 1024 * 1024;

/** Whether this document is small enough for blocks to be rendered at all. */
export function blocksRendered(state: EditorState): boolean {
  return state.doc.length <= TABLE_SCAN_LIMIT_BYTES;
}

/**
 * Documents up to this size are parsed to the end before scanning for blocks.
 *
 * This is not a nicety. CodeMirror parses lazily, so `syntaxTree(state)` covers
 * only as much as has been worked through so far — a few thousand characters
 * on a fresh document. A table below that point is simply absent from the
 * tree, and a whole-document scan finds nothing while inline decorations,
 * which never look past the viewport, keep working perfectly. That asymmetry
 * is what made a real 12 KB document render its emphasis and its code spans
 * but show its table as raw pipes.
 */
const FORCE_PARSE_LIMIT_BYTES = 512 * 1024;

/** Milliseconds the forced parse may spend before we settle for what exists. */
const FORCE_PARSE_BUDGET_MS = 25;

/**
 * The best tree available for a whole-document scan.
 *
 * `allowForce` is false while the user is typing. Forcing the parse forward
 * there costs its full budget on every keystroke, synchronously, inside state
 * construction — measured at tens of milliseconds on a large file. The parse
 * catches up on its own a moment later and the field re-scans then, so the
 * only thing waiting buys is a stutter.
 */
function scanTree(state: EditorState, allowForce: boolean): Tree {
  if (allowForce && state.doc.length <= FORCE_PARSE_LIMIT_BYTES) {
    const complete = ensureSyntaxTree(state, state.doc.length, FORCE_PARSE_BUDGET_MS);
    if (complete) return complete;
  }
  return syntaxTree(state);
}

const HIDDEN = Decoration.replace({});

export interface Built {
  decorations: Range<Decoration>[];
  atomics: Range<Decoration>[];
}

function pushReplace(built: Built, deco: Decoration, from: number, to: number): void {
  if (to <= from) return;
  const range = deco.range(from, to);
  built.decorations.push(range);
  built.atomics.push(range);
}

function pushHide(built: Built, from: number, to: number): void {
  pushReplace(built, HIDDEN, from, to);
}

function pushMark(built: Built, cls: string, from: number, to: number): void {
  if (to <= from) return;
  built.decorations.push(Decoration.mark({ class: cls }).range(from, to));
}

function pushLine(built: Built, cls: string, linePos: number): void {
  built.decorations.push(Decoration.line({ class: cls }).range(linePos));
}

/**
 * End of the whitespace run following a block marker.
 *
 * `#   Heading` is legal Markdown, and hiding only one of those spaces left
 * the rendered heading indented by the rest.
 */
function afterMarkerSpace(state: EditorState, from: number): number {
  const line = state.doc.lineAt(from);
  let to = from;
  while (to < line.to && /[ \t]/.test(state.doc.sliceString(to, to + 1))) to += 1;
  return to;
}

/** Line classes for a block, clamped to the range we are actually drawing. */
function decorateLines(
  built: Built,
  state: EditorState,
  cls: string,
  from: number,
  to: number,
  extra?: (lineNumber: number, first: number, last: number) => string | null
): void {
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to).number;
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n);
    const suffix = extra?.(n, first, last);
    pushLine(built, suffix ? `${cls} ${suffix}` : cls, line.from);
  }
}

// ---------------------------------------------------------------------------
// Inline layer (view plugin, viewport-bound)
// ---------------------------------------------------------------------------

/**
 * Build the inline decorations for one span of the document.
 * Exported so the rendering rules can be tested without a laid-out view.
 */
export function buildInlineForRange(state: EditorState, from: number, to: number): Built {
  const active = computeActive(state, isFrozen(state));
  const dir = state.facet(documentDir);
  const built: Built = { decorations: [], atomics: [] };

  // Front matter is metadata, and the parser has no idea: it reads the opening
  // `---` as a rule and the closing one as a heading underline. Style those
  // lines as a block and keep the tree's opinion of them out of it.
  const matter = frontmatterRange(state);
  if (matter && matter.from < to && matter.to > from) {
    for (let n = matter.firstLine; n <= matter.lastLine; n++) {
      const line = state.doc.line(n);
      const edge =
        n === matter.firstLine
          ? ' md-frontmatter-first'
          : n === matter.lastLine
            ? ' md-frontmatter-last'
            : '';
      pushLine(built, `md-frontmatter${edge}`, line.from);
    }
  }

  // Ranges the block layer owns. Inline decorations inside them are either
  // thrown away (the block is drawn as a widget) or actively harmful (the
  // block is showing its source for editing, and concealing the markup there
  // means the pipes no longer line up with the text).
  const owned = renderedBlocks(state);
  const insideBlock = (pos: number): boolean => owned.some((b) => pos >= b.from && pos < b.to);

  // A node that merely starts inside a block can run past it: a quote whose
  // first lines are a table goes on after the table ends.
  const swallowed = (a: number, b: number): boolean =>
    owned.some((block) => a >= block.from && b <= block.to);

  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (swallowed(node.from, node.to)) return false;
      if (isInFrontmatter(matter, node.from, node.to)) return false;
      return handleNode(node, state, active, dir, built, from, to);
    }
  });

  addInlineMath(state, active, built, from, to, insideBlock);

  return built;
}

/**
 * `$…$` formulas, found by the shared scanner in mathScan.ts — the same one
 * the exporter uses, so a document renders identically on screen and in the
 * file it is exported to.
 */
function addInlineMath(
  state: EditorState,
  active: ActiveContext,
  built: Built,
  from: number,
  to: number,
  insideBlock: (pos: number) => boolean = () => false
): void {
  const text = state.doc.sliceString(from, to);

  for (const math of findInlineMath(text)) {
    const start = from + math.from;
    const end = from + math.to;

    if (
      !insideBlock(start) &&
      !isLineActive(active, state.doc.lineAt(start).number) &&
      !isInsideCode(state, start) &&
      !overlapsExisting(built, start, end)
    ) {
      pushReplace(
        built,
        Decoration.replace({ widget: new MathWidget(math.formula, false, start) }),
        start,
        end
      );
    }
  }
}

function isInsideCode(state: EditorState, pos: number, tree = syntaxTree(state)): boolean {
  let node = tree.resolveInner(pos, 1);
  while (node) {
    if (/Code/.test(node.name)) return true;
    if (!node.parent) return false;
    node = node.parent;
  }
  return false;
}

function overlapsExisting(built: Built, from: number, to: number): boolean {
  return built.atomics.some((range) => range.from < to && range.to > from);
}

function buildInline(view: EditorView): Built {
  const built: Built = { decorations: [], atomics: [] };

  for (const visible of view.visibleRanges) {
    const part = buildInlineForRange(view.state, visible.from, visible.to);
    built.decorations.push(...part.decorations);
    built.atomics.push(...part.atomics);
  }

  return built;
}

type NodeRef = Parameters<
  NonNullable<Parameters<ReturnType<typeof syntaxTree>['iterate']>[0]['enter']>
>[0];

function handleNode(
  node: NodeRef,
  state: EditorState,
  active: ActiveContext,
  dir: string,
  built: Built,
  visibleFrom: number,
  visibleTo: number
): boolean | void {
  const name = node.name;
  const lineNumberAt = (pos: number): number => state.doc.lineAt(pos).number;
  const lineActive = (pos: number): boolean => isLineActive(active, lineNumberAt(pos));

  // — Headings —
  const atx = /^ATXHeading([1-6])$/.exec(name);
  if (atx) {
    pushLine(built, `md-h${atx[1]}`, state.doc.lineAt(node.from).from);
    return;
  }
  const setext = /^SetextHeading([12])$/.exec(name);
  if (setext) {
    // Both lines carry the class: the underline is concealed, and without the
    // class its now-empty line rendered at body height as a phantom gap.
    decorateLines(
      built,
      state,
      `md-h${setext[1]}`,
      node.from,
      Math.min(node.to, visibleTo),
      (n, first, last) => (n === last && last > first ? 'md-setext-underline' : null)
    );
    return;
  }
  if (name === 'HeaderMark') {
    if (!lineActive(node.from)) {
      pushHide(built, node.from, afterMarkerSpace(state, node.to));
    }
    return;
  }

  // — Inline emphasis —
  if (name === 'StrongEmphasis') {
    pushMark(built, 'md-bold', node.from, node.to);
    return;
  }
  if (name === 'Emphasis') {
    pushMark(built, 'md-italic', node.from, node.to);
    return;
  }
  if (name === 'Strikethrough') {
    pushMark(built, 'md-strike', node.from, node.to);
    return;
  }
  if (name === 'InlineCode') {
    pushMark(built, 'md-code', node.from, node.to);
    return;
  }
  if (name === 'EmphasisMark' || name === 'StrikethroughMark') {
    if (!lineActive(node.from)) pushHide(built, node.from, node.to);
    return;
  }

  // — Fenced code —
  if (name === 'FencedCode') {
    decorateLines(
      built,
      state,
      'md-codeblock-line',
      Math.max(node.from, visibleFrom),
      Math.min(node.to, visibleTo),
      (n) => {
        const first = state.doc.lineAt(node.from).number;
        const last = state.doc.lineAt(node.to).number;
        if (n === first) return 'md-codeblock-first';
        if (n === last) return 'md-codeblock-last';
        return null;
      }
    );
    return;
  }
  if (name === 'CodeMark') {
    const parent = node.node.parent;
    if (parent?.name === 'FencedCode' && node.from === parent.from && !lineActive(node.from)) {
      const info = parent.getChild('CodeInfo');
      const language = info ? state.doc.sliceString(info.from, info.to) : '';
      const text = parent.getChild('CodeText');
      let code = text ? state.doc.sliceString(text.from, text.to) : '';
      if (code.endsWith('\n')) code = code.slice(0, -1);
      // Replace the whole opening line so the chip can sit as a header —
      // language on the left, copy on the right — rather than a three-backtick
      // stub that cannot stretch across the panel.
      const line = state.doc.lineAt(node.from);
      pushReplace(
        built,
        Decoration.replace({
          widget: new FenceChipWidget(language, info ? info.from : node.to, code)
        }),
        node.from,
        line.to
      );
      return;
    }
    if (!lineActive(node.from)) pushHide(built, node.from, node.to);
    return;
  }
  if (name === 'CodeInfo') {
    // Covered by the opening-line chip while the fence is concealed.
    return;
  }

  // — Links and images —
  if (name === 'Image') {
    if (!lineActive(node.from)) {
      const { url, textFrom, textTo } = linkParts(state, node.node);

      if (url !== null) {
        const target = bareDestination(url);
        const alt = textTo > textFrom ? state.doc.sliceString(textFrom, textTo) : '';
        pushReplace(
          built,
          Decoration.replace({ widget: new ImageWidget(target, alt, dir, node.from) }),
          node.from,
          node.to
        );
      }
    }
    return false; // children are part of the syntax we just handled
  }
  if (name === 'Link') {
    pushMark(built, 'md-link', node.from, node.to);
    return;
  }
  if (name === 'Autolink') {
    // `<https://…>` is its own text; only the angle brackets go.
    pushMark(built, 'md-link', node.from, node.to);
    return;
  }
  if (name === 'LinkMark' || name === 'LinkTitle') {
    if (!lineActive(node.from)) pushHide(built, node.from, node.to);
    return;
  }
  if (name === 'LinkLabel') {
    // The `[ref]` half of `[text][ref]`. Left visible it leaks into the
    // rendered text as "text[ref]".
    const parent = node.node.parent?.name;
    if (parent === 'Link' && !lineActive(node.from)) pushHide(built, node.from, node.to);
    return;
  }
  if (name === 'URL') {
    const parent = node.node.parent?.name;
    // A bare autolink is the visible text — only hide the URL of `[a](b)`.
    if ((parent === 'Link' || parent === 'Image') && !lineActive(node.from)) {
      // Only the destination: an address that *is* the label stays on screen.
      const { textTo } = linkParts(state, node.node.parent!);
      if (node.from >= textTo) pushHide(built, node.from, node.to);
    } else if (!parent || parent === 'Paragraph') {
      pushMark(built, 'md-link', node.from, node.to);
    }
    return;
  }
  if (name === 'LinkReference') {
    // A `[ref]: https://…` definition line. Half-concealing it deleted the
    // colon and left the rest; it is metadata, so it stays as written.
    return false;
  }

  // — Lists —
  if (name === 'ListMark') {
    const listKind = node.node.parent?.parent?.name;
    if (listKind === 'OrderedList') {
      pushMark(built, 'md-li-num', node.from, node.to);
      return;
    }
    if (!lineActive(node.from)) {
      pushReplace(built, Decoration.replace({ widget: new BulletWidget() }), node.from, node.to);
    }
    return;
  }
  if (name === 'TaskMarker') {
    const text = state.doc.sliceString(node.from, node.to);
    const checked = /[xX]/.test(text);
    if (!lineActive(node.from)) {
      pushReplace(
        built,
        Decoration.replace({ widget: new CheckboxWidget(checked) }),
        node.from,
        node.to
      );
    }
    if (checked) {
      const item = node.node.parent;
      if (item) pushMark(built, 'md-task-done', node.to, Math.min(item.to, visibleTo));
    }
    return;
  }

  // — Quotes —
  if (name === 'Blockquote') {
    decorateLines(
      built,
      state,
      'md-quote',
      Math.max(node.from, visibleFrom),
      Math.min(node.to, visibleTo)
    );
    return;
  }
  if (name === 'QuoteMark') {
    if (!lineActive(node.from)) {
      pushHide(built, node.from, afterMarkerSpace(state, node.to));
    }
    return;
  }

  // — Rules —
  if (name === 'HorizontalRule') {
    if (!lineActive(node.from)) {
      pushReplace(
        built,
        Decoration.replace({ widget: new HrWidget(node.from) }),
        node.from,
        node.to
      );
    }
    return false;
  }

  // — Raw HTML is shown as text, never rendered —
  if (name === 'HTMLBlock' || name === 'HTMLTag') {
    pushMark(built, 'md-html', node.from, Math.min(node.to, visibleTo));
    return false;
  }
}

class InlinePreviewPlugin implements PluginValue {
  decorations: DecorationSet;
  atomics: DecorationSet;

  constructor(view: EditorView) {
    const built = buildInline(view);
    this.decorations = Decoration.set(built.decorations, true);
    this.atomics = Decoration.set(built.atomics, true);
  }

  update(update: ViewUpdate): void {
    // `treeAdvanced` matters as much as the rest: until the parser reaches a
    // region there are no nodes there to decorate, and nothing else would
    // prompt a rebuild once it gets there.
    const treeAdvanced = syntaxTree(update.state) !== syntaxTree(update.startState);
    const startedEditing = update.transactions.some((tr) =>
      tr.effects.some((e) => e.is(setEditing))
    );

    if (
      update.docChanged ||
      update.selectionSet ||
      update.viewportChanged ||
      treeAdvanced ||
      startedEditing
    ) {
      const built = buildInline(update.view);
      this.decorations = Decoration.set(built.decorations, true);
      this.atomics = Decoration.set(built.atomics, true);
    }
  }
}

const inlinePreview = ViewPlugin.fromClass(InlinePreviewPlugin, {
  decorations: (plugin) => plugin.decorations,
  provide: (plugin) =>
    EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomics ?? Decoration.none)
});

// ---------------------------------------------------------------------------
// Block layer (state field — tables span line breaks)
// ---------------------------------------------------------------------------

type BlockKind = 'table' | 'mermaid' | 'math' | 'image';

interface BlockRange {
  kind: BlockKind;
  from: number;
  to: number;
  /** For an image this is the destination; otherwise the block's body. */
  source: string;
  /** Source-only class applied while the block is being edited. */
  srcClass: string;
  /** Images only. */
  alt?: string;
}

interface BlockState {
  blocks: BlockRange[];
  /** Paragraphs that span more than one line, for the soft-break merge. */
  paragraphs: Array<{ from: number; to: number }>;
  decorations: DecorationSet;
}

function scanBlocks(state: EditorState, allowForce = true): BlockRange[] {
  if (state.doc.length > TABLE_SCAN_LIMIT_BYTES) return [];
  const found: BlockRange[] = [];
  const tree = scanTree(state, allowForce);

  tree.iterate({
    enter: (node) => {
      if (node.name === 'Table') {
        // In a quote or an indented list the markers in front of the first row
        // belong to the block, or they are left behind as a line of their own.
        const line = state.doc.lineAt(node.from);
        const lead = state.doc.sliceString(line.from, node.from);
        const from = /^[ \t>]*$/.test(lead) ? line.from : node.from;
        found.push({
          kind: 'table',
          from,
          to: node.to,
          source: state.doc.sliceString(from, node.to),
          srcClass: 'md-table-src'
        });
        return false;
      }

      // An image alone on its line is a block, not a word: it is the only
      // inline element big enough that replacing it with its own URL would
      // move the page. Handled here so it can show source and picture at once.
      if (node.name === 'Image') {
        const line = state.doc.lineAt(node.from);
        const alone = line.text.trim() === state.doc.sliceString(node.from, node.to).trim();
        if (!alone) return false;

        const { url, textFrom, textTo } = linkParts(state, node.node);
        if (url === null) return false;

        found.push({
          kind: 'image',
          from: line.from,
          to: line.to,
          source: bareDestination(url),
          alt: textTo > textFrom ? state.doc.sliceString(textFrom, textTo) : '',
          srcClass: 'md-img-src'
        });
        return false;
      }

      if (node.name === 'FencedCode') {
        const info = node.node.getChild('CodeInfo');
        const language = info ? state.doc.sliceString(info.from, info.to).trim() : '';
        if (language.toLowerCase() !== 'mermaid') return false;

        const body = node.node.getChild('CodeText');
        found.push({
          kind: 'mermaid',
          from: node.from,
          to: node.to,
          source: body ? state.doc.sliceString(body.from, body.to) : '',
          srcClass: 'md-codeblock-line'
        });
        return false;
      }

      return undefined;
    }
  });

  found.push(...scanDisplayMath(state, tree));
  found.sort((a, b) => a.from - b.from);
  return found;
}

/**
 * `$$` on its own line opens and closes a display formula.
 *
 * Walked with a line iterator rather than `doc.line(n)`: the indexed accessor
 * is a tree lookup each time, and on a large document that walk was the whole
 * per-keystroke cost of this layer.
 */
function scanDisplayMath(state: EditorState, tree: Tree): BlockRange[] {
  const found: BlockRange[] = [];
  let openLine = -1;
  let openFrom = 0;
  let openTo = 0;

  const iter = state.doc.iterLines();
  let n = 0;
  let from = 0;

  while (true) {
    const step = iter.next();
    if (step.done) break;
    n += 1;

    const raw = step.value;
    const to = from + raw.length;
    const line = { from, to, text: raw };
    from = to + 1; // past the newline
    const text = raw.trim();

    // `$$ E = mc^2 $$` on one line: neither layer claimed it before, so it
    // rendered as literal text.
    const oneLiner = displayMathOnLine(text);
    if (oneLiner !== null && openLine < 0 && !isInsideCode(state, line.from, tree)) {
      found.push({
        kind: 'math',
        from: line.from,
        to: line.to,
        source: oneLiner,
        srcClass: 'md-math-src'
      });
      continue;
    }

    if (text !== '$$') continue;
    if (isInsideCode(state, line.from, tree)) continue;

    if (openLine < 0) {
      openLine = n;
      openFrom = line.from;
      openTo = line.to;
      continue;
    }

    found.push({
      kind: 'math',
      from: openFrom,
      to: line.to,
      source: state.doc.sliceString(openTo + 1, line.from).trim(),
      srcClass: 'md-math-src'
    });
    openLine = -1;
  }

  return found;
}

/** The rendered result shown beneath a generated block while it is edited. */
function previewWidget(block: BlockRange, dir: string): WidgetType {
  switch (block.kind) {
    case 'mermaid':
      return new MermaidWidget(block.source);
    case 'image':
      return new ImageWidget(block.source, block.alt ?? '', dir);
    default:
      return new MathWidget(block.source, true);
  }
}

/** `row:col` of the table cell the selection lies in, to mark it in the grid. */
function selectedCell(state: EditorState, block: BlockRange): string | null {
  const main = state.selection.main;
  if (main.empty || main.from < block.from || main.to > block.to) return null;
  const grid = readGrid(block.source, block.from);
  if (!grid) return null;
  const { row, col } = cellAt(grid, main.head);
  return `${row}:${col}`;
}

/**
 * A table is edited in its rendered grid and never opens into source
 * (ADR-003 §3), so it is drawn the same way wherever the caret is.
 */
function tableDecoration(state: EditorState, block: BlockRange): Decoration {
  return Decoration.replace({
    widget: new TableWidget(
      block.source,
      block.from,
      isReaderMode(state) || state.readOnly,
      selectedCell(state, block)
    ),
    block: true
  });
}

function blockWidget(
  block: BlockRange & { kind: Exclude<BlockKind, 'table'> },
  dir: string
): Decoration {
  switch (block.kind) {
    case 'mermaid':
      return Decoration.replace({
        widget: new MermaidWidget(block.source, block.from),
        block: true
      });
    case 'image':
      return Decoration.replace({
        widget: new ImageWidget(block.source, block.alt ?? '', dir, block.from),
        block: true
      });
    case 'math':
      return Decoration.replace({
        widget: new MathWidget(block.source, true, block.from),
        block: true
      });
  }
}

/**
 * Whether a block's source is a *description* of its content rather than the
 * content itself (ADR-003).
 *
 * `\int_{-\infty}^{\infty}` and `graph TD; A-->B` cannot be judged by reading
 * them, so while they are edited the rendered result stays on screen beside
 * the source. A table is the opposite case: the cell text *is* the content,
 * so showing both would only duplicate it.
 */
function isGenerated(kind: BlockKind): boolean {
  return kind === 'math' || kind === 'mermaid' || kind === 'image';
}

function blockDecorations(
  state: EditorState,
  blocks: BlockRange[],
  paragraphs: Array<{ from: number; to: number }>
): DecorationSet {
  const active = computeActive(state, isFrozen(state));
  const dir = state.facet(documentDir);
  const ranges: Range<Decoration>[] = [];

  // A paragraph the caret is not in reads as one paragraph, whatever the
  // author's line breaks. Inside one, the source comes back.
  for (const paragraph of paragraphs) {
    if (isRangeActive(active, paragraph.from, paragraph.to)) continue;
    ranges.push(...softBreakRanges(state, paragraph.from, paragraph.to));
  }

  for (const block of blocks) {
    if (block.kind === 'table') {
      ranges.push(tableDecoration(state, block).range(block.from, block.to));
      continue;
    }
    if (isRangeActive(active, block.from, block.to)) {
      // Being edited: show the source, styled so it still reads as a block.
      const first = state.doc.lineAt(block.from).number;
      const last = state.doc.lineAt(block.to).number;
      for (let n = first; n <= last; n++) {
        ranges.push(Decoration.line({ class: block.srcClass }).range(state.doc.line(n).from));
      }

      // …and, for a generated block, keep the result underneath it as a live
      // preview. Placing the widget after the block rather than over it means
      // the caret never causes the page to collapse.
      if (isGenerated(block.kind)) {
        ranges.push(
          Decoration.widget({
            widget: previewWidget(block, dir),
            block: true,
            side: 1
          }).range(block.to)
        );
      }
      continue;
    }
    ranges.push(blockWidget({ ...block, kind: block.kind }, dir).range(block.from, block.to));
  }

  return Decoration.set(ranges, true);
}

/**
 * Every paragraph in the document, for the soft-break merge below.
 *
 * Scanned with the blocks and cached with them: this runs when the text or the
 * tree changes, never when the caret moves. The same size guard applies — in a
 * document too large to scan, paragraphs keep their hand-made line breaks, the
 * way tables there keep their source.
 */
function scanParagraphs(
  state: EditorState,
  allowForce = true
): Array<{ from: number; to: number }> {
  if (state.doc.length > TABLE_SCAN_LIMIT_BYTES) return [];
  const found: Array<{ from: number; to: number }> = [];

  scanTree(state, allowForce).iterate({
    enter: (node) => {
      if (node.name !== 'Paragraph') return;
      if (state.doc.lineAt(node.from).number !== state.doc.lineAt(node.to).number) {
        found.push({ from: node.from, to: node.to });
      }
      return false;
    }
  });

  return found;
}

/**
 * Replace the line breaks inside one paragraph with spaces.
 *
 * A single newline inside a paragraph is a space in CommonMark, and every
 * renderer flows it as one. A live editor is tempted to disagree, because in
 * CodeMirror a line of the file is a line of the screen — and so a document
 * wrapped by hand at seventy-six columns was drawn as four short lines in a
 * column wide enough for two, with the right half of the page empty.
 *
 * Two things are left alone. A hard break — two spaces or a backslash at the
 * end of a line — asks for the break on purpose and keeps it. And the
 * whitespace either side of the newline goes with it, so what appears is
 * exactly one space rather than the two or three hand-wrapped text carries.
 *
 * The file is not touched. A caret anywhere inside the paragraph puts the
 * lines back, which is ADR-003's rule and what keeps the wrapping editable by
 * whoever maintains it.
 */
function softBreakRanges(state: EditorState, from: number, to: number): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = [];
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to).number;

  for (let n = first; n < last; n += 1) {
    const line = state.doc.line(n);
    const next = state.doc.line(n + 1);
    if (/(\s{2}|\\)$/.test(line.text)) continue;

    const trailing = line.text.length - line.text.trimEnd().length;
    const indent = next.text.length - next.text.trimStart().length;
    const start = line.to - trailing;
    const end = Math.min(next.from + indent, next.to);
    if (end > start) {
      ranges.push(Decoration.replace({ widget: new SoftBreakWidget() }).range(start, end));
    }
  }

  return ranges;
}

function moveBlock(tr: Transaction, block: BlockRange): BlockRange {
  const from = tr.changes.mapPos(block.from, -1);
  const to = tr.changes.mapPos(block.to, 1);
  return block.kind === 'table'
    ? { ...block, from, to, source: tr.state.doc.sliceString(from, to) }
    : { ...block, from, to };
}

/**
 * Tables the parser has not reached again keep their place: a partial tree
 * says nothing about them, and dropping one would close the cell being typed in.
 */
function keepUnparsed(tr: Transaction, before: BlockRange[], found: BlockRange[]): BlockRange[] {
  const parsed = syntaxTree(tr.state).length;
  if (parsed >= tr.state.doc.length || tr.state.doc.length > TABLE_SCAN_LIMIT_BYTES) return found;

  const kept = before
    .filter((block) => block.kind === 'table')
    .map((block) => moveBlock(tr, block))
    .filter((block) => block.to >= parsed && readGrid(block.source, block.from) !== null);
  if (kept.length === 0) return found;

  const rest = found.filter((a) => !kept.some((b) => a.from <= b.to && a.to >= b.from));
  return [...rest, ...kept].sort((a, b) => a.from - b.from);
}

const blockPreview = StateField.define<BlockState>({
  create(state) {
    const blocks = scanBlocks(state);
    const paragraphs = scanParagraphs(state);
    return { blocks, paragraphs, decorations: blockDecorations(state, blocks, paragraphs) };
  },

  update(value, tr) {
    // The parser works through a document in chunks, so a block further down
    // simply does not exist in the tree yet when this field is first created.
    // Watching for the tree to advance is therefore not an optimisation — it
    // is the only reason blocks below the first parsed region ever appear.
    const treeAdvanced = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    // The transaction that begins editing carries nothing else — no text
    // change, no selection. Without this the document stayed frozen until
    // some *later* transaction happened to rebuild it, which is why the first
    // click never revealed anything and the second one did.
    const startedEditing = tr.effects.some((e) => e.is(setEditing));

    if (!tr.docChanged && !tr.selection && !tr.reconfigured && !treeAdvanced && !startedEditing)
      return value;

    // A cell edit leaves every block where it was, so they are moved with the
    // text rather than found again: while typing, the parser may not have got
    // back to this table yet, and losing it would take the open cell with it.
    const typed = tr.annotation(tableEdit) === true;
    const rescan = (tr.docChanged && !typed) || treeAdvanced;
    const blocks = rescan
      ? keepUnparsed(tr, value.blocks, scanBlocks(tr.state, !tr.docChanged))
      : typed
        ? value.blocks.map((block) => moveBlock(tr, block))
        : value.blocks;
    const paragraphs = rescan
      ? scanParagraphs(tr.state, !tr.docChanged)
      : typed
        ? value.paragraphs.map((p) => ({
            from: tr.changes.mapPos(p.from, 1),
            to: tr.changes.mapPos(p.to, -1)
          }))
        : value.paragraphs;
    return { blocks, paragraphs, decorations: blockDecorations(tr.state, blocks, paragraphs) };
  },

  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    // Blocks are deliberately NOT in `atomicRanges`.
    //
    // An atomic range is one the caret steps over, which is right for a hidden
    // `**` marker and wrong for a table: Down would leap the whole thing,
    // twenty rows at a time, with no way to walk into it. Left non-atomic, the
    // caret enters, the selection opens the block in the same transaction, and
    // its source is showing by the time the frame is drawn.
    //
    // What a rendered block *does* need is protection from being deleted
    // whole while it is drawn as one object.
    protectRenderedBlocks(field)
  ]
});

/**
 * Refuse a deletion that would swallow a block the reader cannot see the
 * inside of.
 *
 * While a table is drawn as a grid it looks like one object, and a single
 * Backspace at its edge would take all of it — twenty rows gone, with an undo
 * the reader has no reason to expect they need. Deleting is fine once the
 * block is open and its text is on screen; this only stops it happening
 * blind.
 */
function protectRenderedBlocks(field: StateField<BlockState>): Extension {
  return EditorState.transactionFilter.of((tr) => {
    // A reload, and a reformat of the whole document, replace text on purpose.
    if (!tr.docChanged || tr.isUserEvent('input.reload') || tr.isUserEvent('input.reformat')) {
      return tr;
    }

    const blocks = tr.startState.field(field, false)?.blocks;
    if (!blocks || blocks.length === 0) return tr;

    const active = computeActive(tr.startState, isFrozen(tr.startState));
    let blocked = false;

    tr.changes.iterChangedRanges((fromA, toA) => {
      if (toA <= fromA) return; // pure insertion
      for (const block of blocks) {
        if (block.kind === 'table') {
          // A table never opens; deleting it is deliberate only when the
          // reader has selected it.
          const chosen = tr.startState.selection.ranges.some(
            (r) => !r.empty && r.from <= block.from && r.to >= block.to
          );
          if (chosen) continue;
        } else if (isRangeActive(active, block.from, block.to)) continue; // open: visible
        // Only a deletion that reaches past the block's own edges is blind.
        if (fromA <= block.from && toA >= block.to) blocked = true;
      }
    });

    return blocked ? [] : tr;
  });
}

/** Exposed for tests: which blocks the field would render. */
export function scanBlocksForTest(state: EditorState): BlockRange[] {
  return scanBlocks(state);
}

export type { BlockRange };

/**
 * The block ranges currently rendered as widgets.
 *
 * Vertical caret movement needs these: a replaced block has no visual lines
 * inside it, so Up and Down step straight over it unless something puts the
 * caret in deliberately.
 */
export function renderedBlocks(state: EditorState): BlockRange[] {
  return state.field(blockPreview, false)?.blocks ?? [];
}

/** The table an end of the selection is in, if either is in one. */
function tableAtSelection(state: EditorState): BlockRange | undefined {
  const { from, to } = state.selection.main;
  const within = (pos: number, block: BlockRange): boolean => pos >= block.from && pos <= block.to;
  return renderedBlocks(state).find(
    (b) => b.kind === 'table' && (within(from, b) || within(to, b))
  );
}

/** Whether block commands must stand back: a row of a table holds no blocks. */
export function selectionInTable(state: EditorState): boolean {
  return tableAtSelection(state) !== undefined;
}

/** Paste into the selected table cell; false when the selection is in none. */
export function pasteIntoTable(view: EditorView, text: string, html = ''): boolean {
  const table = tableAtSelection(view.state);
  if (!table) return false;
  pasteIntoCell(view, table.source, table.from, text, html);
  return true;
}

/**
 * Flip the document into "editing" the moment the user touches it, and back
 * to a clean reading surface when focus leaves.
 */
/** Pending mouseup reveal, cancelled if the view goes away before it fires. */
let pendingRevealUp: (() => void) | null = null;

function cancelPendingReveal(): void {
  if (pendingRevealUp) {
    window.removeEventListener('mouseup', pendingRevealUp);
    pendingRevealUp = null;
  }
}

const editingTracker = EditorView.domEventHandlers({
  mousedown: (_event, view) => {
    if (view.composing) return false;
    // Reading Mode is deliberate: clicks select and copy, they do not start
    // an edit session that would unwrap the line under the pointer later.
    if (isReaderMode(view.state)) return false;
    if (!view.state.field(editingField, false)) {
      cancelPendingReveal();
      // Reveal on mouseup, not mousedown. Revealing syntax re-flows the
      // line; doing that before CodeMirror resolves the click puts the caret
      // in the wrong place, and doing it mid-drag (the old setTimeout(0))
      // rebuilt decorations under a live native selection — the first line
      // of a code block jumped, and the selection landed on the wrong span.
      const onUp = (): void => {
        pendingRevealUp = null;
        window.removeEventListener('mouseup', onUp);
        if (!view.dom.isConnected) return;
        if (isReaderMode(view.state)) return;
        if (view.state.field(editingField, false)) return;
        view.dispatch({ effects: setEditing.of(true) });
      };
      pendingRevealUp = onUp;
      window.addEventListener('mouseup', onUp);
    }
    return false;
  },
  keydown: (_event, view) => {
    // Never mid-composition. An input method builds a word over several
    // keystrokes, and a transaction dispatched between them tears down the
    // composition the browser is holding — the half-typed word disappears.
    // Anything worth revealing will still be revealed when composition ends.
    if (view.composing) return false;
    if (isReaderMode(view.state)) return false;
    if (!view.state.field(editingField, false)) {
      view.dispatch({ effects: setEditing.of(true) });
    }
    return false;
  },
  compositionend: (_event, view) => {
    if (isReaderMode(view.state)) return false;
    if (!view.state.field(editingField, false)) {
      view.dispatch({ effects: setEditing.of(true) });
    }
    return false;
  },
  blur: (_event, view) => {
    cancelPendingReveal();
    if (view.state.field(editingField, false)) {
      view.dispatch({ effects: setEditing.of(false) });
    }
    return false;
  }
});

/** Whether `text` put at `from` would be read as one more row of a table. */
function joinsTable(state: EditorState, from: number, text: string): boolean {
  if (!text || text.startsWith('|') || text.startsWith('\n')) return false;
  if (state.doc.lineAt(from).length !== 0) return false;
  return renderedBlocks(state).some((b) => b.kind === 'table' && b.to === from - 1);
}

/** Paste and drop do not pass the input handler: the same line, kept between. */
const spacingForInserts = EditorState.transactionFilter.of((tr) => {
  const inserts = tr.isUserEvent('input.paste') || tr.isUserEvent('input.drop');
  if (!tr.docChanged || !(inserts || tr.isUserEvent('move.drop'))) return tr;

  const breaks: { from: number; insert: string }[] = [];
  tr.changes.iterChanges((fromA, _toA, fromB, _toB, inserted) => {
    if (joinsTable(tr.startState, fromA, inserted.toString())) {
      breaks.push({ from: fromB, insert: '\n' });
    }
  });
  return breaks.length > 0 ? [tr, { changes: breaks, sequential: true }] : tr;
});

/**
 * A line typed directly under a table is read as another row of it. When the
 * caret sits on the blank line that ends a table, keep a blank line between.
 */
export function spaceAfterTable(
  state: EditorState,
  from: number,
  to: number,
  text: string
): TransactionSpec | null {
  if (from !== to || !joinsTable(state, from, text)) return null;
  return {
    changes: { from, insert: `\n${text}` },
    selection: { anchor: from + 1 + text.length },
    userEvent: 'input.type',
    scrollIntoView: true
  };
}

const spacing = EditorView.inputHandler.of((view, from, to, text) => {
  if (view.composing || view.state.readOnly) return false;
  const spec = spaceAfterTable(view.state, from, to, text);
  if (!spec) return false;
  view.dispatch(spec);
  return true;
});

/**
 * A caret that arrives inside a table (arrows, a jump, the toolbar's new
 * table) belongs to a cell: left in the hidden source, typing would change
 * text nobody can see.
 */
const caretIntoCell = EditorView.updateListener.of((update) => {
  const arrived =
    update.focusChanged ||
    update.transactions.some((tr) => tr.selection && !tr.annotation(tableCaret));
  if (!arrived) return;
  const view = update.view;

  queueMicrotask(() => {
    if (!view.dom.isConnected || view.composing || !view.hasFocus || view.state.readOnly) return;
    const main = view.state.selection.main;
    const block = renderedBlocks(view.state).find(
      (b) => b.kind === 'table' && main.from >= b.from && main.to <= b.to
    );
    if (block) focusPosition(view, block.source, block.from, main.anchor, main.head);
  });
});

export function livePreview(): Extension {
  return [
    editingField,
    // Highest precedence so the tracker sees every key. Handlers run until
    // one claims the event; sitting below the keymap meant that any key the
    // keymap handled — every arrow, every shortcut — never started editing.
    Prec.highest(editingTracker),
    blockPreview,
    pendingCell(),
    inlinePreview,
    spacing,
    spacingForInserts,
    caretIntoCell
  ];
}
