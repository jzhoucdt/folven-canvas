/**
 * Copies plain text to the system clipboard.
 *
 * Uses `navigator.clipboard.writeText` when available in secure contexts, and falls
 * back to an off-screen `readOnly` textarea with `document.execCommand('copy')` on
 * plain HTTP LAN origins or older WebViews where the async Clipboard API is absent
 * or rejects.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard;
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.top = '0';

  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousActive?.isConnected) {
      previousActive.focus({ preventScroll: true });
    }
  }
}
