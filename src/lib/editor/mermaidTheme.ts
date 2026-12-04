/**
 * Mermaid's colours, taken from the design tokens.
 *
 * Mermaid writes colours into the SVG it draws, so it cannot follow CSS
 * variables by itself. They are read from the page here and handed to its
 * `base` theme — which is how a user's own theme repaints diagrams too.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Hex and `rgb`/`rgba` notation; null for anything else. */
export function parseColor(value: string): Rgba | null {
  const text = value.trim().toLowerCase();

  const hex = /^#([0-9a-f]{3,8})$/.exec(text)?.[1];
  if (hex && [3, 4, 6, 8].includes(hex.length)) {
    const wide = hex.length <= 4 ? Array.from(hex, (c) => c + c).join('') : hex;
    const at = (i: number): number => parseInt(wide.slice(i, i + 2), 16);
    return { r: at(0), g: at(2), b: at(4), a: wide.length === 8 ? at(6) / 255 : 1 };
  }

  const parts = /^rgba?\(([^)]*)\)$/.exec(text)?.[1];
  if (!parts) return null;
  const numbers = parts
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map((part) => (part.endsWith('%') ? parseFloat(part) / 100 : Number(part)));
  if (numbers.length < 3 || numbers.some((n) => !Number.isFinite(n))) return null;
  const [r, g, b, a = 1] = numbers as [number, number, number, number?];
  return { r, g, b, a };
}

/**
 * Anything else CSS can say — `oklch()`, `color-mix()`, a named colour — is
 * whatever the browser paints for it.
 */
function paintColor(value: string): Rgba | null {
  if (!value) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext?.('2d', { willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
  return a === 0 ? null : { r, g, b, a: a / 255 };
}

/**
 * An opaque hex colour: the token laid over what it will be seen on. Mermaid
 * derives further colours from these, and does it badly with translucent ones.
 */
export function flatten(color: Rgba, under: Rgba): string {
  const channel = (top: number, bottom: number): string =>
    Math.round(top * color.a + bottom * (1 - color.a))
      .toString(16)
      .padStart(2, '0');
  return `#${channel(color.r, under.r)}${channel(color.g, under.g)}${channel(color.b, under.b)}`;
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

/** Mermaid variable → the token it takes its colour from. */
const VARIABLES: Record<string, string> = {
  background: '--bg-code',
  mainBkg: '--accent-soft',
  primaryColor: '--accent-soft',
  primaryTextColor: '--fg',
  primaryBorderColor: '--accent',
  nodeBorder: '--accent',
  nodeTextColor: '--fg',
  secondaryColor: '--bg-panel',
  secondaryTextColor: '--fg',
  secondaryBorderColor: '--border',
  tertiaryColor: '--bg',
  tertiaryTextColor: '--fg',
  tertiaryBorderColor: '--border',
  textColor: '--fg',
  titleColor: '--fg',
  lineColor: '--fg-muted',
  clusterBkg: '--bg-panel',
  clusterBorder: '--border',
  edgeLabelBackground: '--bg-code',
  actorBkg: '--accent-soft',
  actorBorder: '--accent',
  actorTextColor: '--fg',
  actorLineColor: '--fg-faint',
  signalColor: '--fg-muted',
  signalTextColor: '--fg',
  labelBoxBkgColor: '--bg-panel',
  labelBoxBorderColor: '--border',
  labelTextColor: '--fg',
  loopTextColor: '--fg',
  noteBkgColor: '--bg-panel',
  noteBorderColor: '--warning',
  noteTextColor: '--fg',
  activationBkgColor: '--bg-panel',
  activationBorderColor: '--accent',
  errorBkgColor: '--bg-panel',
  errorTextColor: '--danger'
};

/** Hues that tell branches, sections and slices apart. */
const HUES = ['--accent', '--success', '--warning', '--danger'];
/** How strongly each round of the hues is laid on: soft enough for text. */
const STRENGTHS = [0.18, 0.28, 0.38];

/**
 * Mindmaps, timelines and pies colour by section. Left to itself Mermaid
 * derives those from the primary colour, which on a dark page comes out black.
 */
function sectionVariables(
  read: (token: string) => Rgba | null,
  surface: Rgba,
  text: string
): Record<string, string> {
  const out: Record<string, string> = {
    pieOpacity: '1',
    pieStrokeColor: flatten(surface, WHITE),
    pieTitleTextColor: text,
    pieSectionTextColor: text,
    pieLegendTextColor: text
  };
  const hues = HUES.map(read);
  for (let i = 0; i < HUES.length * STRENGTHS.length; i++) {
    const hue = hues[i % HUES.length];
    if (!hue) continue;
    const alpha = STRENGTHS[Math.floor(i / HUES.length)]!;
    const fill = flatten({ ...hue, a: alpha }, surface);
    const line = flatten(hue, surface);
    out[`cScale${i}`] = fill;
    out[`cScalePeer${i}`] = line;
    out[`cScaleInv${i}`] = line;
    out[`cScaleLabel${i}`] = text;
    out[`pie${i + 1}`] = fill;
  }
  const border = read('--accent');
  if (border) out.pieOuterStrokeColor = flatten(border, surface);
  return out;
}

export function themeVariables(): Record<string, string | boolean> {
  const style = getComputedStyle(document.documentElement);
  const read = (token: string): Rgba | null => {
    const value = style.getPropertyValue(token).trim();
    return parseColor(value) ?? paintColor(value);
  };

  const surface = read('--bg-code') ?? WHITE;
  const out: Record<string, string | boolean> = {
    // Perceived lightness of the surface, so that a user's dark theme counts
    // as dark whatever the built-in switch says.
    darkMode: 0.299 * surface.r + 0.587 * surface.g + 0.114 * surface.b < 128
  };
  for (const [name, token] of Object.entries(VARIABLES)) {
    const color = read(token);
    if (color) out[name] = flatten(color, surface);
  }
  // With no text colour to read there is no theme to follow.
  if (typeof out.textColor === 'string') {
    Object.assign(out, sectionVariables(read, surface, out.textColor));
  }
  return out;
}

/**
 * How diagrams are drawn, whatever their colours. Mermaid 12 changed these
 * defaults: shadows that glow on dark, another layout engine, and wider nodes
 * that shrink a diagram to fit the page.
 */
export const mermaidShape = {
  look: 'classic',
  layout: 'dagre',
  flowchart: { minNodeWidth: 0, wrappingWidth: 200 },
  // Otherwise as wide as the window, then shrunk into the column unreadably.
  // Full dates run into each other at that width; a chart can ask for its own.
  gantt: { useWidth: 640, axisFormat: '%d %b' }
} as const;

/** What both the editor and the export set the shared renderer up with. */
export function mermaidConfig(variables = themeVariables()) {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    ...mermaidShape,
    themeVariables: variables,
    fontFamily: 'var(--font-text)'
  } as const;
}
