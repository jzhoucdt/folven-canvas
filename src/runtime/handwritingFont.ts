import { inkDb } from '../db/inkDb';

const key = 'handwriting-font';
const family = 'InkOS Handwriting';
let registered: FontFace | undefined;
const listeners = new Set<() => void>();

export function subscribeHandwritingFontChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

interface StoredFont {
  name: string;
  bytes: ArrayBuffer;
}

async function loadFont(bytes: ArrayBuffer): Promise<FontFace> {
  return new FontFace(family, bytes).load();
}

function register(face: FontFace): void {
  if (registered) document.fonts.delete(registered);
  registered = face;
  document.fonts.add(face);
  document.documentElement.style.setProperty('--ink-handwriting-font', `"${family}"`);
  notifyListeners();
}

export async function setHandwritingFont(file: File): Promise<string> {
  if (!/\.ttf$/i.test(file.name) || file.size < 12 || file.size > 32 * 1024 * 1024) throw new Error('请选择不超过 32 MB 的 TTF 字体');
  const bytes = await file.arrayBuffer();
  const face = await loadFont(bytes);
  await inkDb.kv.put({ key, value: { name: file.name, bytes } satisfies StoredFont });
  register(face);
  return file.name;
}

export async function restoreHandwritingFont(): Promise<string | undefined> {
  const font = (await inkDb.kv.get(key))?.value as StoredFont | undefined;
  if (!font) return;
  if (!registered) {
    const face = await loadFont(font.bytes);
    if (!registered) register(face);
  }
  return font.name;
}

export async function clearHandwritingFont(): Promise<void> {
  await inkDb.kv.delete(key);
  if (registered) document.fonts.delete(registered);
  registered = undefined;
  document.documentElement.style.removeProperty('--ink-handwriting-font');
  notifyListeners();
}
