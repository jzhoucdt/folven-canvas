// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getNativeWebPaneOverlayFreezeCount } from '../../web/nativePaneOverlayFreeze';
import { Dialog } from '../Dialog';
import { Popover } from '../Popover';

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reduce : false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

describe('Dialog and Popover presence transitions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubReducedMotion(false);
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
  });

  it('plays closing state on Dialog close button, Escape cancel, and backdrop click before calling close() and onClose', () => {
    const onClose = vi.fn();
    const { container } = render(
      <Dialog title="测试对话框" onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    const dialog = container.querySelector<HTMLDialogElement>('dialog.ink-dialog')!;
    expect(dialog.getAttribute('data-state')).toBe('open');
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(dialog.getAttribute('data-state')).toBe('closing');
    expect(onClose).not.toHaveBeenCalled();
    expect(HTMLDialogElement.prototype.close).not.toHaveBeenCalled();
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(1);

    fireEvent.transitionEnd(dialog);
    expect(HTMLDialogElement.prototype.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
  });

  it('plays closing state on Escape cancel event and unmounts via fallback timer', () => {
    const onClose = vi.fn();
    const { container } = render(
      <Dialog title="Esc 对话框" onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    const dialog = container.querySelector<HTMLDialogElement>('dialog.ink-dialog')!;
    const cancel = new Event('cancel', { cancelable: true });
    act(() => { dialog.dispatchEvent(cancel); });
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog.getAttribute('data-state')).toBe('closing');
    expect(onClose).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(180); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
  });

  it('closes Dialog synchronously when prefers-reduced-motion: reduce matches', () => {
    stubReducedMotion(true);
    const onClose = vi.fn();
    render(
      <Dialog title="无动效对话框" onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
  });

  it('keeps Popover mounted and native web panes frozen during closing, and restores trigger focus on Escape', () => {
    const { container } = render(
      <Popover label="更多操作" trigger={<span>menu</span>}>
        <button type="button">item</button>
      </Popover>,
    );
    const trigger = screen.getByRole('button', { name: '更多操作' });
    fireEvent.click(trigger);

    const panel = container.querySelector<HTMLElement>('.ink-popover-panel')!;
    expect(panel.getAttribute('data-state')).toBe('open');
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(1);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    expect(panel.getAttribute('data-state')).toBe('closing');
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(1);

    fireEvent.transitionEnd(panel);
    expect(container.querySelector('.ink-popover-panel')).toBeNull();
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
  });
});
