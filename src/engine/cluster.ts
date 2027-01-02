import RBush from 'rbush';
import type { BBox, CanvasTargetId, Stroke, StrokePoint } from '../types/ink';

type ClusterInput = Pick<Stroke, 'bbox' | 'targetId' | 'cluster_id'>;
export type ClusterStroke = ClusterInput & {
  brush?: Pick<Stroke['brush'], 'color'>;
  points?: readonly Pick<StrokePoint, 'x' | 'y'>[];
  createdAt?: number;
  boundaryOpening?: number | null;
};

type InkColor = 'dark' | 'red' | 'orange' | 'green' | 'blue' | 'purple';

function parseInkColor(color: string): number[] | undefined {
  const hex = color.match(/^#([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i)?.[1];
  if (hex?.length === 3) return Array.from(hex, (digit) => Number.parseInt(digit + digit, 16));
  if (hex) return [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));

  const rgb = color.match(/^rgba?\(\s*([^/)]+)(?:\/[^)]+)?\)$/i)?.[1];
  if (!rgb) return undefined;
  const channels = rgb.trim().split(/[,\s]+/).slice(0, 3);
  if (channels.length !== 3 || channels.some((channel) => !/^[-+]?(?:\d+\.?\d*|\.\d+)%?$/.test(channel))) {
    return undefined;
  }
  return channels.map((channel) => Math.min(255, Math.max(0,
    Number.parseFloat(channel) * (channel.endsWith('%') ? 255 / 100 : 1))));
}

export function normalizeInkColor(color?: string): InkColor {
  const rgb = color && parseInkColor(color.trim());
  if (!rgb) return 'dark';
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b);
  const chroma = max - Math.min(r, g, b);
  if (max <= 64 || chroma / max < 0.20) return 'dark';

  const sector = max === r ? (g - b) / chroma : max === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
  const hue = (sector * 60 + 360) % 360;
  if (hue < 20 || hue >= 340) return 'red';
  if (hue < 65) return 'orange';
  if (hue < 170) return 'green';
  if (hue < 255) return 'blue';
  return 'purple';
}

class Box implements BBox {
  constructor(
    readonly minX: number, readonly minY: number, readonly maxX: number, readonly maxY: number,
  ) {}

  get w(): number { return this.maxX - this.minX; }
  get h(): number { return this.maxY - this.minY; }
  get cx(): number { return (this.minX + this.maxX) / 2; }
  get cy(): number { return (this.minY + this.maxY) / 2; }

  union(other: Box): Box {
    return new Box(Math.min(this.minX, other.minX), Math.min(this.minY, other.minY),
      Math.max(this.maxX, other.maxX), Math.max(this.maxY, other.maxY));
  }

  expand(x: number, y: number): Box {
    return new Box(this.minX - x, this.minY - y, this.maxX + x, this.maxY + y);
  }

  overlapX(other: Box): number { return Math.min(this.maxX, other.maxX) - Math.max(this.minX, other.minX); }
  overlapY(other: Box): number { return Math.min(this.maxY, other.maxY) - Math.max(this.minY, other.minY); }
}

interface IndexedBox extends BBox {
  index: number;
}

function boxIndex(items: Iterable<readonly [number, Box]>): RBush<IndexedBox> {
  return new RBush<IndexedBox>().load(Array.from(items, ([index, box]) => ({ ...box, index })));
}

function connectedComponents(
  indices: readonly number[], boxes: readonly Box[], padX: number, padY: number,
): number[][] {
  const tree = boxIndex(indices.map((index) => [index, boxes[index]]));
  const indexed = new Map(tree.all().map((item) => [item.index, item]));
  const components: number[][] = [];
  for (const index of indices) {
    const start = indexed.get(index);
    if (!start) continue;
    indexed.delete(index);
    tree.remove(start);
    const members = [index];
    for (let cursor = 0; cursor < members.length; cursor += 1) {
      for (const neighbor of tree.search(boxes[members[cursor]].expand(padX, padY))) {
        indexed.delete(neighbor.index);
        tree.remove(neighbor);
        members.push(neighbor.index);
      }
    }
    components.push(members);
  }
  return components;
}

function boundingBox(members: readonly number[], boxes: readonly Box[]): Box {
  let box = boxes[members[0]];
  for (let i = 1; i < members.length; i += 1) box = box.union(boxes[members[i]]);
  return box;
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

interface Scale {
  height: number;
  padX: number;
  padY: number;
}

function estimateScale(boxes: readonly Box[]): Scale {
  const heights = boxes.map((box) => box.h).filter((height) => height >= 6);
  const sample = heights.length ? heights : boxes.map((box) => Math.max(box.h, box.w)).filter((extent) => extent > 0);
  const height = sample.length ? median(sample) : 6;
  return { height, padX: 2.15 * height, padY: 0.50 * height };
}

function isStructural(box: Box, height: number): boolean {
  return box.h > 3.5 * height || box.w > 7 * height || Math.hypot(box.w, box.h) > 8 * height;
}

interface Component {
  color: InkColor;
  members: number[];
  // Geometry belonging to the host color. Foreign accents must not extend its reach.
  box: Box;
}

class Groups {
  readonly components = new Map<number, Component>();
  private readonly parents: number[] = [];

  constructor(components: number[][], boxes: readonly Box[], colors: readonly InkColor[]) {
    for (const members of components) {
      const root = members[0];
      this.addComponent(root, { members, color: colors[root], box: boundingBox(members, boxes) });
    }
  }

  addComponent(root: number, component: Component): void {
    this.components.set(root, component);
    for (const index of component.members) this.parents[index] = root;
  }

  root(index: number): number {
    while (index !== this.parents[index]) {
      this.parents[index] = this.parents[this.parents[index]];
      index = this.parents[index];
    }
    return index;
  }

  get(index: number): Component {
    return this.components.get(this.root(index))!;
  }

  join(host: number, guest: number): void {
    const root = this.root(host);
    const other = this.root(guest);
    if (root === other) return;
    const a = this.components.get(root)!;
    const b = this.components.get(other)!;
    this.parents[other] = root;
    this.components.delete(other);
    this.components.set(root, {
      color: a.color,
      members: a.members.concat(b.members),
      box: a.color === b.color ? a.box.union(b.box) : a.box,
    });
  }
}

function componentIndex(components: ReadonlyMap<number, Component>): RBush<IndexedBox> {
  return boxIndex(Array.from(components, ([index, { box }]) => [index, box]));
}

interface Attachment {
  guest: number;
  host: number;
  score: number[];
}

function compareScores(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function compareAttachments(a: Attachment, b: Attachment): number {
  return compareScores(a.score, b.score) || a.host - b.host || a.guest - b.guest;
}

function attachBestForeign(groups: Groups, candidates: Attachment[]): void {
  const hosts = new Set<number>();
  const consideredGuests = new Set<number>();
  // Choose every foreign attachment from one immutable candidate snapshot.
  const choices = candidates.map(({ guest, host, score }) => ({
    guest: groups.root(guest), host: groups.root(host), score,
  })).sort(compareAttachments);
  for (const { guest, host } of choices) {
    if (consideredGuests.has(guest) || groups.get(guest).color === groups.get(host).color) continue;
    if (hosts.has(guest) || groups.root(guest) !== guest || groups.root(host) !== host) continue;
    consideredGuests.add(guest);
    groups.join(host, guest);
    hosts.add(host);
  }
}

function attachCompactColors(groups: Groups, { height, padX }: Scale): void {
  const snapshot = new Map(groups.components);
  const index = componentIndex(snapshot);
  const attachments: Attachment[] = [];
  for (const [guest, a] of snapshot) {
    for (const { index: host } of index.search(a.box.expand(padX, 0.15 * height))) {
      const b = snapshot.get(host)!;
      if (a.color === b.color || a.members.length >= b.members.length) continue;
      const ox = a.box.overlapX(b.box);
      const oy = a.box.overlapY(b.box);
      // Multi-line or substantial notes need real vertical overlap with their host.
      if ((a.members.length > 4 || a.box.h > 1.5 * height) &&
          oy < 0.25 * Math.min(a.box.h, b.box.h)) continue;
      const distance = Math.max(0, -ox) / padX + Math.max(0, -oy) / height;
      const overlap = Math.max(0, ox) * Math.max(0, oy);
      attachments.push({ guest, host, score: [-overlap, distance, -oy, Math.abs(a.box.cy - b.box.cy)] });
    }
  }
  attachBestForeign(groups, attachments);
}

export function* measureBoundaryOpening(points: ClusterStroke['points'], box: BBox): Generator<void, number | null> {
  if (!points || points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const height = box.maxY - box.minY;
  if (Math.abs(first.y - last.y) < 0.70 * height) return null;
  const centerY = (box.minY + box.maxY) / 2;
  const middle: number[] = [];
  for (let index = 0; index < points.length; index++) {
    const { x, y } = points[index];
    if (Math.abs(y - centerY) <= 0.25 * height) middle.push(x);
    if ((index & 255) === 255) yield;
  }
  if (!middle.length) return 0;
  return (first.x + last.x) / 2 - median(middle);
}

function boundaryDirection(stroke: ClusterStroke, box: Box, height: number): -1 | 0 | 1 | undefined {
  let opening = stroke.boundaryOpening;
  if (opening === undefined) {
    const steps = measureBoundaryOpening(stroke.points, box);
    let step = steps.next();
    while (!step.done) step = steps.next();
    opening = step.value;
  }
  if (opening === null) return undefined;
  if (Math.abs(opening) < 0.35 * height) return 0;
  return opening > 0 ? 1 : -1;
}

interface Panel {
  root: number;
  band: Box;
  limit: number;
  interior: Box;
  enclosed: number[];
}

function hasInteriorInk(a: Box, b: Box, members: number[], boxes: readonly Box[], maxGap: number): boolean {
  let edge = a.maxX;
  for (const box of members.map((index) => boxes[index]).sort((left, right) => left.minX - right.minX)) {
    if (box.minX - edge > maxGap) return false;
    edge = Math.max(edge, box.maxX);
  }
  return b.minX - edge <= maxGap;
}

function enclosePairedBoundaries(
  strokes: readonly ClusterStroke[], boxes: readonly Box[], colors: readonly InkColor[],
  structural: ReadonlySet<number>, groups: Groups, height: number,
): { paired: Set<number>; panels: Panel[] } {
  const compact = new Map(Array.from(groups.components).filter(([, component]) =>
    component.members.every((index) => !structural.has(index))));
  const compactStrokes = boxIndex(boxes.flatMap((box, index) => structural.has(index) ? [] : [[index, box] as const]));
  const directions = new Map<number, -1 | 0 | 1>();
  for (const index of structural) {
    const box = boxes[index];
    if (box.h <= 3.5 * height || box.h > 15 * height || box.h < box.w) continue;
    const direction = boundaryDirection(strokes[index], box, height);
    if (direction !== undefined) directions.set(index, direction);
  }
  const edges = boxIndex(Array.from(directions.keys(), (index) => [index, boxes[index]]));
  const proposals: { left: number; right: number; interior: Box; enclosed: number[]; score: number[] }[] = [];
  for (const [left, direction] of directions) {
    if (direction === -1) continue;
    const a = boxes[left];
    const reach = 8 * Math.max(a.h, 15 * height);
    const search = new Box(a.maxX, a.minY, a.maxX + reach, a.maxY);
    for (const { index: right } of edges.search(search)) {
      if (directions.get(right) === 1 || colors[left] !== colors[right]) continue;
      const b = boxes[right];
      const width = b.minX - a.maxX;
      const edgeHeight = Math.max(a.h, b.h);
      const shared = a.overlapY(b);
      if (width < 0.50 * height || width > 8 * edgeHeight || shared < 0.65 * edgeHeight) continue;
      const interior = new Box(a.cx, Math.max(a.minY, b.minY), b.cx, Math.min(a.maxY, b.maxY));
      const members = compactStrokes.search(interior).map(({ index }) => index).filter((index) => {
        const box = boxes[index];
        return a.maxX <= box.cx && box.cx <= b.minX && interior.overlapY(box) >= 0.50 * Math.max(box.h, 1);
      });
      if (!members.length || !hasInteriorInk(a, b, members, boxes, Math.max(6 * height, 2.2 * edgeHeight))) continue;
      const enclosed = [...new Set(members.map((index) => groups.root(index)))].filter((index) => {
        const { box } = compact.get(index)!;
        return interior.minX <= box.cx && box.cx <= interior.maxX && interior.overlapY(box) >= 0.50 * Math.max(box.h, 1);
      });
      if (enclosed.length) proposals.push({
        left, right, interior, enclosed, score: [Number(direction === 0) + Number(directions.get(right) === 0), width, -shared, left, right],
      });
    }
  }

  const paired = new Set<number>();
  const panels: Panel[] = [];
  const panelRoots = new Set<number>();
  for (const { left, right, interior, enclosed, score } of proposals.sort((a, b) => compareScores(a.score, b.score))) {
    if (paired.has(left) || paired.has(right)) continue;
    const band = boxes[left].union(boxes[right]);
    const limit = Math.max(1.45 * band.h, band.h + 3 * height);
    const usable = enclosed.filter((index) => !panelRoots.has(groups.root(index)));
    if (!usable.length) continue;
    const sameColor = usable.filter((index) => groups.get(index).color === colors[left]);
    const extent = sameColor.reduce((area, index) => area.union(groups.get(index).box), band);
    if (extent.h > limit) continue;
    groups.join(left, right);
    for (const index of sameColor) groups.join(left, index);
    paired.add(left);
    paired.add(right);
    panelRoots.add(left);
    panels.push({ root: left, band, limit, interior, enclosed: usable });
  }

  const foreign: Attachment[] = [];
  const interiorStructures = boxIndex(Array.from(structural)
    .filter((index) => !paired.has(index)).map((index) => [index, boxes[index]]));
  for (const { root, interior, limit, enclosed } of panels) {
    const inside = interiorStructures.search(interior).map(({ index }) => index).filter((index) => {
      const box = boxes[index];
      return interior.minX < box.minX && box.maxX < interior.maxX && interior.overlapY(box) > 0;
    });
    for (const index of [...enclosed, ...inside]) {
      const host = groups.get(root);
      const guest = groups.get(index);
      if (panelRoots.has(groups.root(index)) || host.box.union(guest.box).h > limit) continue;
      if (host.color === guest.color) groups.join(root, index);
      else foreign.push({ guest: index, host: root, score: [-interior.overlapY(guest.box), Math.abs(interior.cy - guest.box.cy)] });
    }
  }
  attachBestForeign(groups, foreign);
  return { paired, panels };
}

function attachPanelNeighbors(panels: readonly Panel[], groups: Groups, { height, padX }: Scale): void {
  if (!panels.length) return;
  const snapshot = new Map(groups.components);
  const layout = componentIndex(snapshot);
  const anchors = panels.map((panel) => ({ ...panel, extent: groups.get(panel.root).box }));
  const reach = Math.max(padX, 2.8 * height);
  const foreign: Attachment[] = [];
  for (const { root, band, limit, extent } of anchors) {
    for (const { index } of layout.search(extent.expand(reach, 0))) {
      if (groups.root(root) === groups.root(index)) continue;
      const neighbor = snapshot.get(index)!.box;
      const overlap = band.overlapY(neighbor);
      if ((neighbor.cx >= band.minX && neighbor.cx <= band.maxX) ||
          Math.abs(band.cy - neighbor.cy) > 0.45 * band.h ||
          overlap < 0.50 * Math.max(neighbor.h, 1) ||
          neighbor.h > band.h + 1.5 * height ||
          groups.get(root).box.union(groups.get(index).box).h > limit) continue;
      if (groups.get(root).color === groups.get(index).color) groups.join(root, index);
      else foreign.push({ guest: index, host: root, score: [-overlap, -extent.overlapX(neighbor)] });
    }
  }
  attachBestForeign(groups, foreign);
}

function structuralCandidates(
  box: Box, near: readonly number[], compact: ReadonlyMap<number, Component>, { height, padX }: Scale,
): { enclosed: number[]; limit: number } {
  if (box.h > 3.5 * height && box.h <= 15 * height && box.h >= box.w) {
    const enclosed = near.filter((index) => {
      const neighbor = compact.get(index)!.box;
      return box.overlapX(neighbor) >= -padX && box.overlapY(neighbor) >= 0.50 * Math.max(neighbor.h, 1)
        && neighbor.h <= box.h + 1.5 * height;
    });
    return { enclosed, limit: Math.max(1.45 * box.h, box.h + 3 * height) };
  }
  if (box.w > 7 * height && box.w <= 15 * height && box.w > box.h) {
    const contained = near.filter((index) => {
      const neighbor = compact.get(index)!.box;
      return box.overlapY(neighbor) >= -1.1 * height &&
        box.minX - height <= neighbor.minX && neighbor.maxX <= box.maxX + height;
    });
    const above = contained.filter((index) => compact.get(index)!.box.cy < box.minY);
    const below = contained.filter((index) => compact.get(index)!.box.cy > box.maxY);
    if (above.length && below.length) return { enclosed: [...above, ...below], limit: 8 * height };
  }
  return { enclosed: [], limit: 0 };
}

function attachStructural(
  strokes: readonly ClusterStroke[], boxes: readonly Box[], colors: readonly InkColor[],
  structural: ReadonlySet<number>, groups: Groups, scale: Scale,
): void {
  if (!structural.size) return;
  const { height, padX, padY } = scale;
  const compact = new Map(Array.from(groups.components).filter(([, component]) =>
    component.members.every((index) => !structural.has(index))));
  const index = componentIndex(compact);
  const { paired, panels } = enclosePairedBoundaries(strokes, boxes, colors, structural, groups, height);
  const standalone = new Map<InkColor, number[]>();
  const foreign: Attachment[] = [];
  const ordered = [...structural].sort((a, b) => boxes[b].h - boxes[a].h || boxes[b].w - boxes[a].w || a - b);
  for (const stroke of ordered) {
    if (paired.has(stroke) || groups.root(stroke) !== stroke) continue;
    const box = boxes[stroke];
    const near = index.search(box.expand(padX, 1.1 * height)).map(({ index }) => index);
    const sameColor = near.filter((i) => groups.get(i).color === colors[stroke]);
    const { enclosed, limit } = structuralCandidates(box, sameColor, compact, scale);
    if (enclosed.length && enclosed.reduce((area, i) => area.union(groups.get(i).box), box).h <= limit) {
      for (const i of enclosed) groups.join(stroke, i);
      continue;
    }

    const options: Attachment[] = [];
    for (const host of near) {
      const { box: neighbor, color } = compact.get(host)!;
      const ox = box.overlapX(neighbor);
      const oy = box.overlapY(neighbor);
      if (ox < -padX || oy < -padY || (box.w > 7 * height && box.w > box.h && ox <= 0)) continue;
      const overlap = Math.max(0, box.w > box.h ? ox : oy);
      const distance = Math.max(0, -ox) / padX + 2.5 * Math.max(0, -oy) / height;
      options.push({
        guest: stroke, host,
        score: [Number(color !== colors[stroke]), distance, -overlap, Math.abs(box.cy - neighbor.cy)],
      });
    }
    const best = options.sort(compareAttachments)[0];
    if (!best) {
      const members = standalone.get(colors[stroke]);
      if (members) members.push(stroke);
      else standalone.set(colors[stroke], [stroke]);
    } else if (groups.get(best.host).color === colors[stroke]) {
      groups.join(best.host, stroke);
    } else {
      foreign.push(best);
    }
  }

  for (const indices of standalone.values()) {
    for (const [root, ...members] of connectedComponents(indices, boxes, padX, padY)) {
      for (const member of members) groups.join(root, member);
    }
  }
  attachBestForeign(groups, foreign);
  attachPanelNeighbors(panels, groups, scale);
  attachPanelNeighbors(panels, groups, scale);
}

function facingRelation(
  members: readonly number[], boxes: readonly Box[], range: Box, midline: number, height: number,
): boolean {
  const facing = members.map((index) => boxes[index]).filter((box) => range.overlapX(box) >= 0 && range.overlapY(box) >= 0);
  if (facing.some((box) => Math.abs(box.cy - midline) <= 0.55 * height && (
    (box.w >= 0.35 * height && box.w <= 2.8 * height && box.h <= 0.55 * height && box.w >= 1.5 * box.h) ||
    Math.max(box.w, box.h) <= 0.30 * height
  ))) return true;
  if (!facing.length || facing.length > 4) return false;
  const symbol = facing.slice(1).reduce((extent, box) => extent.union(box), facing[0]);
  return Math.abs(symbol.cy - midline) <= 0.45 * height && symbol.w <= 2.8 * height
    && symbol.h <= 1.2 * height && symbol.w >= 1.4 * symbol.h;
}

function joinRelations(
  groups: Groups, boxes: readonly Box[], colors: readonly InkColor[], structural: ReadonlySet<number>, height: number,
): void {
  const snapshot = new Map(groups.components);
  const layout = componentIndex(snapshot);
  const reach = 2.8 * height;
  const edgeWidth = 1.8 * height;
  for (const [left, a] of snapshot) {
    const search = new Box(a.box.maxX, a.box.minY - 0.70 * height, a.box.maxX + reach, a.box.maxY + 0.70 * height);
    for (const { index: right } of layout.search(search)) {
      const b = snapshot.get(right)!;
      if (groups.root(left) === groups.root(right) || a.color !== b.color || b.box.minX < a.box.maxX) continue;
      if (a.box.overlapY(b.box) <= 0 && Math.abs(a.box.cy - b.box.cy) > 0.70 * height) continue;
      if (Math.max(a.box.h, b.box.h) > Math.max(3 * height, 1.75 * Math.min(a.box.h, b.box.h))) continue;
      const midline = (a.box.cy + b.box.cy) / 2;
      const minY = midline - 0.80 * height;
      const maxY = midline + 0.80 * height;
      const aEdge = new Box(a.box.maxX - edgeWidth, minY, a.box.maxX, maxY);
      const bEdge = new Box(b.box.minX, minY, b.box.minX + edgeWidth, maxY);
      const facingInk = (component: Component) => component.members.filter(
        (index) => colors[index] === component.color && !structural.has(index),
      );
      if (facingRelation(facingInk(a), boxes, aEdge, midline, height) ||
          facingRelation(facingInk(b), boxes, bEdge, midline, height)) groups.join(left, right);
    }
  }
}

function minTimeGap(a: readonly number[], b: readonly number[]): number {
  let minGap = Infinity;
  let left = 0;
  let right = 0;
  while (left < a.length && right < b.length) {
    const gap = a[left] - b[right];
    minGap = Math.min(minGap, Math.abs(gap));
    if (gap === 0) break;
    if (gap < 0) left += 1;
    else right += 1;
  }
  return minGap;
}

function absorbOrphans(groups: Groups, strokes: readonly ClusterStroke[], colors: readonly InkColor[], { height, padX }: Scale): void {
  const snapshot = new Map(groups.components);
  const layout = componentIndex(snapshot);
  const small = new Set<number>();
  const times = new Map<number, number[]>();
  for (const [index, { color, box, members }] of snapshot) {
    const extent = Math.max(box.w, box.h);
    if ((members.length <= 3 && extent <= 3.5 * height) || (members.length <= 2 && extent <= 4 * height)) small.add(index);
    times.set(index, members.flatMap((member) => {
      const { createdAt } = strokes[member];
      return colors[member] === color && typeof createdAt === 'number' && Number.isFinite(createdAt) ? [createdAt] : [];
    }).sort((a, b) => a - b));
  }

  const transfers: Attachment[] = [];
  for (const guest of small) {
    const a = snapshot.get(guest)!;
    const candidates: Attachment[] = [];
    for (const { index: host } of layout.search(a.box.expand(4.2 * height, 1.8 * height))) {
      if (host === guest) continue;
      const b = snapshot.get(host)!;
      const ox = a.box.overlapX(b.box);
      const oy = a.box.overlapY(b.box);
      const dx = Math.max(0, -ox);
      const dy = Math.max(0, -oy);
      const gap = minTimeGap(times.get(guest)!, times.get(host)!);
      const horizontal = (oy > 0 || dy <= 0.70 * height) && dx <= (gap <= 20_000 ? 4.2 : 3.2) * height;
      const vertical = (ox > 0 || dx <= 0.80 * height) && dy <= (gap <= 15_000 ? 1.8 : 1.3) * height;
      if (!horizontal && !vertical) continue;
      const distance = (dx / padX + 2.5 * dy / height) * (gap <= 15_000 ? 0.75 : 1);
      candidates.push({ guest, host, score: [Number(a.color !== b.color), Number(small.has(host)), distance, gap] });
    }
    const best = candidates.sort(compareAttachments)[0];
    if (best) transfers.push(best);
  }

  const foreign: Attachment[] = [];
  for (const transfer of transfers) {
    const { guest, host } = transfer;
    if (snapshot.get(guest)!.color === snapshot.get(host)!.color) groups.join(host, guest);
    else foreign.push(transfer);
  }
  // Same-color transfers can have their own host. Only still-isolated guests may move across colors.
  attachBestForeign(groups, foreign.filter(({ guest }) =>
    groups.root(guest) === guest && groups.get(guest).members.length === snapshot.get(guest)!.members.length));
}

interface DensitySpan {
  start: number;
  end: number;
  ink: number;
  bars: number;
}

function densityProfile(members: readonly number[], boxes: readonly Box[], structural: ReadonlySet<number>,
  bounds: Box, height: number): DensitySpan[] {
  const deltas = new Map<number, { ink: number; bars: number }>();
  const add = (position: number, ink: number, bars: number) => {
    const delta = deltas.get(position) ?? { ink: 0, bars: 0 };
    deltas.set(position, { ink: delta.ink + ink, bars: delta.bars + bars });
  };
  add(Math.floor(bounds.minY), 0, 0);
  add(Math.ceil(bounds.maxY) + 1, 0, 0);
  for (const index of members) {
    const box = boxes[index];
    if (!structural.has(index)) {
      add(Math.floor(box.minY + 0.05 * box.h), 1, 0);
      add(Math.floor(box.maxY - 0.05 * box.h) + 1, -1, 0);
    } else if (box.h > 3.5 * height && box.h >= box.w) {
      add(Math.floor(box.minY + 0.30 * height) + 1, 0, 1);
      add(Math.ceil(box.maxY - 0.30 * height), 0, -1);
    }
  }
  // Sweep changes in density so memory does not scale with canvas coordinates.
  const positions = Array.from(deltas.keys()).sort((a, b) => a - b);
  let ink = 0;
  let bars = 0;
  return positions.slice(0, -1).map((start, index) => {
    const delta = deltas.get(start)!;
    ink += delta.ink;
    bars += delta.bars;
    return { start, end: positions[index + 1], ink, bars };
  });
}

function splitWhitespace(members: number[], boxes: readonly Box[], structural: ReadonlySet<number>, height: number): number[][] {
  const bounds = boundingBox(members, boxes);
  if (!((bounds.h > 14 * height && members.length > 120) || (bounds.h > 16 * height && members.length > 90))) {
    return [members];
  }
  const spans = densityProfile(members, boxes, structural, bounds, height);
  const peak = spans.reduce((max, { ink }) => Math.max(max, ink), 0);
  if (!peak) return [members];
  const valleys: { start: number; end: number; total: number }[] = [];
  for (const { start, end, ink, bars } of spans) {
    if (ink > 0.05 * peak || bars !== 0) continue;
    const total = ink * (end - start);
    const previous = valleys[valleys.length - 1];
    if (previous?.end === start) {
      previous.end = end;
      previous.total += total;
    } else valleys.push({ start, end, total });
  }
  const candidates = valleys.map(({ start, end, total }) => ({
    cut: (start + end - 1) / 2, width: end - start, density: total / (end - start),
  })).filter(({ width }) => width >= 0.25 * height)
    .sort((a, b) => a.density - b.density || b.width - a.width || a.cut - b.cut);

  for (const { cut } of candidates) {
    const upper: number[] = [];
    const lower: number[] = [];
    for (const index of members) (boxes[index].cy < cut ? upper : lower).push(index);
    if (upper.length < 4 || lower.length < 4 ||
        Math.min(boundingBox(upper, boxes).h, boundingBox(lower, boxes).h) < 1.5 * height) continue;
    return [...splitWhitespace(upper, boxes, structural, height), ...splitWhitespace(lower, boxes, structural, height)];
  }
  return [members];
}

function adaptiveComponents(strokes: readonly ClusterStroke[], boxes: readonly Box[]): number[][] {
  const scale = estimateScale(boxes);
  const colors = strokes.map(({ brush }) => normalizeInkColor(brush?.color));
  const compact = new Map<InkColor, number[]>();
  const structural = new Set<number>();
  boxes.forEach((box, index) => {
    if (isStructural(box, scale.height)) structural.add(index);
    else {
      const color = colors[index];
      const indices = compact.get(color);
      if (indices) indices.push(index);
      else compact.set(color, [index]);
    }
  });
  const components = Array.from(compact.values())
    .flatMap((indices) => connectedComponents(indices, boxes, scale.padX, scale.padY));
  // Keep structural singletons out of the initial compact-only attachment pass.
  const compactGroups = new Groups(components, boxes, colors);
  attachCompactColors(compactGroups, scale);
  // Carry the compact pass's host colors and host geometry into the structural pass.
  const mixedGroups = new Groups([], boxes, colors);
  for (const component of compactGroups.components.values()) {
    const { members } = component;
    const root = members[0];
    mixedGroups.addComponent(root, { ...component, members: [...members] });
  }
  for (const index of structural) mixedGroups.addComponent(index, { members: [index], color: colors[index], box: boxes[index] });
  const finalGroups = mixedGroups;
  attachStructural(strokes, boxes, colors, structural, finalGroups, scale);
  joinRelations(finalGroups, boxes, colors, structural, scale.height);
  absorbOrphans(finalGroups, strokes, colors, scale);
  return Array.from(finalGroups.components.values()).flatMap(({ members }) =>
    splitWhitespace(members, boxes, structural, scale.height));
}

/** Assigns target-local components in input order, preserving existing stroke references where possible. */
export function assignDirtyClusters<T extends ClusterInput>(strokes: readonly T[], proximityThreshold = 32): T[] {
  const targets = new Map<CanvasTargetId, number[]>();
  strokes.forEach(({ targetId }, index) => {
    const indices = targets.get(targetId);
    if (indices) indices.push(index);
    else targets.set(targetId, [index]);
  });
  const padding = Number.isFinite(proximityThreshold) ? Math.max(0, proximityThreshold) : 0;
  const components: { first: number; members: number[] }[] = [];
  for (const indices of targets.values()) {
    const targetStrokes = indices.map((index) => strokes[index]);
    const boxes = targetStrokes.map(({ bbox }) => new Box(bbox.minX, bbox.minY, bbox.maxX, bbox.maxY));
    const groups = proximityThreshold === 32
      ? adaptiveComponents(targetStrokes, boxes)
      : connectedComponents(indices.map((_, index) => index), boxes, padding, padding);
    for (const group of groups) {
      const members = group.map((index) => indices[index]);
      const first = members.reduce((min, index) => Math.min(min, index));
      components.push({ first, members });
    }
  }
  const assignments: string[] = [];
  components.sort((a, b) => a.first - b.first).forEach(({ members }, index) => {
    const clusterId = `C${index + 1}`;
    for (const member of members) assignments[member] = clusterId;
  });
  return strokes.map((stroke, index) => {
    const clusterId = assignments[index];
    return stroke.cluster_id === clusterId ? stroke : { ...stroke, cluster_id: clusterId };
  });
}
