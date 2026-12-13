import {
  FALLBACK_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  matchLanguage,
  type LanguageCode,
} from './languages';
import { PSEUDO_LANGUAGE, pseudoResources } from './pseudo';
import { resources } from './resources';
import { Translator } from './translator';

/*
 * Language resolution: the reviewer's explicit choice (localStorage) → the browser languages → the app default
 * served by /api/config (UI_DEFAULT_LANGUAGE, applied by AppConfigProvider) → English.
 * Detection never writes localStorage; only the language switcher does, so a later change of the app default
 * still reaches users who never picked a language.
 */

/**
 * en-XA (accented English, 40 percent longer) is for layout passes: dev builds only, chosen by setting
 * localStorage "brickfill.language" to "en-XA". A production bundle drops it (import.meta.env.DEV is false there).
 */
const PSEUDO_ENABLED = import.meta.env.DEV;

/** The language the user picked in the header, if it is still shipped. */
function storedLanguage(): string | null {
  if (typeof window === 'undefined') return null;
  const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
  if (PSEUDO_ENABLED && stored === PSEUDO_LANGUAGE) return PSEUDO_LANGUAGE;
  return matchLanguage(stored);
}

/** The first browser language BrickFill ships ("pt-PT" → "pt-BR"). */
function browserLanguage(): LanguageCode | null {
  if (typeof window === 'undefined') return null;
  for (const tag of window.navigator.languages ?? [window.navigator.language]) {
    const language = matchLanguage(tag);
    if (language) return language;
  }
  return null;
}

const i18n = new Translator({
  lng: storedLanguage() ?? browserLanguage() ?? FALLBACK_LANGUAGE,
  resources: PSEUDO_ENABLED ? { ...resources, [PSEUDO_LANGUAGE]: pseudoResources(resources.en) } : resources,
  defaultNS: 'common',
  fallbackLng: FALLBACK_LANGUAGE,
  supportedLngs: [
    ...SUPPORTED_LANGUAGES.map((language) => language.code),
    ...(PSEUDO_ENABLED ? [PSEUDO_LANGUAGE] : []),
  ],
});

function syncDocumentLanguage(language: string) {
  if (typeof document !== 'undefined') document.documentElement.lang = language;
}
syncDocumentLanguage(i18n.resolvedLanguage ?? FALLBACK_LANGUAGE);
i18n.on('languageChanged', () => syncDocumentLanguage(i18n.resolvedLanguage ?? FALLBACK_LANGUAGE));

/** True when the current language came from the user's choice or the browser rather than the fallback. */
export function hasDetectedLanguage(): boolean {
  return (storedLanguage() ?? browserLanguage()) !== null;
}

export function chooseLanguage(code: string) {
  const language = matchLanguage(code) ?? FALLBACK_LANGUAGE;
  window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  void i18n.changeLanguage(language);
}

export default i18n;
