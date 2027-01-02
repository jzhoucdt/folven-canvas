import { loadKatex } from '../canvas/katexLoader';
import { loadMarkdown } from '../canvas/markdown';

await Promise.all([loadKatex(), loadMarkdown()]);
