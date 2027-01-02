// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { InkCanvas } from '../../canvas/InkCanvas';
import { CURRENT_SETTINGS_VERSION, migrateStoredPreferences, useInkStore } from '../../store/useInkStore';
import { PenTipQuickWheel } from '../PenTipQuickWheel';
import {
  buildPenTipQuickWheelModel, clampQuickWheelCenter, QUICK_WHEEL_INNER_DEADZONE,
  QUICK_WHEEL_OUTER_MAX, QUICK_WHEEL_RADIUS, resolveQuickWheelHover,
} from '../penTipQuickWheelModel';

const initialState = useInkStore.getInitialState();
const center = { x: 160, y: 160 };

describe('pen-tip quick wheel model', () => {
  it('prioritizes the active preset, fills missing tools, and highlights the active slot', () => {
    const activeBrushPreset = { ...initialState.activeBrushPreset, id: 'custom-gel', color: '#1364A5' };
    const { slots } = buildPenTipQuickWheelModel({
      ...initialState, activeBrushPreset, brushSlots: [initialState.activeBrushPreset, activeBrushPreset],
    });
    expect(slots.map(({ id }) => id)).toEqual(['fountain', 'gel', 'ballpoint', 'highlighter', 'eraser', 'select-lasso', 'undo']);
    expect(slots.find(({ active }) => active)).toMatchObject({ id: 'gel', preset: activeBrushPreset });
    expect(slots.find(({ id }) => id === 'ballpoint')).toMatchObject({ preset: { kind: 'ballpoint', size: expect.any(Number) } });
  });

  it('selects colors from the current palette before deduplicated recent colors', () => {
    const { colors } = buildPenTipQuickWheelModel({
      ...initialState, activeTool: 'highlighter',
      activeBrushPreset: { ...initialState.activeBrushPreset, kind: 'highlighter', color: '#AABBCC' },
      quickInkSlots: { writing: ['#000'], highlighter: ['#abc', '#000', '#fff'] },
      recentColors: ['#aabbcc', '#99aabb', '#12fade'],
    });
    expect(colors.map(({ color }) => color)).toEqual(['#AABBCC', '#000000', '#FFFFFF', '#99AABB', '#12FADE']);
    expect(colors.filter(({ active }) => active)).toMatchObject([{ color: '#AABBCC' }]);
  });

  it('clamps every viewport edge and centers undersized viewports', () => {
    expect(clampQuickWheelCenter(0, 500, 700, 500, QUICK_WHEEL_RADIUS)).toEqual({ x: 96, y: 404 });
    expect(clampQuickWheelCenter(700, 0, 700, 500, QUICK_WHEEL_RADIUS)).toEqual({ x: 604, y: 96 });
    expect(clampQuickWheelCenter(1, 2, 80, 60, QUICK_WHEEL_RADIUS)).toEqual({ x: 40, y: 30 });
  });

  it('resolves radial flicks with deterministic wraparound and limits', () => {
    const { slots } = buildPenTipQuickWheelModel(initialState);
    const hit = (x: number, y: number) => resolveQuickWheelHover(
      center, { x, y }, slots, QUICK_WHEEL_INNER_DEADZONE, QUICK_WHEEL_OUTER_MAX,
    );
    expect(hit(center.x, center.y)).toBeNull();
    expect(hit(center.x + QUICK_WHEEL_OUTER_MAX + 1, center.y)).toBeNull();
    expect(hit(center.x, center.y - 80)).toEqual(slots[0]);
    expect(hit(center.x - 1, center.y - 80)).toEqual(slots[0]);
    for (const slot of slots) {
      expect(hit(center.x + 80 * Math.cos(slot.angle), center.y + 80 * Math.sin(slot.angle))).toEqual(slot);
    }
  });

  it('keeps stylus interception off during upgrade and preserves explicit opt-in', () => {
    expect(initialState.stylusSettings).toMatchObject({ stylusQuickWheelButton: 'none', quickWheelShortcutKey: 'KeyQ' });
    const { stylusQuickWheelButton: _button, quickWheelShortcutKey: _key, ...olderStylus } = initialState.stylusSettings;
    expect(migrateStoredPreferences({ settingsVersion: CURRENT_SETTINGS_VERSION - 1, stylusSettings: olderStylus })?.stylusSettings)
      .toMatchObject({ stylusQuickWheelButton: 'none', quickWheelShortcutKey: 'KeyQ' });
    expect(migrateStoredPreferences({
      settingsVersion: CURRENT_SETTINGS_VERSION - 1,
      stylusSettings: { ...olderStylus, stylusQuickWheelButton: 'barrel2', quickWheelShortcutKey: 'KeyG' },
    })?.stylusSettings).toMatchObject({ stylusQuickWheelButton: 'barrel2', quickWheelShortcutKey: 'KeyG' });
  });
});

describe('PenTipQuickWheel', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  });

  it('removes its portal and glass surface completely when closed', () => {
    const render = (open: boolean) => act(() => root.render(<PenTipQuickWheel
      {...buildPenTipQuickWheelModel(initialState)}
      open={open}
      center={center}
      onSelectSlot={vi.fn()}
      onSelectColor={vi.fn()}
      onDismiss={vi.fn()}
    />));
    const selector = '[data-pen-tip-quick-wheel]';
    render(false);
    expect(mount.childElementCount).toBe(0);
    expect(document.querySelector(selector)).toBeNull();
    render(true);
    expect(document.querySelector(selector)?.classList.contains('lg-lens')).toBe(true);
    render(false);
    expect(document.querySelector(selector)).toBeNull();
    expect(document.querySelector('.lg-lens, .lg-refract-backdrop')).toBeNull();
  });
});

describe('canvas pen-tip quick wheel', () => {
  const leftTarget = 'board:quick-wheel-left';
  const rightTarget = 'board:quick-wheel-right';
  const wheel = () => document.querySelector<HTMLElement>('[data-pen-tip-quick-wheel]');
  let mount: HTMLDivElement;
  let root: Root;
  let previousState: typeof initialState;

  beforeEach(() => {
    previousState = useInkStore.getState();
    useInkStore.setState(initialState);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    act(() => root.unmount());
    mount.remove();
    await useInkStore.getState().flushPersistence();
    useInkStore.setState(previousState);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderCanvas(props: { readOnly?: boolean; disabled?: boolean; second?: boolean } = {}) {
    const { second, ...canvasProps } = props;
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <InkCanvas targetId={leftTarget} zoom={1} {...canvasProps} />
      {second && <InkCanvas targetId={rightTarget} zoom={1} />}
    </CanvasInteractionProvider>));
    return mount.querySelector<HTMLDivElement>(`[data-target-id="${leftTarget}"]`)!;
  }

  function pointer(target: EventTarget, type: string, x: number, y: number, options: PointerEventInit = {}) {
    act(() => { target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1, isPrimary: true,
      clientX: x, clientY: y, button: -1, ...options,
    })); });
  }

  function keyboard(type: 'keydown' | 'keyup', target: EventTarget = window, options: KeyboardEventInit = {}) {
    act(() => { target.dispatchEvent(new KeyboardEvent(type, {
      code: 'KeyQ', key: 'q', bubbles: true, cancelable: true, ...options,
    })); });
  }

  it('clamps its center at the viewport edge and selects a brush on Q release', () => {
    const canvas = renderCanvas();
    pointer(canvas, 'pointermove', 2, 3);
    keyboard('keydown');
    expect(wheel()?.style.left).toBe(`${QUICK_WHEEL_RADIUS}px`);
    expect(wheel()?.style.top).toBe(`${QUICK_WHEEL_RADIUS}px`);
    pointer(canvas, 'pointermove', QUICK_WHEEL_RADIUS, 16);
    expect(wheel()?.querySelector('[data-quick-wheel-slot="fountain"]')?.hasAttribute('data-hovered')).toBe(true);
    keyboard('keyup');
    expect(useInkStore.getState().activeBrushPreset.kind).toBe('fountain');
    expect(wheel()).toBeNull();
  });

  it('opens one wheel on the hovered canvas and sends undo to that target', () => {
    const undo = vi.fn();
    useInkStore.setState({ undo });
    const left = renderCanvas({ second: true });
    const right = mount.querySelector(`[data-target-id="${rightTarget}"]`)!;
    act(() => left.focus());
    pointer(right, 'pointermove', 310, 220);
    keyboard('keydown');
    expect(document.querySelectorAll('[data-pen-tip-quick-wheel]')).toHaveLength(1);
    expect(wheel()?.style.left).toBe('310px');
    const slot = buildPenTipQuickWheelModel(initialState).slots.find(({ id }) => id === 'undo')!;
    pointer(right, 'pointermove', 310 + 80 * Math.cos(slot.angle), 220 + 80 * Math.sin(slot.angle));
    keyboard('keyup');
    expect(undo).toHaveBeenCalledExactlyOnceWith(rightTarget);
    expect(wheel()).toBeNull();
  });

  it('keeps a stationary tap open near the edge and applies a clicked quick color', () => {
    const canvas = renderCanvas();
    pointer(canvas, 'pointermove', 6, 8);
    keyboard('keydown');
    keyboard('keyup');
    const color = wheel()?.querySelector<HTMLButtonElement>('[data-quick-wheel-color="#DC2626"]');
    expect(color).toBeTruthy();
    pointer(color!, 'pointerdown', 100, 100, { buttons: 1, button: 0 });
    pointer(color!, 'pointerup', 100, 100, { button: 0 });
    act(() => color!.click());
    expect(useInkStore.getState().activeBrushPreset.color).toBe('#DC2626');
    expect(useInkStore.getState().strokesByTarget[leftTarget] ?? []).toEqual([]);
    expect(wheel()).toBeNull();
  });

  it('dismisses a tapped wheel with Q, Escape, or a click outside', () => {
    const canvas = renderCanvas();
    pointer(canvas, 'pointermove', 220, 230);
    for (const dismiss of [
      () => keyboard('keydown'),
      () => keyboard('keydown', window, { key: 'Escape', code: 'Escape' }),
      () => pointer(document.body, 'pointerdown', 0, 0, { button: 0, buttons: 1 }),
    ]) {
      keyboard('keydown');
      keyboard('keyup');
      expect(wheel()).toBeTruthy();
      dismiss();
      expect(wheel()).toBeNull();
    }
  });

  it('ignores editable controls, modifiers, composition, and disabled shortcuts', () => {
    const canvas = renderCanvas();
    pointer(canvas, 'pointermove', 220, 230);
    for (const tag of ['input', 'textarea', 'select', 'div']) {
      const field = document.createElement(tag);
      if (tag === 'div') field.setAttribute('contenteditable', 'true');
      document.body.append(field);
      field.focus();
      keyboard('keydown', field);
      expect(wheel()).toBeNull();
      field.remove();
    }
    for (const options of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }]) {
      keyboard('keydown', window, options);
      expect(wheel()).toBeNull();
    }
    act(() => useInkStore.getState().setStylusSettings({ quickWheelShortcutKey: 'none' }));
    keyboard('keydown');
    expect(wheel()).toBeNull();
    act(() => useInkStore.getState().setStylusSettings({ quickWheelShortcutKey: 'KeyG' }));
    keyboard('keydown');
    expect(wheel()).toBeNull();
    keyboard('keydown', window, { key: 'g', code: 'KeyG' });
    expect(wheel()).toBeTruthy();
  });

  it.each([{ readOnly: true }, { disabled: true }])('blocks triggers on a non-writable canvas (%o)', (props) => {
    const canvas = renderCanvas(props);
    act(() => useInkStore.getState().setStylusSettings({ stylusQuickWheelButton: 'barrel1' }));
    pointer(canvas, 'pointermove', 220, 230);
    keyboard('keydown');
    pointer(canvas, 'pointerdown', 220, 230, { pointerType: 'pen', button: 2, buttons: 2 });
    expect(wheel()).toBeNull();
  });

  it('leaves both barrel buttons with their normal default behavior', () => {
    const canvas = renderCanvas();
    const sidePill = canvas.querySelector<HTMLDivElement>('.ink-side-pill');
    expect(useInkStore.getState().stylusSettings.stylusQuickWheelButton).toBe('none');
    pointer(canvas, 'pointermove', 220, 230, { pointerType: 'pen', buttons: 2 });
    expect(wheel()).toBeNull();
    expect(sidePill?.hidden).toBe(false);
    pointer(canvas, 'pointerup', 220, 230, { pointerType: 'pen', button: 2 });
    pointer(canvas, 'pointermove', 220, 230, { pointerType: 'pen', buttons: 4 });
    expect(wheel()).toBeNull();
    expect(sidePill?.hidden).toBe(false);
    pointer(canvas, 'pointerup', 220, 230, { pointerType: 'pen', button: 1 });
  });

  it.each([
    ['barrel1', 2, 2], ['barrel2', 1, 4],
  ] as const)('supports opt-in %s with release selection outside the canvas', (setting, button, buttons) => {
    const canvas = renderCanvas();
    act(() => useInkStore.getState().setStylusSettings({ stylusQuickWheelButton: setting }));
    const press = setting === 'barrel1' ? 'pointerdown' : 'pointermove';
    pointer(canvas, press, 220, 230, { pointerType: 'pen', button, buttons });
    expect(wheel()).toBeTruthy();
    expect(canvas.querySelector<HTMLDivElement>('.ink-side-pill')?.hidden).toBe(true);
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button });
    act(() => { canvas.dispatchEvent(menu); });
    expect(menu.defaultPrevented).toBe(true);
    pointer(document.body, 'pointermove', 220, 150, { pointerType: 'pen', buttons });
    expect(wheel()?.querySelector('[data-quick-wheel-slot="fountain"]')?.hasAttribute('data-hovered')).toBe(true);
    const release = setting === 'barrel1' ? 'pointerup' : 'pointermove';
    pointer(document.body, release, 0, 0, { pointerType: 'pen', button });
    expect(useInkStore.getState().activeTool).toBe('fountain');
    expect(wheel()).toBeNull();
  });
});
