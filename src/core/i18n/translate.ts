// Translation lookup. The dictionary key is the source-language
// (zh-CN) string itself, so templates and renderers keep authoring
// Chinese and pass it through t(); a missing entry falls back to the
// source string, which keeps untranslated corners honest instead of
// blank. `{name}` placeholders are filled from params. Pure logic.

export type Dictionary = Readonly<Record<string, string>>;

export type TranslateParams = Readonly<Record<string, string | number>>;

export type Translator = (source: string, params?: TranslateParams) => string;

export function createTranslator(dictionary: Dictionary | null): Translator {
  return (source, params) => {
    let text = dictionary?.[source] ?? source;
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }
    return text;
  };
}

/** The identity translator for the source locale. */
export const sourceTranslator: Translator = createTranslator(null);
