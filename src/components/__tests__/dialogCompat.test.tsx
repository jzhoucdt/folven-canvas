// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAliyunCaptcha } from '../../auth/useAliyunCaptcha';
import { Dialog } from '../Dialog';

const dialogMethods = ['showModal', 'show', 'close'] as const;
const prototype = HTMLDialogElement.prototype;
const originalMethods = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(prototype, method));

beforeEach(() => {
  for (const method of dialogMethods) {
    Object.defineProperty(prototype, method, { value: undefined, configurable: true });
  }
});

afterEach(() => {
  cleanup();
  for (const [index, method] of dialogMethods.entries()) {
    const descriptor = originalMethods[index];
    if (descriptor) Object.defineProperty(prototype, method, descriptor);
    else Reflect.deleteProperty(prototype, method);
  }
  vi.unstubAllGlobals();
});

function CaptchaHarness({ onResult }: { onResult: (result: Promise<boolean>) => void }) {
  const captcha = useAliyunCaptcha();
  const open = () => onResult(captcha.open(
    { captcha_enabled: true, captcha_prefix: 'pref', captcha_scene_id: 'scene' },
    new AbortController().signal,
    async () => true,
    () => undefined,
  ));
  return (
    <Dialog title="Auth" onClose={() => undefined}>
      <div {...captcha.mountProps} />
      <button id={captcha.triggerId} type="button" hidden />
      <button type="button" onClick={open}>Open captcha</button>
    </Dialog>
  );
}

describe('dialog without native methods', () => {
  it('opens via the open attribute and removes it on unmount', () => {
    const { container, unmount } = render(
      <Dialog title="Fallback Dialog" onClose={vi.fn()}>
        <p>Body content</p>
      </Dialog>,
    );

    const dialog = container.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(true);

    unmount();
    expect(dialog.hasAttribute('open')).toBe(false);
  });

  it('keeps the dialog open while the captcha runs and clears its state on dismissal', async () => {
    const onResult = vi.fn<(result: Promise<boolean>) => void>();
    const { container, getByRole } = render(<CaptchaHarness onResult={onResult} />);
    const dialog = container.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(true);

    vi.stubGlobal('AliyunCaptchaConfig', undefined);
    vi.stubGlobal('initAliyunCaptcha', ({ onClose }: { onClose(): void }) => {
      expect(dialog.hasAttribute('open')).toBe(true);
      expect(dialog.hasAttribute('data-cloud-captcha')).toBe(true);
      onClose();
    });

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Open captcha' }));
      await expect(onResult.mock.calls[0][0]).resolves.toBe(false);
    });

    expect(dialog.hasAttribute('data-cloud-captcha')).toBe(false);
    expect(dialog.hasAttribute('open')).toBe(true);
  });
});
