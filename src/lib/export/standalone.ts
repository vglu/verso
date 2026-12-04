import type { EditorState } from '@codemirror/state';
import { EXPORT_CSS } from './exportCss';
import {
  escapeHtml,
  fenceSource,
  fullTree,
  isMarkdownState,
  renderDocumentHtml
} from './renderHtml';
import { resetMermaid } from '../editor/livePreview/richWidgets';
import { mermaidConfig, mermaidShape } from '../editor/mermaidTheme';
import { readImageDataUri } from '../ipc/commands';
import { isRemoteUrl } from '../editor/pathUtil';
import { referencedFile } from '../editor/references';

/**
 * A whole HTML page, carrying everything it needs.
 *
 * "Standalone" is the entire promise: the file has to survive being mailed,
 * moved to a stick, or opened on a machine that has never heard of this
 * application. So the stylesheet is inlined, the reader's own theme colours
 * are written into it, pictures are embedded, diagrams are SVG, and formulas
 * are MathML — which browsers draw themselves, with no stylesheet and no
 * fonts to go missing.
 */

/** The design tokens an exported page needs, read from the live application. */
const TOKENS = [
  '--bg',
  '--bg-app',
  '--bg-panel',
  '--bg-code',
  '--fg',
  '--fg-ui',
  '--fg-muted',
  '--fg-faint',
  '--heading',
  '--accent',
  '--border',
  '--quote-border',
  '--font-text',
  '--font-mono'
];

function themeTokens(): string {
  if (typeof getComputedStyle !== 'function') return '';
  const style = getComputedStyle(document.documentElement);
  const lines = TOKENS.map((name) => `  ${name}: ${style.getPropertyValue(name).trim()};`);
  return `:root {\n${lines.join('\n')}\n}`;
}

export interface ExportOptions {
  /** Title for the page, usually the file name without its extension. */
  title: string;
  /** Folder of the document, for resolving relative image paths. */
  dir: string;
  /** Width of the text column, matching the reader's own setting. */
  pageWidth?: number;
  /** Colours for diagrams; the page's own by default. */
  diagramPalette?: DiagramPalette;
  /** Told what could not be put into the page. */
  onIncomplete?: (missing: { images: number; diagrams: number }) => void;
}

/** Formulas as MathML: no stylesheet, no fonts, drawn by the browser itself. */
export async function mathRenderer(): Promise<(formula: string, display: boolean) => string> {
  const katex = await import('katex');
  return (formula, display) => {
    try {
      return katex.default.renderToString(formula, {
        displayMode: display,
        output: 'mathml',
        throwOnError: false,
        strict: 'ignore'
      });
    } catch {
      return escapeHtml(formula);
    }
  };
}

/** The reader's own colours, or ink-on-paper for printing. */
export type DiagramPalette = 'theme' | 'paper';

/** Mermaid fences in the order the renderer will meet them. */
function diagramSources(state: EditorState): string[] {
  const sources: string[] = [];
  if (!isMarkdownState(state)) return sources;
  fullTree(state).iterate({
    enter: (node) => {
      if (node.name !== 'FencedCode') return;
      const info = node.node.getChild('CodeInfo');
      const language = info ? state.doc.sliceString(info.from, info.to).trim() : '';
      if (language.toLowerCase() === 'mermaid') sources.push(fenceSource(state, node.node));
    }
  });
  return sources;
}

/**
 * Diagrams as SVG, drawn once here rather than by whoever opens the file.
 *
 * Mermaid renders asynchronously, and the document walk is synchronous — so
 * the diagrams are drawn first, in document order, and handed to the walk as
 * a finished list.
 */
export async function renderDiagrams(
  state: EditorState,
  palette: DiagramPalette = 'theme'
): Promise<string[]> {
  const sources = diagramSources(state);
  if (sources.length === 0) return [];

  const mermaid = await import('mermaid');
  mermaid.default.initialize(
    palette === 'theme'
      ? mermaidConfig()
      : { startOnLoad: false, securityLevel: 'strict', theme: 'neutral', ...mermaidShape }
  );

  const out: string[] = [];
  for (let i = 0; i < sources.length; i++) {
    try {
      const { svg } = await mermaid.default.render(`verso-export-${i}`, sources[i]!);
      out.push(svg);
    } catch {
      out.push(''); // falls back to the fence as code
    }
  }
  // Mermaid is one shared instance: the editor must set it up again for itself.
  resetMermaid();
  return out;
}

/** Local pictures become data URIs; remote ones are left as they are. */
async function embedImages(
  state: EditorState,
  dir: string
): Promise<{ embedded: Map<string, string>; missing: number }> {
  // Asking the renderer which pictures there are, rather than reading the
  // Markdown a second time with a pattern.
  const urls = new Set<string>();
  renderDocumentHtml(state, {
    image: (url) => {
      if (!isRemoteUrl(url) && !url.startsWith('data:')) urls.add(url);
      return url;
    }
  });

  const embedded = new Map<string, string>();
  let missing = 0;
  for (const url of urls) {
    try {
      embedded.set(url, await readImageDataUri(referencedFile(url, dir)));
    } catch {
      // A picture that cannot be read stays a link: better a broken image in
      // the export than no export at all. But the reader is told.
      missing += 1;
    }
  }
  return { embedded, missing };
}

export async function buildStandaloneHtml(
  state: EditorState,
  options: ExportOptions
): Promise<string> {
  const [math, diagrams, images] = await Promise.all([
    mathRenderer(),
    renderDiagrams(state, options.diagramPalette),
    embedImages(state, options.dir)
  ]);

  const body = renderDocumentHtml(state, {
    math,
    diagram: (_source, index) => diagrams[index] || null,
    image: (url) => images.embedded.get(url) ?? url
  });

  const failed = diagrams.filter((svg) => !svg).length;
  if (images.missing > 0 || failed > 0) {
    options.onIncomplete?.({ images: images.missing, diagrams: failed });
  }

  const width = options.pageWidth ? `  --page-width: ${options.pageWidth}px;\n` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Verso">
<title>${escapeHtml(options.title)}</title>
<style>
${themeTokens()}
:root {
${width}}
${EXPORT_CSS}
</style>
</head>
<body>
<main class="page">
${body}
</main>
</body>
</html>
`;
}
