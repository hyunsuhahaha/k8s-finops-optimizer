// Minimal i18n: Korean is the default. The app re-mounts on language change,
// so L() can read a module-level value without a context provider.
export type Lang = 'ko' | 'en'

let cur: Lang = (localStorage.getItem('lang') as Lang) || 'ko'
document.documentElement.lang = cur

export const getLang = () => cur
export function setLang(l: Lang) {
  cur = l
  localStorage.setItem('lang', l)
  document.documentElement.lang = l
}

/** Pick the string for the current language: L('요청', 'Request'). */
export const L = (ko: string, en: string) => (cur === 'ko' ? ko : en)
