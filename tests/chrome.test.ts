import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseViewFully } from './support/tree';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

/** The small pieces of the window chrome that are plain logic. */
const render = vi.fn();
const initialize = vi.fn();
vi.mock('mermaid', () => ({ default: { initialize, render } }));

const { fitToolbar, TOOLBAR_METRICS } = await import('../src/lib/ui/toolbarFit');
const { splitName, tabHints } = await import('../src/lib/ui/tabLabel');
const { setLang, tn } = await import('../src/lib/stores/i18n');
const { flatten, parseColor, themeVariables, mermaidConfig } =
  await import('../src/lib/editor/mermaidTheme');
const { MermaidWidget, resetMermaid, THEME_CHANGED_EVENT } =
  await import('../src/lib/editor/livePreview/richWidgets');
const { markdownSupport } = await import('../src/lib/editor/markdownLang');
const { markdownFolding, toggleSectionAt } = await import('../src/lib/editor/folding');

afterEach(() => {
  setLang('en');
  document.documentElement.removeAttribute('style');
  resetMermaid();
});

describe('what fits on the toolbar', () => {
  const groups = [3, 2, 3, 1];

  it('keeps everything while there is room, or before layout', () => {
    expect(fitToolbar(groups, 2000)).toBe(9);
    expect(fitToolbar(groups, 0)).toBe(9);
  });

  it('keeps whole buttons only, leaving room for the menu button', () => {
    const m = TOOLBAR_METRICS;
    // Exactly three buttons and the menu button.
    const three = m.padding + 3 * m.tool + 2 * m.gap + 2 * m.gap + m.spacer + m.tool;
    expect(fitToolbar(groups, three)).toBe(3);
    expect(fitToolbar(groups, three - 1)).toBe(2);
    // A fourth also brings its divider with it.
    expect(fitToolbar(groups, three + m.tool)).toBe(3);
    expect(fitToolbar(groups, three + m.tool + 2 * m.gap + m.divider)).toBe(4);
  });

  it('keeps nothing when not even one button fits', () => {
    expect(fitToolbar(groups, 40)).toBe(0);
  });
});

describe('tab names', () => {
  it('splits only long names, and keeps the end with the extension', () => {
    expect(splitName('notes.md')).toEqual({ head: 'notes.md', tail: '' });
    expect(splitName('quarterly-inventory-report_v2.md')).toEqual({
      head: 'quarterly-inventory-rep',
      tail: 'ort_v2.md'
    });
  });

  it('never cuts a character in half', () => {
    const name = `${'😀'.repeat(20)}.md`;
    const { head, tail } = splitName(name);
    expect(head + tail).toBe(name);
    expect(tail).toBe(`${'😀'.repeat(6)}.md`);
  });

  it('adds as many folders as it takes to tell twins apart', () => {
    const hints = tabHints([
      { id: '1', fileName: 'README.md', path: 'C:\\work\\api\\docs\\README.md' },
      { id: '2', fileName: 'readme.md', path: 'C:\\work\\web\\docs\\readme.md' },
      { id: '3', fileName: 'other.md', path: 'C:\\work\\other.md' },
      { id: '4', fileName: 'todo.md', path: '/a/x/todo.md' },
      { id: '5', fileName: 'todo.md', path: '/a/y/todo.md' }
    ]);
    expect(Object.fromEntries(hints)).toEqual({
      '1': 'api/docs',
      '2': 'web/docs',
      '4': 'x',
      '5': 'y'
    });
  });
});

describe('counted phrases', () => {
  it('uses the English forms and grouping', () => {
    expect(tn('status.words', 1)).toBe('1 word');
    expect(tn('status.words', 0)).toBe('0 words');
    expect(tn('status.chars', 12345)).toBe('12,345 chars');
  });

  it('uses the Ukrainian forms', () => {
    setLang('uk');
    expect(tn('status.words', 1)).toBe('1 слово');
    expect(tn('status.words', 21)).toBe('21 слово');
    expect(tn('status.words', 3)).toBe('3 слова');
    expect(tn('status.words', 11)).toBe('11 слів');
    expect(tn('status.chars', 5)).toBe('5 символів');
    expect(tn('status.chars', 12345)).toMatch(/^12\s345 символів$/);
  });
});

describe('diagram colours', () => {
  const white = { r: 255, g: 255, b: 255, a: 1 };

  it('reads the notations tokens are written in', () => {
    expect(parseColor('#fff')).toEqual(white);
    expect(parseColor(' #4a72d4 ')).toEqual({ r: 74, g: 114, b: 212, a: 1 });
    expect(parseColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseColor('rgb(0 0 0 / 50%)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseColor('oklch(0.5 0.1 200)')).toBeNull();
  });

  it('lays a translucent colour over the surface it sits on', () => {
    expect(flatten({ r: 0, g: 0, b: 0, a: 0.5 }, white)).toBe('#808080');
  });

  it('comes from the tokens in force, a user theme included', () => {
    const root = document.documentElement.style;
    root.setProperty('--bg-code', '#101010');
    root.setProperty('--accent', '#ff0000');
    const variables = themeVariables();
    expect(variables.primaryBorderColor).toBe('#ff0000');
    expect(variables.background).toBe('#101010');
    expect(variables.darkMode).toBe(true);
    expect(mermaidConfig().theme).toBe('base');
  });
});

describe('diagrams that colour by section', () => {
  const themes = {
    light: ['#f6f6f4', '#1f2328', '#4a72d4', '#2f9e63', '#b7791f', '#c0392b'],
    dark: ['#24282e', '#d6dae0', '#6f96e8', '#4bbd80', '#d9a441', '#e0685c']
  };
  const names = ['--bg-code', '--fg', '--accent', '--success', '--warning', '--danger'];

  const luminance = (hex: string): number => {
    const { r, g, b } = parseColor(hex)!;
    const [x, y, z] = [r, g, b].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
  };
  const contrast = (a: string, b: string): number => {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (high! + 0.05) / (low! + 0.05);
  };

  it.each(Object.entries(themes))('keeps every label readable when %s', (_, values) => {
    names.forEach((name, i) => document.documentElement.style.setProperty(name, values[i]!));
    const variables = themeVariables() as Record<string, string>;
    for (let i = 0; i < 12; i++) {
      for (const fill of [variables[`cScale${i}`]!, variables[`pie${i + 1}`]!]) {
        expect(contrast(fill, variables.textColor!)).toBeGreaterThanOrEqual(4.5);
        expect(fill).not.toBe(variables.background);
      }
      expect(variables[`cScaleLabel${i}`]).toBe(variables.textColor);
    }
    // Neighbouring slices and branches can be told apart.
    expect(new Set([0, 1, 2, 3].map((i) => variables[`cScale${i}`])).size).toBe(4);
  });

  it('draws a gantt chart for the width of the page, not of the window', () => {
    expect(mermaidConfig().gantt.useWidth).toBeLessThanOrEqual(700);
  });
});

describe('a theme switch over a diagram', () => {
  const svg = (label: string) => `<svg xmlns="http://www.w3.org/2000/svg" id="${label}"></svg>`;
  const view = { requestMeasure: () => {}, state: {} } as unknown as EditorView;

  it('keeps the old drawing until the new one is ready', async () => {
    document.documentElement.style.setProperty('--accent', '#111111');
    render.mockResolvedValueOnce({ svg: svg('light') });
    const before = new MermaidWidget('graph TD; A-->B', 0);
    const host = before.toDOM(view);
    await vi.waitFor(() => expect(host.querySelector('#light')).not.toBeNull());

    document.documentElement.style.setProperty('--accent', '#222222');
    window.dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT));
    const after = new MermaidWidget('graph TD; A-->B', 0);
    expect(after.eq(before)).toBe(false);

    let finish!: (value: { svg: string }) => void;
    render.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    expect(after.updateDOM(host, view)).toBe(true);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
    expect(host.querySelector('#light')).not.toBeNull();
    expect(host.querySelector('pre')).toBeNull();

    finish({ svg: svg('dark') });
    await vi.waitFor(() => expect(host.querySelector('#dark')).not.toBeNull());
    expect(host.querySelector('#light')).toBeNull();
  });

  it('does not reuse the element for another diagram', () => {
    render.mockResolvedValue({ svg: svg('x') });
    const host = new MermaidWidget('graph TD; A-->B', 0).toDOM(view);
    expect(new MermaidWidget('graph TD; C-->D', 0).updateDOM(host, view)).toBe(false);
  });
});

describe('folding controls', () => {
  function folded(): EditorView {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    return new EditorView({
      parent,
      state: EditorState.create({
        doc: '# One\n\nbody\n\n# Two\n\nmore\n',
        extensions: [markdownSupport(), markdownFolding()]
      })
    });
  }

  it('hides the text behind a translated button that opens it again', () => {
    setLang('uk');
    const view = folded();
    parseViewFully(view);
    expect(view.dom.querySelector<HTMLElement>('.md-fold')?.title).toBe('Згорнути розділ');

    toggleSectionAt(view, 0);
    const button = view.dom.querySelector<HTMLButtonElement>('button.md-fold-placeholder');
    expect(button?.getAttribute('aria-label')).toBe('Розгорнути прихований текст');
    expect(view.dom.querySelector<HTMLElement>('.md-fold-closed')?.title).toBe('Розгорнути розділ');

    button!.click();
    expect(view.dom.querySelector('.md-fold-placeholder')).toBeNull();
    view.destroy();
  });
});
