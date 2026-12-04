import { EditorSelection } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { isReaderMode, setEditing } from './editing';
import { isRemoteUrl } from '../pathUtil';
import { referencedFile, resolveImageSrc } from '../references';
import { allowImage } from '../../ipc/commands';
import { t } from '../../stores/i18n';

export { TableWidget } from './tableWidget';

/**
 * Widgets are view-only. None of them mutate the document, with one
 * deliberate exception: the task checkbox, where clicking *is* the user
 * editing the text (EDITOR-CORE §6).
 */

/** In Reading Mode the painted widget stays painted — select and copy. */
function readingClick(event: Event): boolean {
  const el = event.target as Element | null;
  return Boolean(el?.closest?.('.md-reader'));
}

/** Bullet glyph replacing `-`/`*`/`+` in unordered lists. */
export class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'md-bullet';
    span.textContent = '•';
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

/** Horizontal rule replacing `---`. */
export class HrWidget extends WidgetType {
  constructor(readonly from = -1) {
    super();
  }

  eq(other: HrWidget): boolean {
    return other.from === this.from;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = 'md-hr';

    // A rule fills its line, so a click anywhere on that line lands on the
    // widget. Without a handler there is no way to put the caret on it at
    // all, and no way to delete it with the mouse.
    if (this.from >= 0) {
      span.addEventListener('mousedown', (event) => {
        if (readingClick(event) || isReaderMode(view.state)) return;
        event.preventDefault();
        view.dispatch({
          selection: EditorSelection.cursor(Math.min(this.from, view.state.doc.length)),
          effects: setEditing.of(true),
          scrollIntoView: false
        });
        view.focus();
      });
    }

    return span;
  }

  ignoreEvent(event: Event): boolean {
    return readingClick(event);
  }
}

/** Interactive task checkbox for `- [ ]` / `- [x]`. */
export class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }

  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  /** Keep the element, so ticking it animates instead of replacing it. */
  updateDOM(dom: HTMLElement): boolean {
    if (!(dom instanceof HTMLInputElement)) return false;
    dom.checked = this.checked;
    dom.setAttribute('aria-label', t(this.checked ? 'task.done' : 'task.open'));
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'md-task';
    input.checked = this.checked;
    input.setAttribute('aria-label', t(this.checked ? 'task.done' : 'task.open'));
    // The browser ticks on click whatever mousedown did; only the document
    // decides what the box shows.
    input.addEventListener('click', (event) => event.preventDefault());

    input.addEventListener('mousedown', (event) => {
      event.preventDefault();
      // `readOnly` only stops the editor's own input handling; a widget
      // dispatching a transaction would sail straight past it, and ticking a
      // box in a read-only document writes to the file.
      if (view.state.readOnly) return;

      // Resolve the position at click time: the document may have shifted
      // since this widget was created.
      const pos = view.posAtDOM(input);
      const marker = view.state.doc.sliceString(pos, pos + 3);
      if (!/^\[[ xX]\]$/.test(marker)) return;

      view.dispatch({
        // Read from the text: the element outlives the widget that made it.
        changes: { from: pos, to: pos + 3, insert: /x/i.test(marker) ? '[ ]' : '[x]' },
        userEvent: 'input'
      });
    });

    return input;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

/** Rendered height per image, keyed by folder + URL. */
const imageHeights = new Map<string, number>();

function imageHeightKey(url: string, baseDir: string): string {
  return `${baseDir}\0${url}`;
}

/**
 * Tell CodeMirror the widget's size changed.
 *
 * Without this, `posAtCoords` keeps using the pre-load height and a click on
 * line N lands on line N+1 (or worse) once pictures above have grown in.
 */
function remasureWidget(view: EditorView, host: HTMLElement, cacheKey: string): void {
  requestAnimationFrame(() => {
    const height = host.getBoundingClientRect().height;
    if (height > 0) imageHeights.set(cacheKey, Math.round(height));
    view.requestMeasure();
  });
}

/** Rendered image; `baseDir` resolves document-relative sources. */
export class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly baseDir: string,
    readonly from = -1
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return other.url === this.url && other.alt === this.alt && other.baseDir === this.baseDir;
  }

  /**
   * Prefer the last measured height; fall back to a line-of-pictures guess.
   *
   * Until a picture loads the editor has no idea how tall it is, and every
   * position below it is computed against that wrong height — which is what
   * makes a document jump about while images arrive. Caching the real height
   * keeps the second open honest; `requestMeasure` on load keeps the first.
   */
  get estimatedHeight(): number {
    return imageHeights.get(imageHeightKey(this.url, this.baseDir)) ?? 220;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'md-img-wrap';
    const cacheKey = imageHeightKey(this.url, this.baseDir);
    const remasure = (): void => remasureWidget(view, wrap, cacheKey);

    // An image on its own line is otherwise a dead end: the only way to reach
    // its source is to click past the picture's right edge.
    if (this.from >= 0) {
      wrap.addEventListener('mousedown', (event) => {
        if (readingClick(event) || isReaderMode(view.state)) return;
        event.preventDefault();
        const pos = Math.min(this.from, view.state.doc.length);
        view.dispatch({
          selection: EditorSelection.cursor(pos),
          effects: setEditing.of(true),
          scrollIntoView: false
        });
        view.focus();
      });
    }

    const img = document.createElement('img');
    img.className = 'md-img';
    img.alt = this.alt;
    img.loading = 'lazy';
    img.src = resolveImageSrc(this.url, this.baseDir);

    // A picture that will not load may simply be somewhere the webview has not
    // been allowed to read: pictures are kept in a folder of their own as often
    // as beside the document, and `../images/logo.png` is an ordinary thing to
    // write. Ask for that one folder and try again, once. If it fails a second
    // time the file really is not there, and the box says so.
    const local = !isRemoteUrl(this.url);
    let retried = false;
    const showBroken = (): void => {
      wrap.replaceChildren(brokenImage(this.alt || this.url));
      remasure();
    };
    img.addEventListener('load', remasure);
    img.addEventListener('error', () => {
      if (local && !retried && this.baseDir) {
        retried = true;
        const file = referencedFile(this.url, this.baseDir);
        void allowImage(file)
          .then(() => {
            img.src = resolveImageSrc(this.url, this.baseDir);
          })
          .catch(showBroken);
        return;
      }
      showBroken();
    });

    // Cached pictures fire `load` before the listener is attached.
    if (img.complete && img.naturalHeight > 0) remasure();

    wrap.appendChild(img);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return readingClick(event);
  }
}

/** A picture frame struck through; takes the colour of its label. */
const BROKEN_IMAGE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m2.5 11.5 3.5-3.5 3 3M13.5 2 3 14.5"/></svg>';

function brokenImage(label: string): HTMLElement {
  const box = document.createElement('span');
  box.className = 'md-img-broken';
  box.innerHTML = BROKEN_IMAGE_ICON;
  box.append(label);
  return box;
}

/**
 * The space a hand-wrapped line break becomes while the paragraph is being
 * read.
 *
 * A widget rather than simply hiding the newline: hidden, the last word of one
 * line and the first of the next run together into one. It renders a single
 * space and nothing else — the file still holds the newline, and the caret
 * entering the paragraph puts the lines back.
 */
export class SoftBreakWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'md-softbreak';
    span.textContent = ' ';
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const COPY_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.5"/><path d="M10.6 2.4H3.9a1.5 1.5 0 0 0-1.5 1.5v6.7"/></svg>';
const COPIED_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.6 11.8 12.8 4.6"/></svg>';

/**
 * Language chip on the opening line of a fenced code block.
 *
 * The chip stands in for the ``` marker and the language name, which means it
 * is also the only way back to them: clicking it puts the caret in the
 * language slot, so the fence reveals itself and the language can be changed.
 * Without that the language is simply uneditable — visible, but out of reach.
 * The copy button writes the block body, so a reader can take the code
 * without first selecting it.
 */
export class FenceChipWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly languageFrom = -1,
    readonly code = ''
  ) {
    super();
  }

  eq(other: FenceChipWidget): boolean {
    return (
      other.language === this.language &&
      other.languageFrom === this.languageFrom &&
      other.code === this.code
    );
  }

  get estimatedHeight(): number {
    return 28;
  }

  toDOM(view: EditorView): HTMLElement {
    const chip = document.createElement('span');
    chip.className = 'md-fence-chip';

    const lang = document.createElement('span');
    lang.className = 'md-fence-lang';
    lang.textContent = this.language || 'text';
    lang.title = t('fence.langTitle');

    if (this.languageFrom >= 0) {
      lang.addEventListener('click', (event) => {
        if (readingClick(event) || isReaderMode(view.state)) return;
        event.preventDefault();
        event.stopPropagation();
        const from = Math.min(this.languageFrom, view.state.doc.length);
        const to = Math.min(from + this.language.length, view.state.doc.length);
        // Select the language so typing replaces it outright.
        view.dispatch({
          selection: to > from ? EditorSelection.range(from, to) : EditorSelection.cursor(from),
          effects: setEditing.of(true),
          scrollIntoView: false
        });
        view.focus();
      });
    }

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'md-fence-copy';
    copy.title = t('fence.copyTitle');
    copy.setAttribute('aria-label', t('fence.copyTitle'));
    copy.innerHTML = `${COPY_ICON}<span>${t('fence.copy')}</span>`;

    const stop = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    copy.addEventListener('mousedown', stop);
    copy.addEventListener('click', (event) => {
      stop(event);
      void navigator.clipboard.writeText(this.code).then(
        () => {
          // A keyboard press gets the answer at once, without movement.
          copy.classList.toggle('is-still', (event as MouseEvent).detail === 0);
          copy.classList.add('is-copied');
          copy.innerHTML = `${COPIED_ICON}<span>${t('fence.copied')}</span>`;
          window.setTimeout(() => {
            copy.classList.remove('is-copied');
            copy.innerHTML = `${COPY_ICON}<span>${t('fence.copy')}</span>`;
          }, 1400);
        },
        (error) => {
          console.warn('clipboard copy failed', error);
        }
      );
    });

    chip.append(lang, copy);
    return chip;
  }

  ignoreEvent(event: Event): boolean {
    return event.target instanceof Element && event.target.closest('.md-fence-copy') !== null;
  }
}
