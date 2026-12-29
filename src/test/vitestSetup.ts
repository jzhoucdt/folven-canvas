import { beforeEach } from 'vitest';
import { languageStorageKey, useI18nStore } from '../i18n';

function resetLanguage() {
  if (typeof navigator !== 'undefined') {
    Object.defineProperty(navigator, 'language', { value: 'zh-CN', configurable: true, writable: true });
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = 'zh-CN';
    for (const key of Object.keys(localStorage)) {
      if (key === languageStorageKey || key.startsWith(`${languageStorageKey}:`)) localStorage.removeItem(key);
    }
  }
  useI18nStore.setState({ preference: 'system', locale: 'zh-CN', updatedAt: null, scope: null, editCount: 0 });
}

resetLanguage();
beforeEach(resetLanguage);
