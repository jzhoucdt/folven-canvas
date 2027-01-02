// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyTextToClipboard } from '../clipboard';

describe('copyTextToClipboard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('uses navigator.clipboard.writeText when available and resolves', async () => {
    const writeText = vi.fn(async () => {});
    const execCommand = vi.fn(() => true);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    await expect(copyTextToClipboard('https://lan.local/s/abc')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('https://lan.local/s/abc');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('falls back to an off-screen readOnly textarea when navigator.clipboard is missing', async () => {
    vi.stubGlobal('navigator', {});
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();

    let capturedTextarea: HTMLTextAreaElement | null = null;
    const selectSpy = vi.spyOn(HTMLTextAreaElement.prototype, 'select');
    const rangeSpy = vi.spyOn(HTMLTextAreaElement.prototype, 'setSelectionRange');
    const execCommand = vi.fn(() => {
      capturedTextarea = document.querySelector('textarea');
      return true;
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    const text = 'mcp-secret-token-123';
    await expect(copyTextToClipboard(text)).resolves.toBe(true);

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(capturedTextarea).not.toBeNull();
    expect(capturedTextarea!.value).toBe(text);
    expect(capturedTextarea!.readOnly).toBe(true);
    expect(capturedTextarea!.style.position).toBe('fixed');
    expect(capturedTextarea!.style.opacity).toBe('0');
    expect(capturedTextarea!.style.top).toBe('0px');
    expect(selectSpy).toHaveBeenCalledOnce();
    expect(rangeSpy).toHaveBeenCalledWith(0, text.length);
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('falls back to document.execCommand when navigator.clipboard.writeText rejects', async () => {
    const writeText = vi.fn(async () => {
      throw new DOMException('Not allowed', 'NotAllowedError');
    });
    const execCommand = vi.fn(() => true);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    await expect(copyTextToClipboard('http://192.168.1.10/mcp')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('http://192.168.1.10/mcp');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('uses the focused native dialog for fallback and restores focus there', async () => {
    vi.stubGlobal('navigator', {});
    const dialog = document.createElement('dialog');
    dialog.open = true;
    const button = document.createElement('button');
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    button.focus();

    const execCommand = vi.fn(() => {
      const textarea = dialog.querySelector('textarea');
      return textarea !== null && document.activeElement === textarea && textarea.value === 'dialog-copy';
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    await expect(copyTextToClipboard('dialog-copy')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(dialog.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('returns false and cleans up when document.execCommand returns false', async () => {
    vi.stubGlobal('navigator', {});
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    await expect(copyTextToClipboard('fallback-false')).resolves.toBe(false);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('returns false and restores focus when document.execCommand throws', async () => {
    vi.stubGlobal('navigator', {});
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();

    const execCommand = vi.fn(() => {
      throw new Error('execCommand disabled');
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    await expect(copyTextToClipboard('fallback-throws')).resolves.toBe(false);
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('returns false safely when document.body is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const bodyDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'body');
    Object.defineProperty(document, 'body', {
      configurable: true,
      get: () => null,
    });

    try {
      await expect(copyTextToClipboard('no-body')).resolves.toBe(false);
    } finally {
      if (bodyDescriptor) {
        Object.defineProperty(document, 'body', bodyDescriptor);
      } else {
        Reflect.deleteProperty(document, 'body');
      }
    }
  });
});
