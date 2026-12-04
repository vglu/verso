/**
 * The plugins that come with Verso.
 *
 * Listed, switched on and run by name like any plugin, and off until the
 * reader says otherwise. Unlike the reader's own they are part of the
 * application and run in it, not in the sandbox: they need the Markdown parser
 * to know what they must not touch.
 */
import type { LoadedPlugin } from '../host';
import { alignTables } from './alignTables';
import { fixMarkdown } from './fixMarkdown';
import { tableOfContents } from './tableOfContents';

function shipped(
  id: string,
  name: string,
  description: string,
  run: NonNullable<LoadedPlugin['run']>
): LoadedPlugin {
  return {
    manifest: {
      id,
      name,
      description,
      version: '1.0.0',
      author: 'Verso',
      entry: '',
      extensions: ['md', 'markdown', 'mdown', 'mkd']
    },
    source: '',
    dir: '',
    bundled: true,
    run
  };
}

export const BUNDLED: LoadedPlugin[] = [
  shipped('fix-markdown', 'Fix Markdown', 'Repairs and tidies Markdown.', fixMarkdown),
  shipped('align-tables', 'Align Tables', 'Pads table columns.', alignTables),
  shipped('table-of-contents', 'Table of Contents', 'Links to the headings.', tableOfContents)
];
