let dictionary = {};
let locale = 'zh-CN';
const listeners = new Set();

export async function initI18n() {
  locale = chooseLocale();
  await loadLocale(locale);
}

export function t(key, params = {}) {
  const template = dictionary[key] ?? key.split('.').reduce((node, part) => node?.[part], dictionary) ?? key;
  if (typeof template !== 'string') return key;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? ''));
}

export async function setLocale(next) {
  const normalized = next === 'en' ? 'en' : 'zh-CN';
  await loadLocale(normalized);
  locale = normalized;
  localStorage.setItem('dashboard_locale', locale);
  for (const listener of listeners) listener(locale);
}

export function getLocale() {
  return locale;
}

export function onLocaleChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function loadLocale(next) {
  const res = await fetch(`/dashboard/i18n/${encodeURIComponent(next)}.json`);
  if (!res.ok) throw new Error(`i18n load failed: ${next}`);
  dictionary = await res.json();
}

function chooseLocale() {
  const saved = localStorage.getItem('dashboard_locale');
  if (saved === 'en' || saved === 'zh-CN') return saved;
  return /^en\b/i.test(navigator.language || '') ? 'en' : 'zh-CN';
}
