import { describe, expect, it } from 'vitest';
import { BUNDLED } from '../src/lib/plugins/bundled';
import { alignTables as align } from '../src/lib/plugins/bundled/alignTables';
import { fixMarkdown as fix } from '../src/lib/plugins/bundled/fixMarkdown';
import { tableOfContents as toc } from '../src/lib/plugins/bundled/tableOfContents';
import type { FormatContext } from '../src/lib/format/types';

type Format = (text: string, context: FormatContext) => { text: string } | null;
const ctx = { fileName: 'notes.md', ext: 'md', selection: null, indent: 2 };
const run = (format: Format, text: string, extra: Partial<FormatContext> = {}): string | null =>
  format(text, { ...ctx, ...extra })?.text ?? null;
/** What the document is after the plugin, changed or not. */
const after = (format: Format, text: string): string => run(format, text) ?? text;

describe('the plugins that ship', () => {
  it('are the three, each with a source to run', () => {
    expect(BUNDLED.map((p) => p.manifest.id).sort()).toEqual([
      'align-tables',
      'fix-markdown',
      'table-of-contents'
    ]);
    for (const plugin of BUNDLED) {
      expect(plugin.run).toBeTypeOf('function');
      expect(plugin.bundled).toBe(true);
    }
  });
});

describe('Fix Markdown', () => {
  it('gives a heading its space and room', () => {
    expect(after(fix, '#Title\ntext\n##Part\nmore\n')).toBe('# Title\n\ntext\n\n## Part\n\nmore\n');
  });

  it.each([
    '#hashtag and words\n',
    '#TODO\n',
    '#include <stdio.h>\n',
    '#Tag #Other\n',
    '#1 priority\n'
  ])('leaves %j alone', (text) => {
    expect(after(fix, text)).toBe(text);
  });

  it('closes a code block left open, and leaves its inside as written', () => {
    expect(after(fix, 'text\n\n```sh\n#Not a heading   \n* x\n')).toBe(
      'text\n\n```sh\n#Not a heading   \n* x\n```\n'
    );
  });

  it('does not take inline code for the start of a block', () => {
    expect(after(fix, '``` a `b` ```\n#Title\n')).toBe('``` a `b` ```\n\n# Title\n');
  });

  it('makes the rule of a table match its header', () => {
    expect(after(fix, '| a | b | c |\n| :-- | - |\n| 1 | 2 | 3 |\n')).toBe(
      '| a | b | c |\n| :-- | - | --- |\n| 1 | 2 | 3 |\n'
    );
  });

  it('unifies bullets without breaking a thematic break', () => {
    expect(after(fix, '* one\n+ two\n\n* * *\n')).toBe('- one\n- two\n\n* * *\n');
  });

  it('numbers a list from where it starts, across blank lines', () => {
    expect(after(fix, '3. a\n\n3. b\n\n9. c\n')).toBe('3. a\n\n4. b\n\n5. c\n');
  });

  it('starts again after text that ends the list', () => {
    const text = '1. a\n1. b\n\nprose\n\n1. c\n';
    expect(after(fix, text)).toBe('1. a\n2. b\n\nprose\n\n1. c\n');
  });

  it('does not make a list out of a wrapped year', () => {
    const text = 'It was the year\n1986. A good one.\n';
    expect(after(fix, text)).toBe(text);
  });

  it('sets a list apart from the paragraph above it', () => {
    expect(after(fix, 'Things:\n- a\n- b\n')).toBe('Things:\n\n- a\n- b\n');
  });

  it.each([
    '---\ntitle: x   \n* y\n---\n\ntext\n',
    '<!--\n#Hidden\n\n\n\n-->\n',
    '<pre>\n#Raw  \n* x\n</pre>\n',
    '$$\n#x\n* y\n$$\n',
    '> #Quoted   \n> * item\n',
    'text\n\n    #code   \n    * code\n',
    'line  \nbreak\n'
  ])('keeps %j to the byte', (text) => {
    expect(after(fix, text)).toBe(text);
  });

  it('says nothing about a document that needs nothing', () => {
    expect(run(fix, '# Title\n\n- a\n- b\n')).toBeNull();
    expect(run(fix, '')).toBeNull();
  });

  it('settles after one run', () => {
    const once = after(fix, '#A\n* x\n1) y\n```\ncode\n```\ntail   \n\n\n\n##B\n');
    expect(after(fix, once)).toBe(once);
  });
});

describe('Align Tables', () => {
  it('lines the pipes up and keeps the alignment', () => {
    expect(after(align, '|a|bb|c|\n|:-|:-:|-:|\n|long one|x|1|\n')).toBe(
      '| a        | bb  |   c |\n| :------- | :-: | --: |\n| long one |  x  |   1 |\n'
    );
  });

  it('counts wide characters as two columns', () => {
    expect(after(align, '| k |\n| - |\n| 中文字 |\n')).toBe('| k      |\n| ------ |\n| 中文字 |\n');
  });

  it('keeps escaped pipes, quotes and extra cells', () => {
    expect(after(align, '> |a|\n> |-|\n> |x \\| y|z|\n')).toBe(
      '> | a      |\n> | ------ |\n> | x \\| y | z |\n'
    );
  });

  it.each([
    '```\n|a|b|\n|-|-|\n```\n',
    '| a |\n| - |\n| `x|y` |\n',
    '| not | a table |\n',
    '|a|b|\n|-|\n'
  ])('leaves %j alone', (text) => {
    expect(after(align, text)).toBe(text);
  });
});

describe('Table of Contents', () => {
  it('goes after the front matter when there is no title', () => {
    const out = run(toc, '---\na: 1\n---\n\n## One\n', { requested: true });

    expect(out).toBe(
      '---\na: 1\n---\n\n<!-- toc -->\n\n- [One](#one)\n\n<!-- /toc -->\n\n## One\n'
    );
  });

  const doc = '# Doc\n\nintro\n\n## One\n\n### Deeper `code`\n\n## [Two](x.md)\n\n## One\n';
  const list = '- [One](#one)\n  - [Deeper `code`](#deeper-code)\n- [Two](#two)\n- [One](#one-1)';

  it('is added when asked for by name, under the title', () => {
    expect(run(toc, doc, { requested: true })).toBe(
      `# Doc\n\n<!-- toc -->\n\n${list}\n\n<!-- /toc -->\n\nintro\n\n## One\n\n` +
        '### Deeper `code`\n\n## [Two](x.md)\n\n## One\n'
    );
  });

  it('is not added by Format Document', () => {
    expect(run(toc, doc)).toBeNull();
  });

  it('is brought up to date between its markers, and then left', () => {
    const stale = doc.replace('intro', '<!-- toc -->\n- [Old](#old)\n<!-- /toc -->');
    const fresh = run(toc, stale)!;

    expect(fresh).toContain(`<!-- toc -->\n\n${list}\n\n<!-- /toc -->\n\n## One`);
    expect(run(toc, fresh)).toBeNull();
  });

  it('does not read headings out of code', () => {
    const text = '<!-- toc -->\n<!-- /toc -->\n\n```\n## No\n```\n\n## Yes\n';

    expect(run(toc, text)).toContain('- [Yes](#yes)');
    expect(run(toc, text)).not.toContain('#no');
  });
});

describe('what an independent review broke the first version with', () => {
  const fence = '```';

  it.each([
    `## a\n\n${fence}\n${fence} x\n<!-- toc -->\nimportant\n<!-- /toc -->\n${fence}\n`,
    '<pre>\n<!-- toc -->\nkeep me\n<!-- /toc -->\n</pre>\n\n## a\n'
  ])('keeps the contents of %j out of the list', (text) => {
    expect(run(toc, text)).toBeNull();
  });

  it.each([
    `- ${fence}\n  * x\n  ${fence}\n`,
    `${fence}\n    ${fence}\n* a   \n${fence}\n`,
    '    a\n\n\n\n    b\n',
    '- a\n\n      * not item\n',
    '<div>\n* a\n#b\n</div>\n',
    '<table>\n* a\n</table>\n',
    '<?php\n* a\n?>\n',
    'foo\\ \nbar\n',
    '* - -\n',
    'a | b\n--|--\n| x | y |\n| - |\n'
  ])('Fix leaves %j meaning what it meant', (text) => {
    expect(after(fix, text)).toBe(text);
  });

  it.each(['9. a\n9. b\n\n   para\n', '8. a\n8. b\n8. c\n   - nested\n'])(
    'does not widen a number that has text under it: %j',
    (text) => {
      expect(after(fix, text)).toBe(text);
    }
  );

  it('does nothing rather than stop code being code', () => {
    expect(run(fix, '#Title\n</pre>\n* * *\n      * deep\n')).toBeNull();
  });

  it('does not carry numbering into another list', () => {
    const text = '1. a\n\n<!-- -->\n\n1. c\n';
    expect(after(fix, text)).toBe(text);
  });

  it.each([
    `- ${fence}\n  |a|bb|\n  |-|-|\n  ${fence}\n`,
    '<div>\n|a|bb|\n|-|-|\n</div>\n',
    '<pre>\n|a|bb|\n|-|-|\n</pre>\n',
    '$$\n|a|bb|\n|-|-|\n$$\n',
    `${fence}\n${fence} x\n|a|bb|\n|-|-|\n${fence}\n`
  ])('Align leaves %j alone', (text) => {
    expect(run(align, text)).toBeNull();
  });

  it('keeps code and angle brackets in a link label', () => {
    const text = '<!-- toc -->\n<!-- /toc -->\n\n## The `<div>` tag\n\n## `__init__`\n';
    const out = run(toc, text)!;

    expect(out).toContain('- [The `<div>` tag](#the-div-tag)');
    expect(out).toContain('- [`__init__`](#__init__)');
  });

  it('lists an underlined heading under the title the first time', () => {
    const once = run(toc, '# T\nIntro\n---\n## a\n', { requested: true })!;

    expect(once).toContain('- [Intro](#intro)');
    expect(run(toc, once, { requested: true })).toBeNull();
  });

  it('answers quickly about very large and very odd input', () => {
    const started = Date.now();
    run(fix, `| a |\n|${'-'.repeat(80_000)}x\n`);
    run(toc, `# T\n\n## ${'['.repeat(20_000)}\n`, { requested: true });
    expect(() => run(align, `|a|\n|-|\n${'|x|\n'.repeat(150_000)}`)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);
});
