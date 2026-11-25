// The dashboard ships two dictionaries: English (bundled, always available) and
// Simplified Chinese (lazy chunk). Everything else was trimmed to keep the
// locale surface small; adding a language back is one JSON file plus an entry
// here — I18nProvider discovers dictionaries from ./locales at build time.
export const SUPPORTED_LOCALES = [
  'en',
  'zh-CN',
] as const

export type Locale = (typeof SUPPORTED_LOCALES)[number]
export const DEFAULT_LOCALE: Locale = 'en'
// No RTL dictionary ships today; the provider still sets `dir` from this set,
// so re-adding Arabic/Hebrew/Farsi/Urdu only needs the locale listed here.
export const RTL_LOCALES = new Set<Locale>([])
