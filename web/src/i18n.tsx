import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { translate, type CopyKey, type CopyParams, type Lang } from './copy';

const LANG_KEY = 'norm.lang';

type I18nValue = {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (key: CopyKey, params?: CopyParams) => string;
};

const I18nContext = createContext<I18nValue | null>(null);

function detectBrowserLang(): Lang {
  try {
    const candidates = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const locale of candidates) {
      if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) return 'zh';
      if (typeof locale === 'string' && locale.trim() !== '') return 'en';
    }
  } catch {
    // 无 navigator 时退回英文
  }
  return 'en';
}

/**
 * 全局唯一的语言状态源：`localStorage('norm.lang')`，未显式选择时回退浏览器语言。
 * 刻意不读取 URL `?lang=` 参数，避免任意外链或页面跳转覆盖用户的全局语言偏好。
 */
function readLang(): Lang {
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
    document.documentElement.dataset.lang = lang;
  }, [lang]);

  // 多标签页切换语言时实时同步，保持全局一致。
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === LANG_KEY && (event.newValue === 'zh' || event.newValue === 'en')) {
        setLangState(event.newValue);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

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
