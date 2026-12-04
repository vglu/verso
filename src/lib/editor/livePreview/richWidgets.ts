import { EditorSelection } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { isReaderMode, setEditing } from './editing';
import { mermaidConfig, themeVariables } from '../mermaidTheme';

/**
 * Clicking a rendered block puts the caret into its source.
 *
 * Without this a widget is a dead end: the block looks finished, and there is
 * no way to get at the text behind it — which is how a Mermaid diagram or a
 * display formula becomes uneditable. Reading Mode is the exception: the
 * painted block stays painted so the reader can select and copy from it.
 */
function editOnClick(host: HTMLElement, view: EditorView, from: () => number): void {
  host.addEventListener('mousedown', (event) => {
    const target = event.target as Element | null;
    if (target?.closest?.('.md-reader') || isReaderMode(view.state)) return;
    event.preventDefault();
    const pos = Math.min(from() + 1, view.state.doc.length);
    view.dispatch({
      selection: EditorSelection.cursor(pos),
      // Clicking a rendered block to get at its source is unambiguously an
      // intent to edit; without saying so the caret arrives and the document
      // stays frozen, which reads as the click not having worked.
      effects: setEditing.of(true),
      scrollIntoView: false
    });
    view.focus();
  });
}

function readingClick(event: Event): boolean {
  const el = event.target as Element | null;
  return Boolean(el?.closest?.('.md-reader'));
}

/**
 * Widgets whose renderers are heavy (KaTeX, Mermaid). Both are imported
 * lazily: a document without formulas or diagrams never pays for them, which
 * is what keeps cold start inside its budget (ARCHITECTURE §7).
 */

let katexLoader: Promise<typeof import('katex')> | null = null;
let mermaidLoader: Promise<typeof import('mermaid')> | null = null;
let mermaidCounter = 0;

/** Diagrams already drawn once: coming back to one must not animate again. */
const drawnOnce = new Set<string>();

/** Rendered height per diagram source, keyed by the text that produced it. */
const measuredHeights = new Map<string, number>();

function loadKatex(): Promise<typeof import('katex')> {
  if (!katexLoader) {
    katexLoader = Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(
      ([mod]) => mod
    );
  }
  return katexLoader;
}

function loadMermaid(): Promise<typeof import('mermaid')> {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then((mod) => {
      mod.default.initialize(mermaidConfig());
      return mod;
    });
  }
  return mermaidLoader;
}

/** Read from the page once per theme, not once per widget per keystroke. */
let themeKey: string | null = null;

function currentThemeKey(): string {
  themeKey ??= JSON.stringify(themeVariables());
  return themeKey;
}

/** Rendered TeX, inline (`$x$`) or display (`$$x$$`). */
export class MathWidget extends WidgetType {
  constructor(
    readonly formula: string,
    readonly display: boolean,
    readonly from = -1
  ) {
    super();
  }

  eq(other: MathWidget): boolean {
    return other.formula === this.formula && other.display === this.display;
  }

  get estimatedHeight(): number {
    return this.display ? 48 : -1;
  }

  toDOM(view: EditorView): HTMLElement {
    const host = document.createElement(this.display ? 'div' : 'span');
    // Inline formulas need this as much as display ones: a rendered `$x$` is
    // otherwise a hole in the line that the mouse cannot reach.
    if (this.from >= 0) editOnClick(host, view, () => this.from);
    host.className = this.display ? 'md-math md-math-display' : 'md-math';
    // Until KaTeX arrives, show the source: never a blank gap.
    host.textContent = this.formula;

    void loadKatex()
      .then((katex) => {
        katex.default.render(this.formula, host, {
          displayMode: this.display,
          throwOnError: false,
          output: 'html',
          strict: 'ignore'
        });
        // KaTeX replaces the source placeholder; without a remasure every
        // position below the formula stays mapped against the old height.
        view.requestMeasure();
      })
      .catch(() => {
        host.classList.add('md-math-error');
        view.requestMeasure();
      });

    return host;
  }

  ignoreEvent(event: Event): boolean {
    return readingClick(event);
  }
}

/**
 * Draw a diagram into its host, replacing what is there only once the new
 * drawing exists. A repaint for a new theme therefore never shows the source
 * in between.
 */
function drawDiagram(host: HTMLElement, view: EditorView, source: string, announce: boolean): void {
  mermaidCounter += 1;
  const id = `verso-mermaid-${mermaidCounter}`;
  // Two quick theme switches: only the latest drawing may land.
  host.dataset.render = id;

  void loadMermaid()
    .then((mod) => mod.default.render(id, source))
    .then(({ svg }) => {
      if (host.dataset.render !== id) return;
      // Mermaid returns an SVG string; parse it rather than assigning
      // innerHTML so nothing from the document can execute.
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const node = doc.documentElement;
      if (node.nodeName.toLowerCase() !== 'svg') throw new Error('not an svg');
      node.querySelectorAll('script').forEach((s) => s.remove());
      const drawing = document.importNode(node, true) as unknown as SVGElement;
      if (announce && !drawnOnce.has(source)) {
        drawing.classList.add('md-first-paint');
        // Off again: an element moved in the page would replay it.
        drawing.addEventListener('animationend', () => drawing.classList.remove('md-first-paint'));
      }
      drawnOnce.add(source);
      host.replaceChildren(drawing);

      // Remember what it actually came out as, so the next estimate is a
      // measurement rather than a guess — and remasure now so the first
      // open does not keep clicking one line off until something else
      // forces a layout pass.
      requestAnimationFrame(() => {
        const height = host.getBoundingClientRect().height;
        if (height > 0) measuredHeights.set(source, Math.round(height));
        view.requestMeasure();
      });
    })
    .catch((error) => {
      if (host.dataset.render !== id) return;
      const failed = document.createElement('pre');
      failed.className = 'md-mermaid-loading md-mermaid-error';
      failed.textContent = `${source}\n\n${String(error)}`;
      host.replaceChildren(failed);
      view.requestMeasure();
    });
}

/**
 * Rendered Mermaid diagram from a ```mermaid fence.
 *
 * The theme's colours are part of the widget's identity: Mermaid bakes them
 * into the SVG it produces, so a diagram drawn for one theme has to be drawn
 * again for another.
 */
export class MermaidWidget extends WidgetType {
  readonly theme: string;

  constructor(
    readonly source: string,
    readonly from = -1
  ) {
    super();
    this.theme = currentThemeKey();
  }

  eq(other: MermaidWidget): boolean {
    return other.source === this.source && other.theme === this.theme;
  }

  /**
   * The height this diagram had last time it was drawn.
   *
   * A diagram renders asynchronously, so its first estimate is a guess from
   * the line count — and every position below it is computed against that
   * guess until the SVG arrives. Remembering the measured height means the
   * second time the document is opened, scrolled back to, or re-rendered,
   * nothing shifts.
   */
  get estimatedHeight(): number {
    return measuredHeights.get(this.source) ?? Math.max(120, this.source.split('\n').length * 26);
  }

  toDOM(view: EditorView): HTMLElement {
    const host = document.createElement('div');
    host.className = 'md-mermaid';
    host.dataset.source = this.source;
    host.dataset.from = String(this.from);
    if (this.from >= 0) editOnClick(host, view, () => Number(host.dataset.from));

    const placeholder = document.createElement('pre');
    placeholder.className = 'md-mermaid-loading';
    placeholder.textContent = this.source;
    host.appendChild(placeholder);

    // Not the preview under open source: it is redrawn while the reader types.
    drawDiagram(host, view, this.source, this.from >= 0);
    return host;
  }

  /** The same diagram in new colours keeps its element, and its old drawing. */
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    // A block that opens on click and one that does not are different elements.
    const clickable = Number(dom.dataset.from) >= 0;
    if (dom.dataset.source !== this.source || clickable !== this.from >= 0) return false;
    dom.dataset.from = String(this.from);
    drawDiagram(dom, view, this.source, false);
    return true;
  }

  /** Reading Mode keeps the diagram selectable; otherwise clicks open source. */
  ignoreEvent(event: Event): boolean {
    return readingClick(event);
  }
}

/** Drop the configured renderer so the next diagram picks up the new theme. */
export function resetMermaid(): void {
  mermaidLoader = null;
  themeKey = null;
}

/** Event the app fires after switching themes. */
export const THEME_CHANGED_EVENT = 'verso:theme-changed';

// Registered when the module loads, so it runs before any editor reacts — and
// also when no editor is there to react.
if (typeof window !== 'undefined') window.addEventListener(THEME_CHANGED_EVENT, resetMermaid);
