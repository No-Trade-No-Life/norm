import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { translate, type CopyKey, type CopyParams, type Lang } from './copy';

const LANG_KEY = 'norm.lang';

type I18nValue = {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (key: CopyKey, params?: CopyParams) => string;
};

const I18nContext = createContext<I18nValue | null>(null);

function readLangFromQuery(): Lang | null {
  try {
    const param = new URLSearchParams(window.location.search).get('lang')?.toLowerCase();
    if (param === 'zh' || param === 'zh-cn') return 'zh';
    if (param === 'en' || param === 'en-us') return 'en';
  } catch {
    // 非浏览器或异常 URL 环境安全跳过
  }
  return null;
}

function detectBrowserLang(): Lang {
  try {
    const candidates = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const locale of candidates) {
      if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) return 'zh';
      if (typeof locale === 'string' && locale.trim() !== '') return 'en';
    }
  } catch {
    // 无 navigator 时退回英文，与全球主文档保持一致
  }
  return 'en';
}

function readLang(): Lang {
  const fromQuery = readLangFromQuery();
  if (fromQuery) return fromQuery;
  try {
    const stored = localStorage.getItem(LANG_KEY);
    if (stored === 'zh' || stored === 'en') return stored;
  } catch {
    // 无痕或受限存储环境直接退回浏览器语言
  }
  return detectBrowserLang();
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(readLang);

  useEffect(() => {
    try {
      localStorage.setItem(LANG_KEY, lang);
    } catch {
      // 忽略受限环境写入失败
    }
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }, [lang]);

  const setLang = useCallback((next: Lang) => setLangState(next), []);
  const value = useMemo<I18nValue>(
    () => ({ lang, setLang, t: (key: CopyKey, params?: CopyParams) => translate(lang, key, params) }),
    [lang, setLang],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useI18n 必须在 I18nProvider 内使用');
  return value;
}
