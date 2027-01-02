import { describe, expect, it, vi } from 'vitest';
import { capturePointerSafely, releasePointerSafely } from '../pointerCapture';

describe('pointerCapture helpers', () => {
  describe('capturePointerSafely', () => {
    it('calls setPointerCapture and returns true on success', () => {
      const setPointerCapture = vi.fn();
      expect(capturePointerSafely({ setPointerCapture }, 7)).toBe(true);
      expect(setPointerCapture).toHaveBeenCalledExactlyOnceWith(7);
    });

    it('catches DOMException thrown by setPointerCapture and returns false', () => {
      const setPointerCapture = vi.fn(() => {
        throw new DOMException('Invalid pointerId', 'NotFoundError');
      });
      expect(capturePointerSafely({ setPointerCapture }, 42)).toBe(false);
      expect(setPointerCapture).toHaveBeenCalledExactlyOnceWith(42);
    });

    it('returns false when target is null, undefined, or lacks setPointerCapture', () => {
      expect(capturePointerSafely(null, 1)).toBe(false);
      expect(capturePointerSafely(undefined, 1)).toBe(false);
      expect(capturePointerSafely({}, 1)).toBe(false);
    });
  });

  describe('releasePointerSafely', () => {
    it('calls releasePointerCapture when hasPointerCapture returns true', () => {
      const hasPointerCapture = vi.fn(() => true);
      const releasePointerCapture = vi.fn();
      expect(releasePointerSafely({ hasPointerCapture, releasePointerCapture }, 3)).toBe(true);
      expect(hasPointerCapture).toHaveBeenCalledExactlyOnceWith(3);
      expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(3);
    });

    it('skips releasePointerCapture when hasPointerCapture returns false', () => {
      const hasPointerCapture = vi.fn(() => false);
      const releasePointerCapture = vi.fn();
      expect(releasePointerSafely({ hasPointerCapture, releasePointerCapture }, 3)).toBe(false);
      expect(hasPointerCapture).toHaveBeenCalledExactlyOnceWith(3);
      expect(releasePointerCapture).not.toHaveBeenCalled();
    });

    it('calls releasePointerCapture when hasPointerCapture is unavailable', () => {
      const releasePointerCapture = vi.fn();
      expect(releasePointerSafely({ releasePointerCapture }, 5)).toBe(true);
      expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(5);
    });

    it('catches exceptions from hasPointerCapture or releasePointerCapture', () => {
      const throwingHas = {
        hasPointerCapture: vi.fn(() => {
          throw new DOMException('Detached node', 'InvalidStateError');
        }),
        releasePointerCapture: vi.fn(),
      };
      expect(releasePointerSafely(throwingHas, 9)).toBe(false);
      expect(throwingHas.releasePointerCapture).not.toHaveBeenCalled();

      const throwingRelease = {
        hasPointerCapture: vi.fn(() => true),
        releasePointerCapture: vi.fn(() => {
          throw new DOMException('Not captured', 'NotFoundError');
        }),
      };
      expect(releasePointerSafely(throwingRelease, 9)).toBe(false);
    });

    it('returns false when target is null, undefined, or lacks releasePointerCapture', () => {
      expect(releasePointerSafely(null, 1)).toBe(false);
      expect(releasePointerSafely(undefined, 1)).toBe(false);
      expect(releasePointerSafely({}, 1)).toBe(false);
    });
  });
});
