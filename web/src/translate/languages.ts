// Languages offered for reading the journal, each named in its own language
// (how a reader recognises it) with the English name to search by.
export interface Language {
  code: string
  native: string
  english: string
}

export const LANGUAGES: Language[] = [
  { code: 'en', native: 'English', english: 'English' },
  { code: 'pt', native: 'Português', english: 'Portuguese' },
  { code: 'fr', native: 'Français', english: 'French' },
  { code: 'es', native: 'Español', english: 'Spanish' },
  { code: 'de', native: 'Deutsch', english: 'German' },
  { code: 'it', native: 'Italiano', english: 'Italian' },
  { code: 'nl', native: 'Nederlands', english: 'Dutch' },
  { code: 'ar', native: 'العربية', english: 'Arabic' },
  { code: 'wo', native: 'Wolof', english: 'Wolof' },
  { code: 'ha', native: 'Hausa', english: 'Hausa' },
  { code: 'yo', native: 'Yorùbá', english: 'Yoruba' },
  { code: 'ee', native: 'Eʋegbe', english: 'Ewe' },
  { code: 'ak', native: 'Akan (Twi)', english: 'Akan / Twi' },
  { code: 'sw', native: 'Kiswahili', english: 'Swahili' },
  { code: 'zh', native: '中文', english: 'Chinese' },
  { code: 'ja', native: '日本語', english: 'Japanese' },
  { code: 'ko', native: '한국어', english: 'Korean' },
  { code: 'hi', native: 'हिन्दी', english: 'Hindi' },
  { code: 'ru', native: 'Русский', english: 'Russian' },
  { code: 'uk', native: 'Українська', english: 'Ukrainian' },
  { code: 'pl', native: 'Polski', english: 'Polish' },
  { code: 'tr', native: 'Türkçe', english: 'Turkish' },
  { code: 'el', native: 'Ελληνικά', english: 'Greek' },
  { code: 'sv', native: 'Svenska', english: 'Swedish' },
  { code: 'da', native: 'Dansk', english: 'Danish' },
  { code: 'no', native: 'Norsk', english: 'Norwegian' },
  { code: 'fi', native: 'Suomi', english: 'Finnish' },
  { code: 'ca', native: 'Català', english: 'Catalan' },
  { code: 'ro', native: 'Română', english: 'Romanian' },
  { code: 'he', native: 'עברית', english: 'Hebrew' },
  { code: 'id', native: 'Bahasa Indonesia', english: 'Indonesian' },
  { code: 'vi', native: 'Tiếng Việt', english: 'Vietnamese' },
  { code: 'th', native: 'ไทย', english: 'Thai' },
]

// languageName gives a language's own name ("Français"), or the code itself
// when it isn't in the list.
export function languageName(code: string): string {
  const base = code.toLowerCase().split('-')[0]
  return LANGUAGES.find((l) => l.code === base)?.native ?? code
}

// englishName gives a language's English name ("French") for "Translated from …".
export function englishName(code: string): string {
  const base = code.toLowerCase().split('-')[0]
  return LANGUAGES.find((l) => l.code === base)?.english ?? code
}

// deviceLanguage is the phone's language as a base code ("pt" for "pt-PT").
export function deviceLanguage(): string {
  const lang = (typeof navigator !== 'undefined' && navigator.language) || 'en'
  return lang.toLowerCase().split('-')[0]
}
