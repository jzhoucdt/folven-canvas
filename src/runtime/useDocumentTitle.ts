import { useLayoutEffect } from 'react';
import { setDocumentPageTitle } from '../i18n';

export function useDocumentTitle(title: string | null | undefined): void {
  useLayoutEffect(() => () => setDocumentPageTitle(), []);

  useLayoutEffect(() => {
    setDocumentPageTitle(title);
  }, [title]);
}
