// UI-side internationalisation: one controller per page. It owns the
// active locale, loads that locale's dictionary on demand (a separate
// chunk per language, so the first-screen bundle only ever carries
// the source language), translates static template text in place,
// and notifies components so dynamic text can re-render.
//
// Templates and renderers author the source language (zh-CN) and the
// source string is the dictionary key. The binder tracks each node's
// source string: a node whose content is a known source string (or
// the previous translation of its tracked source) is translated
// from that source, so components may freely re-render source text
// and re-apply — switching back and forth stays lossless.
import {
  LOCALES,
  resolveLocale,
  SOURCE_LOCALE,
  type LocaleId,
} from '../../core/i18n/locale.js';
import {
  createTranslator,
  sourceTranslator,
  type Dictionary,
  type TranslateParams,
  type Translator,
} from '../../core/i18n/translate.js';
import type { LanguagePreference } from '../../ports/language-preference.js';

const loaders: Partial<Record<LocaleId, () => Promise<{ default: Dictionary }>>> = {
  'zh-TW': () => import('../../core/i18n/locales/zh-TW.js'),
  en: () => import('../../core/i18n/locales/en.js'),
  ja: () => import('../../core/i18n/locales/ja.js'),
  ko: () => import('../../core/i18n/locales/ko.js'),
  de: () => import('../../core/i18n/locales/de.js'),
  es: () => import('../../core/i18n/locales/es.js'),
  fr: () => import('../../core/i18n/locales/fr.js'),
  pt: () => import('../../core/i18n/locales/pt.js'),
  ru: () => import('../../core/i18n/locales/ru.js'),
};

const dictionaryCache = new Map<LocaleId, Dictionary>();

/**
 * The page-wide active translator for dynamically rendered strings.
 * The page's I18n controller installs its translator here on every
 * locale change; renderers call tr() and re-render on change.
 */
let activeTranslator: Translator = sourceTranslator;

export function tr(source: string, params?: TranslateParams): string {
  return activeTranslator(source, params);
}

export function setActiveTranslator(translator: Translator): void {
  activeTranslator = translator;
}

const TRANSLATED_ATTRS = ['placeholder', 'aria-label', 'data-tip', 'title'] as const;

export class I18n {
  private translator: Translator = sourceTranslator;
  private dictionary: Dictionary | null = null;
  private current: LocaleId = SOURCE_LOCALE;
  private readonly listeners = new Set<() => void>();
  /** Per node: the source string it belongs to and the translation
   *  we last wrote into it — together they let applyTo recognise a
   *  node across locale switches and app re-renders alike. */
  private readonly textSources = new WeakMap<Text, { source: string; applied: string }>();
  private readonly attrSources = new WeakMap<Element, Map<string, { source: string; applied: string }>>();
  private generation = 0;

  constructor(private readonly preference: LanguagePreference) {}

  get locale(): LocaleId {
    return this.current;
  }

  get locales() {
    return LOCALES;
  }

  /** The active translator, for dynamically rendered strings. */
  get t(): Translator {
    return this.translator;
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  /** Resolve the starting locale (stored choice, else the browser's)
   *  and load its dictionary. Resolves once the locale is applied. */
  async init(): Promise<void> {
    const stored = this.preference.read();
    const initial = resolveLocale(stored ?? navigator.language);
    await this.setLocale(initial, false);
  }

  async setLocale(locale: LocaleId, persist = true): Promise<void> {
    const generation = ++this.generation;
    if (persist) this.preference.write(locale);
    if (locale === SOURCE_LOCALE) {
      this.current = locale;
      this.dictionary = null;
      this.translator = sourceTranslator;
    } else {
      let dictionary = dictionaryCache.get(locale);
      if (!dictionary) {
        const loaded = await loaders[locale]?.().catch(() => null);
        if (generation !== this.generation) return;
        dictionary = loaded?.default ?? {};
        dictionaryCache.set(locale, dictionary);
      }
      this.current = locale;
      this.dictionary = dictionary;
      this.translator = createTranslator(dictionary);
    }
    document.documentElement.lang = locale;
    setActiveTranslator(this.translator);
    for (const listener of this.listeners) listener();
  }

  /** Pick the source string a node's current content belongs to:
   *  a known dictionary key is a source string; content equal to
   *  the translation we last applied belongs to the tracked source;
   *  anything else is new source text the app just rendered. */
  private sourceFor(
    current: string,
    tracked: { source: string; applied: string } | undefined,
  ): string {
    if (this.dictionary && current in this.dictionary) return current;
    if (tracked && tracked.applied === current) return tracked.source;
    return current;
  }

  /**
   * Translate the static text under `root`: text nodes and the
   * placeholder / aria-label / data-tip / title attributes. Call
   * after renders that rewrite DOM; repeat calls are safe. In the
   * source locale this restores the tracked originals.
   */
  applyTo(root: ParentNode): void {
    const walker = document.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    for (const node of nodes) {
      const data = node.data;
      const trimmed = data.trim();
      if (!trimmed) continue;
      const source = this.sourceFor(trimmed, this.textSources.get(node));
      const translated = this.translator(source);
      this.textSources.set(node, { source, applied: translated });
      if (translated === trimmed) continue;
      const lead = data.slice(0, data.length - data.trimStart().length);
      const tail = data.slice(data.trimEnd().length);
      node.data = lead + translated + tail;
    }
    for (const element of root.querySelectorAll('[placeholder], [aria-label], [data-tip], [title]')) {
      let tracked = this.attrSources.get(element);
      if (!tracked) {
        tracked = new Map();
        this.attrSources.set(element, tracked);
      }
      for (const attr of TRANSLATED_ATTRS) {
        const value = element.getAttribute(attr);
        if (value === null || !value.trim()) continue;
        const source = this.sourceFor(value, tracked.get(attr));
        const translated = this.translator(source);
        tracked.set(attr, { source, applied: translated });
        if (translated !== value) element.setAttribute(attr, translated);
      }
    }
  }
}
