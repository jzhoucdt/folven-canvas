/** Copies plain text using the Clipboard API with a legacy WebView fallback. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard;
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Try the legacy copy command when the async API is unavailable or denied.
    }
  }

  if (typeof document === 'undefined' || !document.body) return false;

  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.top = '0';
  // Content outside an open native modal is inert.
  const container = previousActive?.closest('dialog[open]') ?? document.body;
  container.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousActive?.isConnected) previousActive.focus({ preventScroll: true });
  }
}
