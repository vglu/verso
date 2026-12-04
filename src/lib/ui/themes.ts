/**
 * The themes on offer: the ones that come with Verso, and the stylesheets in
 * the reader's themes folder.
 *
 * The setting holds one string. A theme that ships is `builtin:<id>`, so that
 * it follows the application through upgrades; anything else is a path.
 */

const PREFIX = 'builtin:';

/** Read when one is chosen, not at start. */
const SHIPPED = import.meta.glob<string>('../../../docs/themes/*.css', {
  query: '?raw',
  import: 'default'
});

const idOf = (file: string): string => file.slice(file.lastIndexOf('/') + 1, -'.css'.length);

export const BUILT_IN_THEMES: readonly { value: string; name: string }[] = Object.keys(SHIPPED)
  .map(idOf)
  .sort()
  .map((id) => ({ value: PREFIX + id, name: id[0]!.toUpperCase() + id.slice(1) }));

export const isBuiltInTheme = (value: string): boolean => value.startsWith(PREFIX);

/** The stylesheet of a shipped theme; null for a name this version has not got. */
export async function builtInThemeCss(value: string): Promise<string | null> {
  const id = value.slice(PREFIX.length);
  const load = Object.entries(SHIPPED).find(([file]) => idOf(file) === id)?.[1];
  return load ? load() : null;
}
