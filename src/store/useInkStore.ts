import { create } from 'zustand';
import { clearChunkStoreEngineRegistrations, enqueueChunkTargetOperation, flushChunkTargetOperations, getChunkStoreEngineForTarget, type ClientChunkStoreEngine } from '../boardStore/chunkClientBridge';
import { applyStrokeBrushPatch, strokeBounds, type Matrix, type Point } from '../canvas/geometry';
import { defaultStylusButtonActions } from '../canvas/stylusButtons';
import { suiteConfig } from '../config/suiteConfig';
import { healTauriServerUrl } from '../config/tauriOrigin';
import { inkDb, personalInkDb } from '../db/inkDb';
import { accountCacheBlocked, filterAccountDocuments, filterAccountFolders, invalidateAccountWork, isAccountRecordVisible } from '../db/accountSessionGuard';
import { withIdbQuotaRetry } from '../db/idbQuotaGuard';
import { readWorkspaceContent, workspaceContainsTarget, workspaceContentScope, type WorkspaceContentScope } from '../db/workspaceContent';
import { enqueueLegacyStrokeIdsForCleanup } from '../db/legacyStrokeCleanup';
import { compactPointArraysEqual, compactStroke, createStrokeInterner, estimateStrokeHeapBytes, toPlainStroke } from '../engine/compactStrokeStore';
import { loadPersonalGlyphBank } from '../engine/personalGlyphBank';
import { hasLegacyTranscriptionStrokeIds, sanitizeInkTranscription, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import {
  computePointsBBox, createEraserSegmentIndex, sliceStrokeByEraserBatch, StrokeSpatialIndex,
  type EraserSegmentIndex,
} from '../engine/spatialIndex';
import { clampMarginPx } from '../pdf/margin';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { pageFrameBitmapKey, previewBitmapCache } from '../pdf/previewBitmapCache';
import { canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import { strokeGeometryCache } from '../canvas/strokeGeometryCache';
import { releaseRasterStrokes } from '../workers/inkRasterClient';
import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';
import { multiWindowSync } from '../sync/multiWindowSync';
import { revertBatch } from '../sync/aclClient';
import { coalesceSyncOperation, createSyncOperation, createSyncPatchOperation, documentIdForTarget, setActiveSyncAccountResolver, type SyncOperation } from '../sync/syncClient';
import { readEntitySyncTimestamps, syncEntityKey } from '../sync/entitySyncTimestamps';
import { isStrokeMetadataOnlyUpdate, strokeMetadataPatchValue } from '../sync/strokeMetadataPatch';
import { putCoalescedSyncOps } from '../sync/pendingSyncOps';
import { defaultReadingState, defaultWorkspaceSettings, initialLibrary, type LibraryState } from './libraryState';
import { canEditWorkspaceContent, useCollabStore } from './collabStore';
import { resolveFocusedContext } from './focusedContext';
import { applyWorkspaceStructureSnapshot, flushLibrary, refreshLibraryFromMultiWindow, updateCanvasSettings, updateDocument, updateDocumentPaper,
  type WorkspaceChildTrashEdit, type WorkspaceStructureSnapshot } from './library';
import { clipLinkId, createClipSpatialLink, createDocRefSpatialLink, docRefLinkId, getSpatialLinksForTarget, hasSpatialLinkReferences, indexSpatialLinks, isDocRefSpatialLink,
  linksForTarget, reconcileSpatialLinksAfterTargetEdit,
  type SpatialAnchorTransform } from './spatialLinks';
import { spatialAnchorSelectionId } from '../canvas/selection';
import { DOC_REF_SIZES, normalizeDocRefCard } from './docRefCards';
import { nextEntityUpdatedAt } from './entityTimestamps';
import { normalizePageFrame } from './pageFrames';
import { invalidateAnchorPreviewCache } from './spatialLinkPreview';
import { extractInlineImageToBlob } from '../sync/clipBlobStorage';
import { isPopoutBatchCommitted, markPopoutBatchCommitted, readPopoutInkCheckpoint, writePopoutInkCheckpoint,
  type CheckpointBatch, type PopoutInkCheckpoint } from './popoutInkCheckpoint';
import { listWorkspaceSnapshots, previewWorkspaceSnapshot, recordWorkspaceEditForAutoSnapshot, scheduleWorkspaceDiskSnapshotSync } from './timeMachine';
import { adaptToolWheelForCanvasOnly, applyToolSetToWheel, buildToolWheelFromStore, BUILT_IN_TOOL_SETS,
  cloneToolWheel, defaultBrushes, DEFAULT_ERASER, DEFAULT_LASER_CONFIG, DEFAULT_SHAPE_CONFIG, DEFAULT_WHEEL_SLOTS,
  LAST_ACTIVE_TOOL_WHEEL_KEY, wheelSlotTool, type WheelSlotInput } from './toolSets';
import { extractShortLabel, isDocumentResource, resolveStudyWorkspace } from './workspaceModel';
import { autoLayerIdForBrush, autoLayerIdForStroke, brushLayerKeys, createDefaultLayers, ensureAutoLayer, isWritableLayer, normalizeLayerOpacity,
  normalizeLayers, resolveImageLayerId, resolveManualLayer, resolveNoteLayerId, resolveStrokeLayerId } from './layers';
import type {
  BrushKind,
  BrushPreset,
  BBox,
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  DocRefCard,
  EngineeringSubMode,
  EraserMode,
  InkPreferences,
  InkDocument,
  InkSelection,
  InkTranscription,
  InkTool,
  LaserToolConfig,
  LayerId,
  LayerMeta,
  LayerMode,
  MarkdownNote,
  PaperConfig,
  PdfClipCard,
  PenBoxDock,
  PenBoxStyle,
  ScratchpadScope,
  ShapeToolConfig,
  Stroke,
  StylusSettings,
  ThemeSettings,
  UiScalePercent,
  VirtualPdfPage,
  WorkspaceMode,
  WheelPosition,
  WheelSlotConfig,
  WorkspaceSettings,
  LinkingDraft,
  NavHistoryEntry,
  RemoteSessionState,
  SpatialAnchor,
  SpatialLink,
  TimeMachinePreviewState,
  ToolSet,
  WorkspaceSnapshotEntry,
  WorkspaceToolWheel,
} from '../types/ink';

export { DEFAULT_WHEEL_SLOTS } from './toolSets';

type ByTarget<T> = Record<CanvasTargetId, T[]>;
type EraseReplacements = ReadonlyMap<Stroke, readonly Stroke[]>;
type TargetRows = { id: string; targetId: CanvasTargetId; createdAt: number };

export interface ErasePreviewChange {
  original: Stroke;
  previous: readonly Stroke[];
  current: readonly Stroke[];
  removed: readonly Stroke[];
  inserted: readonly Stroke[];
}

type ErasePreviewListener = (changes: readonly ErasePreviewChange[]) => void;

interface PendingEraseChange {
  previous: Stroke[] | undefined;
  removed: Set<Stroke>;
  inserted: Set<Stroke>;
}

interface CachedStrokeIndex {
  source: Stroke[] | undefined;
  index: StrokeSpatialIndex;
}

interface EraseSession {
  source: Stroke[] | undefined;
  index: StrokeSpatialIndex;
  chunk?: ClientChunkStoreEngine;
  chunkEditedIds?: Set<string>;
  finishing?: boolean;
  cancelled?: boolean;
  owners: WeakMap<Stroke, Stroke>;
  replacements: Map<Stroke, Stroke[]>;
  removedOriginals?: Set<Stroke>;
  pending: Map<Stroke, PendingEraseChange>;
  frame?: number;
}

export function strokesWithErasePreview(strokes: Stroke[], replacements?: EraseReplacements): Stroke[] {
  return replacements?.size ? strokes.flatMap((stroke) => replacements.get(stroke) ?? [stroke]) : strokes;
}

interface InkCollections {
  strokesByTarget: ByTarget<Stroke>;
  notesByTarget: ByTarget<MarkdownNote>;
  clipsByTarget: ByTarget<PdfClipCard>;
  docRefsByTarget: ByTarget<DocRefCard>;
  pageFramesByTarget: ByTarget<CanvasPageFrame>;
  imagesByTarget: ByTarget<CanvasImage>;
}

type InkCollection = keyof InkCollections;
export type InkTargetChanges = Partial<Record<InkCollection, ReadonlySet<CanvasTargetId>>>;
type InkEntity<K extends InkCollection> = InkCollections[K][CanvasTargetId][number];
type VersionedEntity = InkEntity<InkCollection> | SpatialLink;
type RemoteWorkspaceRows = {
  strokes: Stroke; notes: MarkdownNote; clips: PdfClipCard; images: CanvasImage;
  docRefs: DocRefCard; pageFrames: CanvasPageFrame; spatialLinks: SpatialLink;
};
type RemoteWorkspaceBatch = {
  [K in keyof RemoteWorkspaceRows]: {
    collection: K; puts?: RemoteWorkspaceRows[K][]; deleteIds?: string[]; documentIds?: ReadonlySet<string>;
  };
}[keyof RemoteWorkspaceRows];

interface Positioned<T> {
  entity: T;
  index: number;
}

export interface LocalTranscriptionUpdate {
  strokes: readonly Stroke[];
  transcription: InkTranscription;
}

type TargetEdit<K extends InkCollection = InkCollection> = {
  [Name in K]: {
    collection: Name;
    targetId?: CanvasTargetId;
    removed: Positioned<InkEntity<Name>>[];
    inserted: Positioned<InkEntity<Name>>[];
  };
}[K];

type SpatialLinkEdit = {
  collection: 'spatialLinks';
  targetId?: CanvasTargetId;
  removed: Positioned<SpatialLink>[];
  inserted: Positioned<SpatialLink>[];
};
type LayerSnapshot = Pick<InkDocument, 'layers' | 'layerMode' | 'activeLayerId'>;
type LayerDeltaAdded = { layer: LayerMeta; index: number };
type LayerDeltaRemoved = { layer: LayerMeta; index: number };
type LayerDeltaPatched = { id: LayerId; before: LayerMeta; after: LayerMeta };
type LayerDeltaReordered = { id: LayerId; fromIndex: number; toIndex: number };
type LayerStateEdit = {
  collection: 'layers';
  docId: string | null;
  added: LayerDeltaAdded[];
  removed: LayerDeltaRemoved[];
  patched: LayerDeltaPatched[];
  reordered?: LayerDeltaReordered;
  layerMode?: { before: InkDocument['layerMode']; after: InkDocument['layerMode'] };
  activeLayerId?: { before: InkDocument['activeLayerId']; after: InkDocument['activeLayerId'] };
  affectedLayerIds: LayerId[];
  coalesceKey?: string;
  timestamp?: number;
};
type ToolSnapshot = Pick<InkStore, 'activeTool' | 'activeBrushPreset' | 'activeWheelSlotIndex'>;
type SelectionStateEdit = {
  collection: 'selection';
  targetId: CanvasTargetId;
  beforeIds: string[];
  afterIds: string[];
  beforeTool?: ToolSnapshot;
  afterTool?: ToolSnapshot;
};
type WorkspaceStructureEdit = {
  collection: 'workspace';
  workspaceId: string;
  before: WorkspaceStructureSnapshot;
  after: WorkspaceStructureSnapshot;
  childTrash?: WorkspaceChildTrashEdit;
};
type PdfPagesSnapshot = {
  virtualPages: VirtualPdfPage[];
  hiddenPages: number[];
};
type PdfPagesStateEdit = {
  collection: 'pdfPages';
  docId: string;
  before: PdfPagesSnapshot;
  after: PdfPagesSnapshot;
};
type TargetBatchEdit = TargetEdit | SpatialLinkEdit | LayerStateEdit | SelectionStateEdit | WorkspaceStructureEdit | PdfPagesStateEdit;

function pdfPagesSnapshot(originalCount: number, pages: Partial<PdfPagesSnapshot>): PdfPagesSnapshot {
  const virtualPages = (pages.virtualPages ?? []).map((page) => page.paperConfig
    ? { ...page, paperConfig: { ...page.paperConfig } } : { ...page });
  const hiddenPages = [...new Set((pages.hiddenPages ?? []).filter((id) => Number.isSafeInteger(id) && id >= 1 && id <= originalCount))];
  hiddenPages.sort((a, b) => a - b);
  return { virtualPages, hiddenPages };
}

const inkCollections = ['strokesByTarget', 'notesByTarget', 'clipsByTarget', 'docRefsByTarget', 'pageFramesByTarget', 'imagesByTarget'] as const;
const syncRowCollections = {
  strokes: 'strokesByTarget', notes: 'notesByTarget', clips: 'clipsByTarget', docRefs: 'docRefsByTarget',
  pageFrames: 'pageFramesByTarget', images: 'imagesByTarget', spatialLinks: 'spatialLinks',
} as const;

function editTarget(edit: TargetBatchEdit): CanvasTargetId | undefined {
  return 'targetId' in edit ? edit.targetId : undefined;
}

type PendingEntities = {
  [K in InkCollection]: Map<string, InkEntity<K> | null>;
} & {
  spatialLinks: Map<string, SpatialLink | null>;
  toolSets: Map<string, ToolSet | null>;
};

type NotePatch = Partial<Omit<MarkdownNote, 'id' | 'targetId' | 'createdAt' | 'updatedAt'>>;
type ClipPatch = Partial<Omit<PdfClipCard, 'id' | 'targetId' | 'createdAt' | 'updatedAt'>>;
type DocRefPatch = Partial<Omit<DocRefCard, 'id' | 'targetId' | 'docId' | 'createdAt' | 'updatedAt'>>;
type PageFramePatch = Partial<Omit<CanvasPageFrame, 'id' | 'targetId' | 'createdAt' | 'updatedAt'>>;

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameValue(value, b[index]));
  }
  const aProto = Object.getPrototypeOf(a);
  const bProto = Object.getPrototypeOf(b);
  if (aProto !== Object.prototype && aProto !== null || bProto !== Object.prototype && bProto !== null) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  return aKeys.every((key) => Object.hasOwn(bRecord, key) && sameValue(aRecord[key], bRecord[key]));
}

function sameEntity<T extends { id: string }>(a: T | undefined, b: T | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if ('points' in a || 'points' in b) {
    if (!('points' in a) || !('points' in b)) return false;
    const left = a as T & Stroke;
    const right = b as T & Stroke;
    if (left.id !== right.id || left.targetId !== right.targetId || left.layerId !== right.layerId
      || left.authorUserId !== right.authorUserId || left.authorName !== right.authorName || left.via !== right.via || left.batchId !== right.batchId
      || left.updatedAt !== right.updatedAt || left.createdAt !== right.createdAt || left.dirty !== right.dirty
      || left.cluster_id !== right.cluster_id || left.pointerType !== right.pointerType
      || left.pressureGamma !== right.pressureGamma || !sameValue(left.bbox, right.bbox)
      || !sameValue(left.brush, right.brush) || left.points.length !== right.points.length) return false;
    if (!compactPointArraysEqual(left.points, right.points)) return false;
    const x = left.transcription;
    const y = right.transcription;
    if (x !== y && (!x || !y || x.clusterId !== y.clusterId || x.text !== y.text || x.latex !== y.latex
      || x.source !== y.source || x.updatedAt !== y.updatedAt || x.strokeCount !== y.strokeCount
      || x.strokeHash !== y.strokeHash || x.geometryHash !== y.geometryHash || !sameValue(x.bbox, y.bbox))) return false;
    return sameValue(left.snappedShape, right.snappedShape) && sameValue(left.rulerSnap, right.rulerSnap)
      && sameValue(left.shape, right.shape);
  }
  return sameValue(a, b);
}

interface AiBatch {
  batchId: string;
  documentId: string;
  count: number;
  timestamp: number;
}

type AiBatchUndo = { status: 'pending' } | { status: 'success' | 'error'; message: string };

export interface InkStore extends InkPreferences, InkCollections, LibraryState {
  wheelSlots: WheelSlotConfig[];
  activeWheelSlotIndex: number;
  shapeConfig: ShapeToolConfig;
  laserConfig: LaserToolConfig;
  activeColor: string;
  activeSize: number;
  activeOpacity: number;
  engineeringSubMode: EngineeringSubMode;
  eraserMode: EraserMode;
  activePdfName: string | null;
  activePdfDocId: string | null;
  scratchpadPinnedPageId: number | null;
  pdfPageCount: number;
  pdfCurrentPage: number;
  /** `docId` scopes the jump to one PDF pane when several are visible in a study workspace. */
  pdfJumpRequest: { page: number; nonce: number; bbox?: BBox; docId?: string; paneId?: string } | null;
  clipMode: boolean;
  /** Current gesture replacements for direct reads. Renderers use the frame subscription. */
  erasePreviewByTarget: Partial<Record<CanvasTargetId, EraseReplacements>>;
  undoByTarget: ByTarget<TargetBatchEdit[]>;
  redoByTarget: ByTarget<TargetBatchEdit[]>;
  workspaceUndoById: Record<string, TargetBatchEdit[][]>;
  workspaceRedoById: Record<string, TargetBatchEdit[][]>;
  selectionByTarget: Partial<Record<CanvasTargetId, string[]>>;
  hiddenAuthorIds: string[];
  highlightedAuthorId: string | null;
  protectOwnerLayer: boolean;
  allowForkExport: boolean;
  isSharedWorkspace: boolean;
  workspaceOwnerUserId: string | null;
  hydrated: boolean;
  /** Oldest first. The most recently opened workspace is at the end. */
  hydratedWorkspaceIds: string[];
  hydratingWorkspaceIds: string[];
  persistenceError: string | null;
  layerNotice: {
    targetId: CanvasTargetId;
    text: string;
    docId?: string | null;
    layerId?: LayerId;
    layerName?: string;
    locked?: boolean;
    visible?: boolean;
    recoverable?: boolean;
  } | null;
  spatialLinks: SpatialLink[];
  linkingDraft: LinkingDraft | null;
  reboxingLink: { linkId: string; side: 'from' | 'to'; targetId: CanvasTargetId } | null;
  pdfLinkMode: 'clip' | 'link';
  navHistory: NavHistoryEntry[];
  toolSets: ToolSet[];
  activeToolSetId?: string;
  lastActiveToolWheel: WorkspaceToolWheel | null;
  lastToolWheelBeforePreset: WorkspaceToolWheel | null;
  timeMachineOpen: boolean;
  timeMachinePreview: TimeMachinePreviewState | null;
  workspaceSnapshots: WorkspaceSnapshotEntry[];
  userHasNavigatedLocally: boolean;
  localLastInteractionAt: number;
  pendingRemoteHandoff: RemoteSessionState | null;
  recentAiBatch: (AiBatch & { undo?: AiBatchUndo }) | null;

  addSpatialLink(link: SpatialLink, options?: { recordHistory?: boolean }): void;
  addResourceCard(card: CanvasImage | MarkdownNote, link: SpatialLink): boolean;
  updateSpatialLink(id: string, patch: Partial<Omit<SpatialLink, 'id' | 'workspaceId' | 'createdAt' | 'updatedAt'>>): void;
  deleteSpatialLink(id: string): void;
  updateSpatialAnchorOffset(linkId: string, side: 'from' | 'to', offset?: SpatialAnchor['badgeOffset']): void;
  renameSpatialLink(linkId: string, label: string): void;
  updateSpatialAnchorRegion(linkId: string, side: 'from' | 'to', bbox: BBox, elementIds?: string[]): void;
  transformSpatialAnchorsForTarget(targetId: CanvasTargetId, linkTransforms: SpatialAnchorTransform[]): void;
  startSpatialLinkRebox(reboxingLink: NonNullable<InkStore['reboxingLink']>): void;
  cancelSpatialLinkRebox(): void;
  commitSpatialLinkRebox(targetId: CanvasTargetId, bbox: BBox): boolean;
  setPdfLinkMode(mode: 'clip' | 'link'): void;
  startLinkingDraft(draft: LinkingDraft): void;
  cancelLinkingDraft(): void;
  completeLinkingDraft(target: SpatialAnchor, label?: string): SpatialLink | null;
  pushNavHistory(entry: NavHistoryEntry): void;
  popNavHistory(): NavHistoryEntry | undefined;
  clearNavHistory(): void;
  loadWorkspaceToolWheel(wheel: WorkspaceToolWheel): void;
  applyToolSet(id: string, options?: { applySuggestedPaper?: boolean }): void;
  undoLastToolSet(): void;
  saveCurrentAsToolSet(name: string): ToolSet | undefined;
  renameToolSet(id: string, name: string): void;
  deleteToolSet(id: string): void;
  setTimeMachineOpen(open: boolean, options?: { keepPreview?: boolean }): void;
  enterTimeMachinePreview(snapshot: WorkspaceSnapshotEntry): Promise<void>;
  toggleTimeMachineDiff(): void;
  exitTimeMachinePreview(): void;
  refreshWorkspaceSnapshots(workspaceId: string): Promise<WorkspaceSnapshotEntry[]>;
  markLocalNavigation(): void;
  setPendingRemoteHandoff(remote: RemoteSessionState | null): void;
  dismissPendingRemoteHandoff(): void;
  recordAiBatch(batch: AiBatch): void;
  dismissAiBatch(): void;
  undoAiBatch(): Promise<void>;

  setWorkspaceMode(mode: WorkspaceMode): void;
  toggleWorkspaceSidebar(): void;
  setWorkspaceSidebarWidth(width: number): void;
  setZenMode(enabled: boolean): void;
  toggleZenMode(): void;
  setActiveTool(tool: InkTool): void;
  setActiveBrushPreset(preset: BrushPreset | string): void;
  setBrushSlots(slots: BrushPreset[]): void;
  updateBrushSlot(id: string, patch: Partial<Omit<BrushPreset, 'id'>>): void;
  setActiveColor(color: string): void;
  selectQuickInkSlot(index: number): void;
  setActiveSize(size: number): void;
  setActiveOpacity(opacity: number): void;
  setEngineeringSubMode(mode: EngineeringSubMode): void;
  setEraserMode(mode: EraserMode): void;
  setBoardPaper(patch: Partial<PaperConfig>): void;
  setScratchpadPaper(patch: Partial<PaperConfig>): void;
  setSyncScratchpadPaper(sync: boolean): void;
  setActivePdf(name: string | null, docId: string | null, pageCount?: number): void;
  updatePdfPages(docId: string, next: Partial<PdfPagesSnapshot>): boolean;
  setPdfPageCount(pageCount: number): void;
  setPdfCurrentPage(page: number): void;
  setPdfMarginPx(margin: number): void;
  requestPdfJump(page: number, bbox?: BBox, docId?: string, paneId?: string): void;
  clearPdfJumpRequest(nonce?: number): void;
  setClipMode(enabled: boolean): void;
  setScratchpadOpen(open: boolean): void;
  setScratchpadScope(scope: ScratchpadScope): void;
  setScratchpadPinnedPageId(pageId: number | null): void;
  setSelectionLockStrokeWidth(locked: boolean): void;
  setSelectionColors(colors: string[]): void;
  toggleLayerVisibility(id: LayerId, docId?: string): void;
  toggleAuthorVisibility(authorKey: string): void;
  resetAuthorFilter(): void;
  setHighlightedAuthorId(id: string | null): void;
  setCollaborationPolicy(policy: Partial<Pick<InkStore, 'protectOwnerLayer' | 'allowForkExport' | 'isSharedWorkspace' | 'workspaceOwnerUserId'>>): void;
  setLayerVisibility(id: LayerId, visible: boolean, docId?: string): void;
  setLayerLocked(id: LayerId, locked: boolean, docId?: string): void;
  restoreLayerWritable(id: LayerId, docId?: string | null): boolean;
  setLayerOpacity(id: LayerId, opacity: number, docId?: string): void;
  setLayerMode(mode: LayerMode, docId?: string): void;
  selectLayer(id: LayerId, docId?: string): void;
  createLayer(docId?: string): LayerId;
  createPrivateDraftLayer(docId?: string): LayerId;
  renameLayer(id: LayerId, name: string, docId?: string): void;
  reorderLayer(id: LayerId, destination: LayerId, docId?: string): void;
  deleteLayer(id: LayerId, docId?: string): void;
  getCreationLayer(targetId: CanvasTargetId, autoId: LayerId, explicitId?: LayerId): LayerId | null;
  setStylusSettings(patch: Partial<StylusSettings>): void;
  setMagneticSnapEnabled(enabled: boolean): void;
  setThemeSettings(patch: Partial<ThemeSettings>): void;
  setPenBoxDock(dock: PenBoxDock): void;
  setPenBoxStyle(style: PenBoxStyle): void;
  dismissWheelGuide(): void;
  setWheelPosition(position: WheelPosition | null): void;
  activateWheelSlot(index: number): void;
  setWheelSlot(index: number, slot: WheelSlotInput): void;
  moveWheelSlot(fromIndex: number, toIndex: number): void;
  resetWheelSlots(): void;
  addRecentColor(color: string): void;
  setActiveSmoothing(smoothing: number): void;
  setActivePressureGamma(pressureGamma: number): void;
  setShapeConfig(patch: Partial<ShapeToolConfig>): void;
  setLaserConfig(patch: Partial<LaserToolConfig>): void;
  setWorkspaceSettings(patch: Partial<WorkspaceSettings>, options?: { persist?: boolean }): void;
  replaceRefreshedTokens(tokens: {
    authToken: string;
    refreshToken?: string;
    expectedAuthToken?: string;
    expectedAccountId?: string;
    expectedServerUrl?: string;
    persist?: boolean;
  }): boolean;

  addStroke(stroke: Stroke, explicitLayerId?: LayerId, onChunkCommit?: (lsn: number | undefined) => void): boolean;
  toggleShapeMaskReveal(targetId: CanvasTargetId, strokeId: string): void;
  saveLocalTranscription(strokes: readonly Stroke[], transcription: InkTranscription): boolean;
  saveLocalTranscriptionsBatch(targetId: CanvasTargetId, updates: readonly LocalTranscriptionUpdate[]): boolean;
  eraseStrokeIds(targetId: CanvasTargetId, ids: Iterable<string>): void;
  replaceStrokeWithSlices(targetId: CanvasTargetId, strokeId: string, slices: Stroke[]): void;
  addNote(note: MarkdownNote, explicitLayerId?: LayerId): boolean;
  updateNote(targetId: CanvasTargetId, noteId: string, patch: NotePatch): void;
  deleteNote(targetId: CanvasTargetId, noteId: string): void;
  addClipCard(clip: PdfClipCard): boolean;
  addDocRefCard(card: DocRefCard): boolean;
  createDocRefCard(targetId: CanvasTargetId, docId: string, position?: Point): boolean;
  updateDocRefCard(targetId: CanvasTargetId, id: string, patch: DocRefPatch): boolean;
  deleteDocRefCard(targetId: CanvasTargetId, id: string): boolean;
  addPageFrame(frame: CanvasPageFrame): boolean;
  addPageFramesBatch(targetId: CanvasTargetId, frames: readonly CanvasPageFrame[]): boolean;
  importPageFramesToCanvas(targetId: CanvasTargetId, docId: string, frames: readonly CanvasPageFrame[]): boolean;
  updatePageFrame(targetId: CanvasTargetId, id: string, patch: PageFramePatch): boolean;
  deletePageFrame(targetId: CanvasTargetId, id: string): boolean;
  updateClipCard(targetId: CanvasTargetId, clipId: string, patch: ClipPatch, options?: { silentImageUpgrade: true }): void;
  deleteClipCard(targetId: CanvasTargetId, clipId: string): void;
  addImage(image: CanvasImage): boolean;
  addImagesBatch(targetId: CanvasTargetId, images: readonly CanvasImage[]): boolean;
  updateImage(targetId: CanvasTargetId, id: string, patch: Partial<Omit<CanvasImage, 'id' | 'targetId' | 'createdAt' | 'updatedAt'>>): void;
  transformSelection(targetId: CanvasTargetId, selection: InkSelection, linkTransforms?: SpatialAnchorTransform[],
    chunkTransform?: { ids: readonly string[]; matrix: Matrix; scaleStrokeWidth?: boolean; onCommit?: (lsn: number | undefined) => void }): void;
  updateSelectedStrokesBrush(targetId: CanvasTargetId, strokeIds: Iterable<string>, patch: Partial<BrushPreset>): void;
  recolorStrokes(targetId: CanvasTargetId, ids: Iterable<string>, color: string): void;
  duplicateSelection(targetId: CanvasTargetId, selection: InkSelection, routeToActiveLayer?: boolean): string[];
  transferSelectionToDocument(
    sourceTargetId: CanvasTargetId, ids: Iterable<string>, destinationDocId: string, mode: 'move' | 'copy',
  ): number;
  deleteSelection(targetId: CanvasTargetId, ids: Iterable<string>, linkIds?: Iterable<string>): void;
  eraseStrokes(targetId: CanvasTargetId, replacements: Map<string, Stroke[]>): void;
  beginEraseSession(targetId: CanvasTargetId): void;
  applyLiveErase(targetId: CanvasTargetId, points: readonly Point[], radius: number, mode: EraserMode): void;
  /** Read the latest published replacements when attaching to a target or changing its stroke source. */
  getPublishedErasePreview(targetId: CanvasTargetId): EraseReplacements | undefined;
  subscribeErasePreview(targetId: CanvasTargetId, listener: ErasePreviewListener): () => void;
  commitEraseSession(targetId: CanvasTargetId): void;
  cancelEraseSession(targetId: CanvasTargetId): void;
  setTargetSelection(targetId: CanvasTargetId, ids: readonly string[], options?: { recordHistory?: boolean; previousIds?: readonly string[] }): void;
  recordWorkspaceStructureEdit(workspaceId: string, before: WorkspaceStructureSnapshot, after: WorkspaceStructureSnapshot, childTrash?: WorkspaceChildTrashEdit): void;
  undo(targetId?: CanvasTargetId, workspaceIdOverride?: string | null): void;
  redo(targetId?: CanvasTargetId, workspaceIdOverride?: string | null): void;

  /** Loads persisted preferences and tool presets from IndexedDB. */
  hydrateFromDb(): Promise<void>;
  hydrateWorkspace(workspaceId: string, options?: { force?: boolean; protectWorkspaceIds?: readonly string[] }): Promise<void>;
  applyRemoteWorkspaceBatch(workspaceId: string, batch: RemoteWorkspaceBatch): void;
  applyRoomStrokes(workspaceId: string, targetId: CanvasTargetId, changes: ReadonlyMap<string, Stroke | null>): boolean;
  pruneLayerHistory(changedLayersByDoc: ReadonlyMap<string, ReadonlySet<LayerId>>): void;
  finishRemoteWorkspaceBatches(workspaceId: string): void;
  beginRemoteWorkspaceBatches(workspaceId: string): void;
  hasUnflushedWorkspaceEdit(workspaceId: string, collection: RemoteWorkspaceBatch['collection'], id: string): boolean;
  evictWorkspaceFromMemory(workspaceId: string, options?: { deleted?: boolean; documents?: readonly InkDocument[] }): Promise<void>;
  setActiveWorkspaceId(workspaceId: string | null): void;
  pinWorkspace(workspaceId: string): () => void;
  /** Waits for queued writes, for example before closing a workspace. */
  flushPersistence(): Promise<void>;
  clearAccountWorkspaceMemory(): void;
  discardPrivatePendingEdits(localIds: ReadonlySet<string>): void;
  pendingAccountEditCount(): number;
  hasPendingPersistence(): boolean;
  configurePopoutInkCheckpoint(winId: string): void;
  checkpointPopoutInk(): void;
  refreshWindowContent(targetIds: readonly CanvasTargetId[], workspaceIds: readonly string[], canApply: () => boolean,
    targetsByCollection?: InkTargetChanges): Promise<boolean>;
  refreshContent(): Promise<void>;
}

export const CURRENT_SETTINGS_VERSION = 12;
export const MAX_HYDRATED_WORKSPACES = 1;
export const BACKGROUND_WORKSPACE_EVICT_GRACE_MS = 30_000;
export { MAX_PDF_MARGIN_PX } from '../pdf/margin';

let trackedStrokeHeapOwners = new WeakMap<object, number>();
const trackedStrokeHeapEntries = new Map<CanvasTargetId, Map<string, { bytes: number; brush?: object; transcription?: object; transcriptionBytes: number }>>();
let trackedStrokeHeapBytes = 0;
let skipTrackedStrokeHeapUpdate = false;

function resetTrackedStrokeHeap(): void {
  trackedStrokeHeapOwners = new WeakMap();
  trackedStrokeHeapEntries.clear();
  trackedStrokeHeapBytes = 0;
}

function estimateTranscriptionBytes(transcription: Stroke['transcription']): number {
  if (!transcription) return 0;
  return 192 + transcription.text.length * 2 + (transcription.latex?.length ?? 0) * 2;
}

function addTrackedStrokeHeapEntry(targetId: CanvasTargetId, stroke: Stroke): void {
  if (!stroke || typeof stroke.id !== 'string' || !Array.isArray(stroke.points)) return;
  removeTrackedStrokeHeapEntry(targetId, stroke.id);
  let entries = trackedStrokeHeapEntries.get(targetId);
  if (!entries) trackedStrokeHeapEntries.set(targetId, entries = new Map());
  const brush = stroke.brush && typeof stroke.brush === 'object' ? stroke.brush : undefined;
  const transcription = stroke.transcription;
  const transcriptionBytes = estimateTranscriptionBytes(transcription);
  const ownedBytes = estimateStrokeHeapBytes(stroke, (reference) =>
    reference !== brush && reference !== transcription && reference !== transcription?.bbox);
  let delta = ownedBytes;
  if (brush) {
    const owners = trackedStrokeHeapOwners.get(brush) ?? 0;
    if (owners === 0) delta += 96;
    trackedStrokeHeapOwners.set(brush, owners + 1);
  }
  if (transcription) {
    const owners = trackedStrokeHeapOwners.get(transcription) ?? 0;
    if (owners === 0) delta += transcriptionBytes;
    trackedStrokeHeapOwners.set(transcription, owners + 1);
  }
  trackedStrokeHeapBytes += delta;
  entries.set(stroke.id, { bytes: ownedBytes, brush, transcription, transcriptionBytes });
}

function removeTrackedStrokeHeapEntry(targetId: CanvasTargetId, strokeId: string): void {
  const entries = trackedStrokeHeapEntries.get(targetId);
  const entry = entries?.get(strokeId);
  if (!entry) return;
  let delta = entry.bytes;
  if (entry.brush) {
    const owners = trackedStrokeHeapOwners.get(entry.brush) ?? 0;
    if (owners <= 1) {
      trackedStrokeHeapOwners.delete(entry.brush);
      delta += 96;
    } else {
      trackedStrokeHeapOwners.set(entry.brush, owners - 1);
    }
  }
  if (entry.transcription) {
    const owners = trackedStrokeHeapOwners.get(entry.transcription) ?? 0;
    if (owners <= 1) {
      trackedStrokeHeapOwners.delete(entry.transcription);
      delta += entry.transcriptionBytes;
    } else {
      trackedStrokeHeapOwners.set(entry.transcription, owners - 1);
    }
  }
  trackedStrokeHeapBytes = Math.max(0, trackedStrokeHeapBytes - delta);
  entries!.delete(strokeId);
  if (entries!.size === 0) trackedStrokeHeapEntries.delete(targetId);
}

export const DEFAULT_WORKSPACE_SIDEBAR_WIDTH = 244;
export const MIN_WORKSPACE_SIDEBAR_WIDTH = 190;
export const MAX_WORKSPACE_SIDEBAR_WIDTH = 340;

export function clampWorkspaceSidebarWidth(width: number): number {
  return Number.isFinite(width)
    ? Math.min(MAX_WORKSPACE_SIDEBAR_WIDTH, Math.max(MIN_WORKSPACE_SIDEBAR_WIDTH, Math.round(width)))
    : DEFAULT_WORKSPACE_SIDEBAR_WIDTH;
}

const defaultPreferences: InkPreferences = {
  workspaceSidebarOpen: true,
  workspaceSidebarWidth: DEFAULT_WORKSPACE_SIDEBAR_WIDTH,
  settingsVersion: CURRENT_SETTINGS_VERSION,
  workspaceMode: 'board',
  zenMode: false,
  activeTool: 'gel',
  activeBrushPreset: defaultBrushes[0],
  brushSlots: defaultBrushes.map((brush) => ({ ...brush })),
  quickInkSlots: { writing: ['#202124', '#DC2626', '#2563EB'], highlighter: ['#F5D547', '#9BD77A', '#F4A3B5'] },
  activeQuickInkIndices: { writing: 2, highlighter: 2 },
  wheelSlots: DEFAULT_WHEEL_SLOTS,
  activeWheelSlotIndex: 0,
  boardPaper: { pattern: 'dot-ruled', tone: 'auto', spacing: 28, opacity: 0.85 },
  scratchpadPaper: { pattern: 'dot-ruled', tone: 'auto', spacing: 28, opacity: 0.85 },
  syncScratchpadPaper: false,
  pdfMarginPx: 0,
  scratchpadOpen: defaultReadingState.scratchpadOpen,
  scratchpadScope: 'page',
  selectionLockStrokeWidth: true,
  selectionColors: ['#202124', '#A34239', '#3758CA'],
  magneticSnapEnabled: true,
  layers: createDefaultLayers(),
  layerMode: 'auto',
  stylusSettings: {
    pressureGamma: 1,
    smoothing: 0.28,
    palmRejection: true,
    allowMouseAndTouchDraw: true,
    ...defaultStylusButtonActions,
    tailEraser: 'eraser',
    holdToSnapEnabled: true,
    holdToSnapDelayMs: 400,
    previewLegacyWithV2: false,
  },
  themeSettings: { mode: 'light', accentColor: '#5A4FD8', uiScale: 110 },
  penBoxDock: 'bottom',
  penBoxStyle: 'capsule',
  wheelGuideDismissed: false,
  wheelPosition: null,
  recentColors: ['#202124', '#3758CA', '#C94A38', '#23775E', '#D97706', '#7C3AED'],
  workspaceSettings: defaultWorkspaceSettings,
};

export const MAX_RECENT_COLORS = 6;
export type QuickInkGroup = 'writing' | 'highlighter';
export const DEFAULT_WRITING_QUICK_INKS = ['#202124', '#DC2626', '#2563EB'] as const;
export const DEFAULT_HIGHLIGHTER_QUICK_INKS = ['#F5D547', '#9BD77A', '#F4A3B5'] as const;

export function quickInkGroupForBrush(kind: InkTool | BrushKind | undefined): QuickInkGroup {
  return kind === 'highlighter' ? 'highlighter' : 'writing';
}

export function sanitizeQuickInkSlots(value: InkPreferences['quickInkSlots']): NonNullable<InkPreferences['quickInkSlots']> {
  const sanitizeGroup = (colors: unknown, defaults: readonly string[]) => {
    const normalized = Array.isArray(colors) ? colors.map(normalizeRecentHex).filter((color): color is string => color !== null) : [];
    const used = new Set<string>();
    return [0, 1, 2].map((index) => {
      const candidate = normalized[index];
      const color = candidate && !used.has(candidate) ? candidate : defaults.find((fallback) => !used.has(fallback))!;
      used.add(color);
      return color;
    });
  };
  return {
    writing: sanitizeGroup(value?.writing, DEFAULT_WRITING_QUICK_INKS),
    highlighter: sanitizeGroup(value?.highlighter, DEFAULT_HIGHLIGHTER_QUICK_INKS),
  };
}

function sanitizeQuickInkIndices(value: InkPreferences['activeQuickInkIndices']): NonNullable<InkPreferences['activeQuickInkIndices']> {
  const index = (candidate: unknown) => typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 0 && candidate <= 2 ? candidate : 2;
  return { writing: index(value?.writing), highlighter: index(value?.highlighter) };
}

export function sanitizeBrushPreset(brush: BrushPreset): BrushPreset {
  const defaults = defaultBrushes.find(({ kind }) => kind === brush.kind);
  if (!defaults) return brush;
  return {
    ...brush,
    size: Number.isFinite(brush.size) && brush.size > 0 ? brush.size : defaults.size,
    opacity: Number.isFinite(brush.opacity) && brush.opacity > 0 ? Math.min(1, brush.opacity) : defaults.opacity,
  };
}

/**
 * Normalizes uiScale to one of the allowed discrete values: 100, 110, or 120.
 * Converts legacy float values gracefully.
 */
export function normalizeUiScale(value: unknown): UiScalePercent {
  if (value === 100 || value === 110 || value === 120) return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Legacy float migration
    if (value <= 1.04) return 100;
    if (value >= 1.15) return 120;
    return 110;
  }
  // Invalid or missing -> default to 110
  return 110;
}

/** Returns `#RRGGBB` (upper case) for `#rgb`/`#rrggbb` input, or null when invalid. */
function normalizeRecentHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(value)) return `#${[...value].map((c) => c + c).join('')}`.toUpperCase();
  if (/^[0-9a-f]{6}$/i.test(value)) return `#${value}`.toUpperCase();
  return null;
}

/** Puts `color` first, removes case-insensitive duplicates, and caps the list. */
export function pushRecentColor(list: readonly string[], color: string): string[] {
  const hex = normalizeRecentHex(color);
  if (!hex) return [...list];
  const rest = list.map(normalizeRecentHex).filter((item): item is string => item !== null && item !== hex);
  return [hex, ...new Set(rest)].slice(0, MAX_RECENT_COLORS);
}

export function parseSelectionColors(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((color): color is string => typeof color === 'string') ? [...value] : undefined;
}

function sanitizeRecentColors(value: unknown): string[] {
  if (!Array.isArray(value)) return [...defaultPreferences.recentColors];
  const colors = [...new Set(value.map(normalizeRecentHex).filter((item): item is string => item !== null))];
  return colors.slice(0, MAX_RECENT_COLORS);
}

function sanitizeWheelPosition(value: unknown): WheelPosition | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as Partial<WheelPosition>;
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function migrateStoredPreferences(stored: Partial<InkPreferences> | undefined): Partial<InkPreferences> | undefined {
  if (!stored) return stored;
  // Companion notes are page-bound in the unified two-canvas model. Legacy
  // persisted document scope is retained only through the document scratchpad
  // targets themselves and must never reactivate the old UI mode.
  if (stored.scratchpadScope === 'document') stored = { ...stored, scratchpadScope: 'page' };
  const version = stored.settingsVersion ?? 1;
  if (version >= CURRENT_SETTINGS_VERSION) return stored;

  const result = { ...stored, settingsVersion: CURRENT_SETTINGS_VERSION };
  if (version < 2) {
    const { activeBrushPreset, brushSlots } = stored;
    result.stylusSettings = { ...defaultPreferences.stylusSettings, ...stored.stylusSettings, ...defaultStylusButtonActions };
    if (brushSlots) {
      result.brushSlots = brushSlots.map((brush) => brush.kind === 'eraser' ? { ...brush, eraserMode: 'partial' } : brush);
    }
    if (activeBrushPreset?.kind === 'eraser') {
      result.activeBrushPreset = { ...activeBrushPreset, eraserMode: 'partial' };
    }
  }
  if (version < 3 && result.pdfMarginPx === 120) result.pdfMarginPx = 0;
  if (version < 4) result.scratchpadPaper = { ...defaultPreferences.boardPaper, ...stored.boardPaper };
  if (version < 5) {
    result.penBoxStyle = 'wheel';
    if (!Array.isArray(result.recentColors)) result.recentColors = [...defaultPreferences.recentColors];
  }
  if (version < 6) {
    // Gentle upgrade: ONLY upgrade untouched legacy default to new Kokuyo default
    const isUntouchedDefault = (p?: Partial<PaperConfig>) =>
      p && p.pattern === 'dot' && p.tone === 'white' && p.spacing === 24 && p.opacity === 0.35
      && !('customBgColor' in p) && !('customLineColor' in p);
    if (isUntouchedDefault(result.boardPaper)) {
      result.boardPaper = { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };
    }
    if (isUntouchedDefault(result.scratchpadPaper)) {
      result.scratchpadPaper = { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };
    }
  }
  if (version < 7) {
    const legacyDefaults: Record<BrushPreset['kind'], readonly number[]> = {
      gel: [.4, .35], fountain: [.45, .4, .35], ballpoint: [], pencil: [.25, .35], highlighter: [.5], engineering: [.4], neon: [], eraser: [],
    };
    const migrateBrush = (brush: BrushPreset): BrushPreset => {
      const defaultBrush = defaultBrushes.find(({ kind }) => kind === brush.kind);
      return defaultBrush && legacyDefaults[brush.kind].includes(brush.smoothing)
        ? { ...brush, smoothing: defaultBrush.smoothing } : brush;
    };
    if (result.brushSlots) result.brushSlots = result.brushSlots.map(migrateBrush);
    if (result.activeBrushPreset) result.activeBrushPreset = migrateBrush(result.activeBrushPreset);
    if (result.stylusSettings?.smoothing === .4) {
      result.stylusSettings = { ...result.stylusSettings, smoothing: defaultPreferences.stylusSettings.smoothing };
    }
  }
  if (version < 8) {
    // Upgrade untouched legacy default (1 or missing) to 110; preserve manual user customizations via normalization.
    const oldUiScale = result.themeSettings?.uiScale;
    if (oldUiScale === undefined || oldUiScale === (1 as unknown)) {
      result.themeSettings = { ...defaultPreferences.themeSettings, ...result.themeSettings, uiScale: 110 };
    } else {
      result.themeSettings = { ...defaultPreferences.themeSettings, ...result.themeSettings, uiScale: normalizeUiScale(oldUiScale) };
    }
  }
  if (version < 9) {
    const wheel = buildToolWheelFromStore({
      activeTool: 'gel', brushSlots: defaultBrushes, activeBrushPreset: defaultBrushes[0], ...result,
    });
    const { activeTool, activeBrushPreset, activeWheelSlotIndex, brushSlots, wheelSlots } = wheelStateFields(wheel);
    Object.assign(result, { activeTool, activeBrushPreset, activeWheelSlotIndex, brushSlots, wheelSlots });
  }
  if (version < 10) {
    result.workspaceSettings = {
      ...defaultWorkspaceSettings,
      ...stored.workspaceSettings,
      wheelZoomSensitivity: stored.workspaceSettings?.wheelZoomSensitivity ?? defaultWorkspaceSettings.wheelZoomSensitivity,
      copyWithPaperBackground: stored.workspaceSettings?.copyWithPaperBackground ?? defaultWorkspaceSettings.copyWithPaperBackground,
      singleKeyShortcutsEnabled: stored.workspaceSettings?.singleKeyShortcutsEnabled ?? defaultWorkspaceSettings.singleKeyShortcutsEnabled,
    };
  }
  if (version < 11 && typeof result.magneticSnapEnabled !== 'boolean') {
    result.magneticSnapEnabled = defaultPreferences.magneticSnapEnabled;
  }
  if (version < 12) {
    for (const key of ['boardPaper', 'scratchpadPaper'] as const) {
      const paper = result[key];
      if (paper?.tone === 'kokuyo' && paper.pattern === 'dot-ruled' && paper.spacing === 28 && paper.opacity === 0.85
        && paper.customBgColor === undefined && paper.customLineColor === undefined) result[key] = defaultPreferences[key];
    }
  }
  result.layers = normalizeLayers(stored.layers);
  result.layerMode = stored.layerMode ?? 'auto';
  return result;
}

const settingsKey = 'settings';
const persistenceDelayMs = 600;
/** Keep interactive history bounded so long drawing sessions cannot retain unbounded entity graphs. */
export const MAX_HISTORY_BATCHES = 200;
/** Global ceiling on total undo/redo batches retained across all targets and workspaces. */
export const MAX_GLOBAL_HISTORY_BATCHES = 400;
/** Global weighted point-and-entity cost budget across all retained undo/redo stacks. */
export const MAX_GLOBAL_HISTORY_COST = 40_000;
/** Minimum recent batches preserved on the active target even when dense strokes exceed the cost budget. */
export const MIN_ACTIVE_TARGET_HISTORY_BATCHES = 10;

const IMAGE_HISTORY_COST = 200;
const CLIP_HISTORY_COST = 200;
const NOTE_HISTORY_COST = 25;
const DOC_REF_HISTORY_COST = 15;
const PAGE_FRAME_HISTORY_COST = 15;
const METADATA_HISTORY_COST = 10;

let historySeq = 0;
const batchSeq = new WeakMap<TargetBatchEdit[], number>();
const batchCostCache = new WeakMap<TargetBatchEdit[], number>();

export function getHistoryBatchCost(batch: TargetBatchEdit[]): number {
  const cached = batchCostCache.get(batch);
  if (cached !== undefined) return cached;
  let cost = 0;
  for (const edit of batch) {
    switch (edit.collection) {
      case 'strokesByTarget':
        for (const { entity } of edit.removed) cost += Math.max(1, entity.points.length);
        for (const { entity } of edit.inserted) cost += Math.max(1, entity.points.length);
        break;
      case 'imagesByTarget':
        cost += (edit.removed.length + edit.inserted.length) * IMAGE_HISTORY_COST;
        break;
      case 'clipsByTarget':
        cost += (edit.removed.length + edit.inserted.length) * CLIP_HISTORY_COST;
        break;
      case 'notesByTarget':
        cost += (edit.removed.length + edit.inserted.length) * NOTE_HISTORY_COST;
        break;
      case 'docRefsByTarget':
        cost += (edit.removed.length + edit.inserted.length) * DOC_REF_HISTORY_COST;
        break;
      case 'pageFramesByTarget':
        cost += (edit.removed.length + edit.inserted.length) * PAGE_FRAME_HISTORY_COST;
        break;
      case 'spatialLinks':
        cost += (edit.removed.length + edit.inserted.length) * METADATA_HISTORY_COST;
        break;
      case 'layers':
      case 'selection':
      case 'workspace':
      case 'pdfPages':
        cost += METADATA_HISTORY_COST;
        break;
    }
  }
  const normalized = Math.max(1, cost);
  batchCostCache.set(batch, normalized);
  return normalized;
}

function boundedHistory<T>(history: readonly T[]): T[] {
  return history.length > MAX_HISTORY_BATCHES ? history.slice(-MAX_HISTORY_BATCHES) : [...history];
}

function withHistoryEntry<K extends string>(
  history: Record<K, TargetBatchEdit[][]>,
  key: K,
  batches: TargetBatchEdit[][],
): Record<K, TargetBatchEdit[][]> {
  if (batches.length > 0) return { ...history, [key]: batches };
  if (!(key in history)) return history;
  const next = { ...history };
  delete next[key];
  return next;
}

function deleteHistoryKey<K extends string>(history: Record<K, TargetBatchEdit[][]>, key: K): void {
  if (key in history) delete history[key];
}

function stackMaxSeq(stack: readonly TargetBatchEdit[][] | undefined): number {
  if (!stack?.length) return 0;
  let max = 0;
  for (const batch of stack) {
    const seq = batchSeq.get(batch) ?? 0;
    if (seq > max) max = seq;
  }
  return max;
}

type HistoryMaps = {
  undoByTarget: ByTarget<TargetBatchEdit[]>;
  redoByTarget: ByTarget<TargetBatchEdit[]>;
  workspaceUndoById: Record<string, TargetBatchEdit[][]>;
  workspaceRedoById: Record<string, TargetBatchEdit[][]>;
};

function enforceGlobalHistoryBudget(
  maps: HistoryMaps,
  active: { targetId?: CanvasTargetId; workspaceId?: string },
): HistoryMaps {
  let undoByTarget = maps.undoByTarget;
  let redoByTarget = maps.redoByTarget;
  let workspaceUndoById = maps.workspaceUndoById;
  let workspaceRedoById = maps.workspaceRedoById;

  let clonedUndoTarget = false;
  let clonedRedoTarget = false;
  let clonedUndoWorkspace = false;
  let clonedRedoWorkspace = false;

  const ensureUndoTarget = () => {
    if (!clonedUndoTarget) {
      undoByTarget = { ...undoByTarget };
      clonedUndoTarget = true;
    }
    return undoByTarget;
  };
  const ensureRedoTarget = () => {
    if (!clonedRedoTarget) {
      redoByTarget = { ...redoByTarget };
      clonedRedoTarget = true;
    }
    return redoByTarget;
  };
  const ensureUndoWorkspace = () => {
    if (!clonedUndoWorkspace) {
      workspaceUndoById = { ...workspaceUndoById };
      clonedUndoWorkspace = true;
    }
    return workspaceUndoById;
  };
  const ensureRedoWorkspace = () => {
    if (!clonedRedoWorkspace) {
      workspaceRedoById = { ...workspaceRedoById };
      clonedRedoWorkspace = true;
    }
    return workspaceRedoById;
  };

  let totalBatches = 0;
  let totalCost = 0;

  const measureMap = <K extends string>(map: Record<K, TargetBatchEdit[][]>, ensure: () => Record<K, TargetBatchEdit[][]>) => {
    for (const key of Object.keys(map) as K[]) {
      const stack = map[key];
      if (!stack || stack.length === 0) {
        delete ensure()[key];
        continue;
      }
      totalBatches += stack.length;
      for (const batch of stack) totalCost += getHistoryBatchCost(batch);
    }
  };

  measureMap(undoByTarget, ensureUndoTarget);
  measureMap(redoByTarget, ensureRedoTarget);
  measureMap(workspaceUndoById, ensureUndoWorkspace);
  measureMap(workspaceRedoById, ensureRedoWorkspace);

  const isOverBudget = () => totalBatches > MAX_GLOBAL_HISTORY_BATCHES || totalCost > MAX_GLOBAL_HISTORY_COST;
  if (!isOverBudget()) {
    return { undoByTarget, redoByTarget, workspaceUndoById, workspaceRedoById };
  }

  const trimStack = <K extends string>(
    map: Record<K, TargetBatchEdit[][]>,
    ensure: () => Record<K, TargetBatchEdit[][]>,
    key: K,
    minRemaining: number,
  ) => {
    const stack = map[key];
    if (!stack || stack.length <= minRemaining || !isOverBudget()) return;
    let start = 0;
    const maxDrop = stack.length - minRemaining;
    while (start < maxDrop && isOverBudget()) {
      totalBatches -= 1;
      totalCost -= getHistoryBatchCost(stack[start]);
      start += 1;
    }
    if (start === 0) return;
    const targetMap = ensure();
    if (start >= stack.length) delete targetMap[key];
    else targetMap[key] = stack.slice(start);
  };

  const targetRecency = (target: CanvasTargetId) =>
    Math.max(stackMaxSeq(undoByTarget[target]), stackMaxSeq(redoByTarget[target]));
  const workspaceRecency = (workspaceId: string) =>
    Math.max(stackMaxSeq(workspaceUndoById[workspaceId]), stackMaxSeq(workspaceRedoById[workspaceId]));

  // Phase 1: Evict inactive redo stacks in LRU order before trimming undo stacks.
  const inactiveRedoTargets = (Object.keys(redoByTarget) as CanvasTargetId[])
    .filter((target) => target !== active.targetId)
    .sort((a, b) => targetRecency(a) - targetRecency(b));
  for (const target of inactiveRedoTargets) {
    if (!isOverBudget()) break;
    trimStack(redoByTarget, ensureRedoTarget, target, 0);
  }

  if (isOverBudget()) {
    const inactiveRedoWorkspaces = Object.keys(workspaceRedoById)
      .filter((id) => id !== active.workspaceId)
      .sort((a, b) => workspaceRecency(a) - workspaceRecency(b));
    for (const id of inactiveRedoWorkspaces) {
      if (!isOverBudget()) break;
      trimStack(workspaceRedoById, ensureRedoWorkspace, id, 0);
    }
  }

  // Phase 2: Evict inactive undo stacks in LRU order.
  if (isOverBudget()) {
    const inactiveUndoTargets = (Object.keys(undoByTarget) as CanvasTargetId[])
      .filter((target) => target !== active.targetId)
      .sort((a, b) => targetRecency(a) - targetRecency(b));
    for (const target of inactiveUndoTargets) {
      if (!isOverBudget()) break;
      trimStack(undoByTarget, ensureUndoTarget, target, 0);
    }
  }

  if (isOverBudget()) {
    const inactiveUndoWorkspaces = Object.keys(workspaceUndoById)
      .filter((id) => id !== active.workspaceId)
      .sort((a, b) => workspaceRecency(a) - workspaceRecency(b));
    for (const id of inactiveUndoWorkspaces) {
      if (!isOverBudget()) break;
      trimStack(workspaceUndoById, ensureUndoWorkspace, id, 0);
    }
  }

  // Phase 3: Trim active redo stacks while preserving a combined undo+redo floor on the active target/workspace.
  if (isOverBudget() && active.targetId && redoByTarget[active.targetId]?.length) {
    const activeUndoCount = undoByTarget[active.targetId]?.length ?? 0;
    const minActiveRedo = Math.max(0, MIN_ACTIVE_TARGET_HISTORY_BATCHES - activeUndoCount);
    trimStack(redoByTarget, ensureRedoTarget, active.targetId, minActiveRedo);
  }

  if (isOverBudget() && active.workspaceId && workspaceRedoById[active.workspaceId]?.length) {
    const activeWorkspaceUndoCount = workspaceUndoById[active.workspaceId]?.length ?? 0;
    const minActiveWorkspaceRedo = Math.max(0, MIN_ACTIVE_TARGET_HISTORY_BATCHES - activeWorkspaceUndoCount);
    trimStack(workspaceRedoById, ensureRedoWorkspace, active.workspaceId, minActiveWorkspaceRedo);
  }

  // Phase 4: Trim active undo stacks down to the guaranteed floor.
  if (isOverBudget() && active.targetId && undoByTarget[active.targetId]?.length) {
    trimStack(undoByTarget, ensureUndoTarget, active.targetId, MIN_ACTIVE_TARGET_HISTORY_BATCHES);
  }

  if (isOverBudget() && active.workspaceId && workspaceUndoById[active.workspaceId]?.length) {
    trimStack(workspaceUndoById, ensureUndoWorkspace, active.workspaceId, MIN_ACTIVE_TARGET_HISTORY_BATCHES);
  }

  return { undoByTarget, redoByTarget, workspaceUndoById, workspaceRedoById };
}

function mapHistoryBatches(history: Record<string, TargetBatchEdit[][]>, map: (edit: TargetBatchEdit, key: string) => TargetBatchEdit) {
  return Object.fromEntries(Object.entries(history).map(([key, batches]) => [key, batches.map((batch) => {
    const next = batch.map((edit) => map(edit, key));
    if (next.every((edit, index) => edit === batch[index])) return batch;
    const seq = batchSeq.get(batch);
    if (seq !== undefined) batchSeq.set(next, seq);
    return next;
  })]));
}

function workspaceIdForDocument(documents: readonly InkDocument[], docId: string): string {
  return documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
}

function workspaceIdForTarget(documents: readonly InkDocument[], targetId: CanvasTargetId): string {
  return workspaceIdForDocument(documents, documentIdForTarget(targetId));
}

function historyWorkspaceId(state: InkStore, targetId?: CanvasTargetId, workspaceIdOverride?: string | null): string {
  return workspaceIdOverride ?? (targetId ? workspaceIdForTarget(state.documents, targetId) : state.activeTabId) ?? 'default';
}

export function selectCanUndo(state: InkStore, targetId?: CanvasTargetId, workspaceId?: string | null): boolean {
  return Boolean((targetId && (getChunkStoreEngineForTarget(targetId)?.undoManager.undoDepth || state.undoByTarget[targetId]?.length)) ||
    state.workspaceUndoById[historyWorkspaceId(state, targetId, workspaceId)]?.length);
}

export function selectCanRedo(state: InkStore, targetId?: CanvasTargetId, workspaceId?: string | null): boolean {
  return Boolean((targetId && (getChunkStoreEngineForTarget(targetId)?.undoManager.redoDepth || state.redoByTarget[targetId]?.length)) ||
    state.workspaceRedoById[historyWorkspaceId(state, targetId, workspaceId)]?.length);
}

type IncrementalStrokeChange = {
  previous: symbol;
  removed: Stroke[];
  inserted: Stroke[];
};

type StrokeChanges = Pick<IncrementalStrokeChange, 'removed' | 'inserted'> & { changed: boolean; recorded: boolean };

const incrementalStrokeChanges = new WeakMap<readonly Stroke[], IncrementalStrokeChange>();
const strokeAppendRuns = new WeakMap<readonly Stroke[], { latest: symbol }>();
const strokeArrayIdentities = new WeakMap<readonly Stroke[], symbol>();
const strokeIdsBySource = new WeakMap<readonly Stroke[], Set<string>>();

// Store an array's identity without keeping the array alive from another revision.
function strokeArrayIdentity(source: readonly Stroke[]): symbol {
  let identity = strokeArrayIdentities.get(source);
  if (identity === undefined) {
    identity = Symbol();
    strokeArrayIdentities.set(source, identity);
  }
  return identity;
}

function strokeIdsForSource(source: readonly Stroke[]): Set<string> {
  let ids = strokeIdsBySource.get(source);
  if (!ids) {
    ids = new Set();
    for (const stroke of source) ids.add(stroke.id);
    strokeIdsBySource.set(source, ids);
  }
  return ids;
}

export function hasStrokeId(source: readonly Stroke[], id: string): boolean {
  return strokeIdsForSource(source).has(id);
}

export function getRecordedStrokeChanges(
  previous: readonly Stroke[] | undefined,
  current: readonly Stroke[],
): StrokeChanges | undefined {
  if (!previous) return undefined;
  if (previous === current) return { removed: [], inserted: [], changed: false, recorded: false };
  const recorded = incrementalStrokeChanges.get(current);
  if (recorded && recorded.previous === strokeArrayIdentities.get(previous)) return { ...recorded, changed: true, recorded: true };
  const run = strokeAppendRuns.get(previous);
  if (run && strokeAppendRuns.get(current) === run && current.length > previous.length) {
    return { removed: [], inserted: current.slice(previous.length), changed: true, recorded: true };
  }
  return undefined;
}

/** Returns the store-recorded entity delta for an immutable stroke-array update. */
export function getIncrementalStrokeChanges(
  previous: readonly Stroke[] | undefined,
  current: readonly Stroke[],
): StrokeChanges {
  const recorded = getRecordedStrokeChanges(previous, current);
  if (recorded) return recorded;
  if (!previous) return { removed: [], inserted: [...current], changed: true, recorded: false };
  const currentById = new Map(current.map((stroke) => [stroke.id, stroke]));
  const previousById = new Map(previous.map((stroke) => [stroke.id, stroke]));
  const removed = previous.filter((stroke) => !currentById.has(stroke.id) || currentById.get(stroke.id) !== stroke);
  const inserted = current.filter((stroke) => !previousById.has(stroke.id) || previousById.get(stroke.id) !== stroke);
  return { removed, inserted, changed: removed.length > 0 || inserted.length > 0, recorded: false };
}

function recordIncrementalStrokeChange(
  previous: readonly Stroke[] | undefined, current: readonly Stroke[],
  removed: readonly Stroke[], inserted: readonly Stroke[],
): void {
  if (previous === current) return;
  const ids = previous ? strokeIdsBySource.get(previous) : new Set<string>();
  if (ids) {
    // The set can follow the edit because the cache only owns it for one array at a time.
    if (previous) strokeIdsBySource.delete(previous);
    for (const stroke of removed) ids.delete(stroke.id);
    for (const stroke of inserted) ids.add(stroke.id);
    strokeIdsBySource.set(current, ids);
  }
  if (!previous || previous.length - removed.length + inserted.length !== current.length) return;
  const previousIdentity = strokeArrayIdentity(previous);
  incrementalStrokeChanges.set(current, {
    previous: previousIdentity, removed: [...removed], inserted: [...inserted],
  });
  if (removed.length || !inserted.length || !inserted.every((stroke, index) => current[previous.length + index] === stroke)) return;
  // Batched renders can skip array revisions. Continue the run only at its latest revision so a
  // new append after restoring an older array cannot be mistaken for an append to another branch.
  const latest = strokeArrayIdentity(current);
  let run = strokeAppendRuns.get(previous);
  if (run?.latest === previousIdentity) run.latest = latest;
  else {
    run = { latest };
    strokeAppendRuns.set(previous, run);
  }
  strokeAppendRuns.set(current, run);
}
let enqueueRecoveredInk: ((targets: Iterable<CanvasTargetId>, workspaces: Iterable<string>) => void) | undefined;

export function resolveBoardPaper(state: Pick<InkPreferences, 'boardPaper'>, doc?: InkDocument | null): PaperConfig {
  return doc?.paperOverride ?? doc?.paper ?? state.boardPaper;
}

export function resolveScratchpadPaper(state: Pick<InkPreferences, 'boardPaper'>, doc?: InkDocument | null): PaperConfig {
  return doc?.scratchpadPaperOverride ?? state.boardPaper;
}

export function hasBoardPaperOverride(doc?: InkDocument | null): boolean {
  return Boolean(doc?.paperOverride ?? doc?.paper);
}

export function hasScratchpadPaperOverride(doc?: InkDocument | null): boolean {
  return Boolean(doc?.scratchpadPaperOverride);
}

export function selectScratchpadPaper(state: InkStore): PaperConfig {
  return resolveScratchpadPaper(state, state.documents.find((doc) => doc.id === state.activeTabId));
}

export function selectActiveLayers(state: InkStore): LayerMeta[] {
  return selectDocumentLayers(state, state.activeTabId);
}

export function selectDocumentLayers(state: InkStore, docId: string | null): LayerMeta[] {
  return normalizeLayers(state.documents.find((doc) => doc.id === docId)?.layers ?? state.layers);
}

export const AI_AUTHOR_KEY = 'via:mcp';

/** Build one predicate per filter change, shared by canvas, selection and eraser. */
export function authorFilterHelper(hiddenAuthorIds: readonly string[], layers: readonly LayerMeta[]) {
  if (!hiddenAuthorIds.length) return () => true;
  const hidden = new Set(hiddenAuthorIds);
  const hideAi = hidden.has(AI_AUTHOR_KEY);
  const aiLayers = new Set(layers.filter((layer) => layer.isAiLayer).map((layer) => layer.id));
  return (stroke: Stroke): boolean => {
    if (stroke.authorUserId && hidden.has(stroke.authorUserId)) return false;
    if (!hideAi) return true;
    // Remote strokes may arrive before the document's AI layer metadata.
    if (stroke.via === 'mcp' || stroke.layerId?.startsWith('ai-')) return false;
    return !aiLayers.has(resolveStrokeLayerId(stroke, layers));
  };
}

function editableStrokeLayers(state: InkStore, targetId: CanvasTargetId): (stroke: Stroke) => boolean {
  const layers = selectDocumentLayers(state, documentIdForTarget(targetId));
  const writable = new Set(layers.filter(isWritableLayer).map(({ id }) => id));
  const visible = authorFilterHelper(state.hiddenAuthorIds, layers);
  return (stroke) => visible(stroke) && writable.has(resolveStrokeLayerId(stroke, layers));
}

function entityLayerId(entity: InkEntity<InkCollection>, layers: LayerMeta[]): LayerId {
  if ('brush' in entity) return resolveStrokeLayerId(entity, layers);
  if ('content' in entity) return resolveNoteLayerId(entity, layers);
  return resolveImageLayerId(entity, layers);
}

function layerSnapshot(state: InkStore, docId: string | null): LayerSnapshot {
  const doc = state.documents.find(({ id }) => id === docId);
  const { layerMode, activeLayerId } = doc ?? state;
  return { layers: selectDocumentLayers(state, docId), layerMode, activeLayerId };
}

function diffLayerLists(beforeLayers: readonly LayerMeta[], afterLayers: readonly LayerMeta[]): Set<LayerId> {
  const beforeMap = new Map(beforeLayers.map((layer) => [layer.id, layer]));
  const afterMap = new Map(afterLayers.map((layer) => [layer.id, layer]));
  const changed = new Set<LayerId>();
  for (const [id, layer] of beforeMap) {
    if (!afterMap.has(id) || !sameValue(layer, afterMap.get(id))) changed.add(id);
  }
  for (const id of afterMap.keys()) {
    if (!beforeMap.has(id)) changed.add(id);
  }
  return changed;
}

function computeLayerDelta(docId: string | null, before: LayerSnapshot, after: LayerSnapshot, coalesceKey?: string): LayerStateEdit {
  const beforeLayers = before.layers ?? [];
  const afterLayers = after.layers ?? [];
  const beforeById = new Map(beforeLayers.map((layer, index) => [layer.id, { layer, index }]));
  const afterById = new Map(afterLayers.map((layer, index) => [layer.id, { layer, index }]));
  const added: LayerDeltaAdded[] = [];
  const removed: LayerDeltaRemoved[] = [];
  const patched: LayerDeltaPatched[] = [];
  for (let index = 0; index < afterLayers.length; index++) {
    const layer = afterLayers[index];
    const prev = beforeById.get(layer.id);
    if (!prev) added.push({ layer, index });
    else if (!sameValue(prev.layer, layer)) patched.push({ id: layer.id, before: prev.layer, after: layer });
  }
  for (let index = 0; index < beforeLayers.length; index++) {
    const layer = beforeLayers[index];
    if (!afterById.has(layer.id)) removed.push({ layer, index });
  }
  let reordered: LayerDeltaReordered | undefined;
  if (!added.length && !removed.length && beforeLayers.length === afterLayers.length) {
    let lo = 0;
    while (lo < beforeLayers.length && beforeLayers[lo].id === afterLayers[lo].id) lo++;
    let hi = beforeLayers.length - 1;
    while (hi > lo && beforeLayers[hi].id === afterLayers[hi].id) hi--;
    if (lo < hi) {
      if (beforeLayers[lo].id === afterLayers[hi].id) {
        reordered = { id: beforeLayers[lo].id, fromIndex: lo, toIndex: hi };
      } else if (beforeLayers[hi].id === afterLayers[lo].id) {
        reordered = { id: beforeLayers[hi].id, fromIndex: hi, toIndex: lo };
      }
    }
  }
  const affected = new Set<LayerId>();
  for (const { layer } of added) affected.add(layer.id);
  for (const { layer } of removed) affected.add(layer.id);
  for (const { id } of patched) affected.add(id);
  if (reordered) affected.add(reordered.id);
  return {
    collection: 'layers',
    docId,
    added,
    removed,
    patched,
    ...(reordered ? { reordered } : {}),
    ...(before.layerMode !== after.layerMode ? { layerMode: { before: before.layerMode, after: after.layerMode } } : {}),
    ...(before.activeLayerId !== after.activeLayerId ? { activeLayerId: { before: before.activeLayerId, after: after.activeLayerId } } : {}),
    affectedLayerIds: [...affected],
    ...(coalesceKey ? { coalesceKey, timestamp: Date.now() } : {}),
  };
}

function isEmptyLayerEdit(edit: LayerStateEdit): boolean {
  return !edit.added.length && !edit.removed.length && !edit.patched.length && !edit.reordered &&
    !edit.layerMode && !edit.activeLayerId;
}

function coalesceLayerEdit(last: LayerStateEdit, next: LayerStateEdit): LayerStateEdit {
  const patchedById = new Map<LayerId, LayerDeltaPatched>(last.patched.map((entry) => [entry.id, entry]));
  for (const entry of next.patched) {
    const prev = patchedById.get(entry.id);
    patchedById.set(entry.id, prev ? { id: entry.id, before: prev.before, after: entry.after } : entry);
  }
  const patched = [...patchedById.values()].filter((entry) => !sameValue(entry.before, entry.after));
  const affected = new Set<LayerId>([...last.affectedLayerIds, ...next.affectedLayerIds]);
  const layerMode = last.layerMode || next.layerMode
    ? { before: (last.layerMode ?? next.layerMode)!.before, after: (next.layerMode ?? last.layerMode)!.after }
    : undefined;
  const activeLayerId = last.activeLayerId || next.activeLayerId
    ? { before: (last.activeLayerId ?? next.activeLayerId)!.before, after: (next.activeLayerId ?? last.activeLayerId)!.after }
    : undefined;
  return {
    ...next,
    added: [...last.added, ...next.added],
    removed: [...last.removed, ...next.removed],
    patched,
    reordered: next.reordered ?? last.reordered,
    ...(layerMode && layerMode.before !== layerMode.after ? { layerMode } : {}),
    ...(activeLayerId && activeLayerId.before !== activeLayerId.after ? { activeLayerId } : {}),
    affectedLayerIds: [...affected],
  };
}

function applyLayerDelta(current: LayerSnapshot, edit: LayerStateEdit, reverse: boolean): LayerSnapshot {
  let layers = [...(current.layers ?? [])];
  let layersChanged = false;
  const toRemove = reverse ? edit.added : edit.removed;
  const toInsert = reverse ? edit.removed : edit.added;
  if (toRemove.length) {
    const removeIds = new Set(toRemove.map(({ layer }) => layer.id));
    layers = layers.filter(({ id }) => !removeIds.has(id));
    layersChanged = true;
  }
  if (toInsert.length) {
    const sorted = [...toInsert].sort((a, b) => a.index - b.index);
    for (const { layer, index } of sorted) {
      if (!layers.some(({ id }) => id === layer.id)) {
        layers.splice(Math.min(Math.max(0, index), layers.length), 0, layer);
        layersChanged = true;
      }
    }
  }
  if (edit.patched.length) {
    const patchById = new Map(edit.patched.map((entry) => [entry.id, reverse ? entry.before : entry.after]));
    layers = layers.map((layer) => patchById.get(layer.id) ?? layer);
    layersChanged = true;
  }
  if (edit.reordered) {
    const { id, fromIndex, toIndex } = edit.reordered;
    const targetIndex = reverse ? fromIndex : toIndex;
    const currentIndex = layers.findIndex((layer) => layer.id === id);
    if (currentIndex >= 0) {
      const [moved] = layers.splice(currentIndex, 1);
      layers.splice(Math.min(Math.max(0, targetIndex), layers.length), 0, moved);
      layersChanged = true;
    }
  }
  const patch: LayerSnapshot = {};
  if (layersChanged) patch.layers = layers;
  if (edit.layerMode) patch.layerMode = reverse ? edit.layerMode.before : edit.layerMode.after;
  if (edit.activeLayerId) {
    const desired = reverse ? edit.activeLayerId.before : edit.activeLayerId.after;
    patch.activeLayerId = desired === undefined || layers.some(({ id }) => id === desired)
      ? desired : resolveManualLayer(layers)?.id;
  } else if (current.activeLayerId && toRemove.some(({ layer }) => layer.id === current.activeLayerId)) {
    patch.activeLayerId = resolveManualLayer(layers)?.id;
  }
  return patch;
}

function layerEditConflicts(edit: LayerStateEdit, changedLayersByDoc?: ReadonlyMap<string, ReadonlySet<LayerId>>): boolean {
  if (!changedLayersByDoc?.size || !edit.docId || !edit.affectedLayerIds.length) return false;
  const changed = changedLayersByDoc.get(edit.docId);
  return Boolean(changed && edit.affectedLayerIds.some((id) => changed.has(id)));
}

function toolSnapshot({ activeTool, activeBrushPreset, activeWheelSlotIndex }: InkStore): ToolSnapshot {
  return { activeTool, activeBrushPreset, activeWheelSlotIndex };
}

function isSelectionTool(tool: InkTool): boolean {
  return tool === 'select-lasso' || tool === 'select-rect';
}

function sameSelection(before: readonly string[], after: readonly string[]): boolean {
  if (before.length !== after.length) return false;
  const ids = new Set(before);
  return after.every((id) => ids.has(id));
}

function selectionByTargetWith(state: InkStore, targetId: CanvasTargetId, ids: string[]): InkStore['selectionByTarget'] {
  const next = { ...state.selectionByTarget };
  if (ids.length) next[targetId] = ids;
  else delete next[targetId];
  return next;
}

function editableSelectionIds(state: InkStore, targetId: CanvasTargetId, ids: readonly string[]): string[] {
  if (!ids.length) return [];
  const wanted = new Set(ids);
  const existing = new Set<string>();
  const layers = selectDocumentLayers(state, documentIdForTarget(targetId));
  const writable = new Set(layers.filter(isWritableLayer).map(({ id }) => id));
  const visible = authorFilterHelper(state.hiddenAuthorIds, layers);
  const chunk = getChunkStoreEngineForTarget(targetId);
  if (chunk) for (const id of wanted) if (chunk.hasStroke(id)) existing.add(id);
  for (const collection of inkCollections) {
    if (chunk && collection === 'strokesByTarget') continue;
    for (const entity of state[collection][targetId] ?? []) {
      if (!wanted.has(entity.id) || ('brush' in entity && !visible(entity))) continue;
      if (writable.has(entityLayerId(entity, layers))) existing.add(entity.id);
    }
  }
  for (const anchor of getSpatialLinksForTarget(linksForTarget(state.spatialLinks, targetId), targetId)) {
    if (!isDocRefSpatialLink(anchor.link)) existing.add(spatialAnchorSelectionId(anchor));
  }
  return ids.filter((id) => existing.has(id));
}

function activeBrushFields(brush: BrushPreset) {
  return {
    activeColor: brush.color,
    activeSize: brush.size,
    activeOpacity: brush.opacity,
    engineeringSubMode: brush.engineeringSubMode ?? 'dashed' as const,
    eraserMode: brush.eraserMode ?? 'partial' as const,
  };
}

function wheelStateFields(wheel: WorkspaceToolWheel) {
  const { wheelSlots, brushSlots, activeTool, activeBrushId, activeToolSetId, activeWheelSlotIndex = -1 } = wheel;
  const slot = wheelSlots[activeWheelSlotIndex];
  const activeBrush = brushSlots.find(({ id }) => id === activeBrushId) ?? brushSlots[0] ?? defaultBrushes[0];
  const eraser = brushSlots.find(({ kind }) => kind === 'eraser') ?? DEFAULT_ERASER;
  const activeBrushPreset = slot?.kind === 'tool' && slot.tool === 'eraser'
    ? { ...eraser, size: slot.eraserSize ?? eraser.size, eraserMode: slot.eraserMode ?? eraser.eraserMode }
    : activeBrush;
  return {
    wheelSlots, brushSlots, activeTool, activeBrushPreset, activeToolSetId, activeWheelSlotIndex,
    clipMode: activeTool === 'clip',
    shapeConfig: slot?.kind === 'shape' ? slot.shapeConfig : { ...DEFAULT_SHAPE_CONFIG },
    laserConfig: slot?.kind === 'tool' && slot.laserConfig ? slot.laserConfig : { ...DEFAULT_LASER_CONFIG },
    ...activeBrushFields(activeBrushPreset),
  };
}

function normalizePageCount(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
}

function normalizePage(page: number, pageCount: number): number {
  const clampedPage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
  return pageCount > 0 ? Math.min(clampedPage, pageCount) : clampedPage;
}

function emptyPendingEntities(): PendingEntities {
  return { strokesByTarget: new Map(), notesByTarget: new Map(), clipsByTarget: new Map(), docRefsByTarget: new Map(), imagesByTarget: new Map(),
    pageFramesByTarget: new Map(), spatialLinks: new Map(), toolSets: new Map() };
}

function mergePendingRows<T extends { id: string }>(rows: T[], pending: Map<string, T | null>): T[] {
  return [...rows.filter(({ id }) => !pending.has(id)), ...[...pending.values()].filter((row): row is T => row !== null)];
}

function queueChanges<T extends { id: string }>(
  queue: Map<string, T | null>,
  removed: Positioned<T>[],
  inserted: Positioned<T>[],
): void {
  for (const { entity } of removed) queue.set(entity.id, null);
  for (const { entity } of inserted) queue.set(entity.id, entity);
}

function strokeEraseEdit(strokes: readonly Stroke[], replacementFor: (stroke: Stroke) => Stroke[] | undefined): TargetEdit<'strokesByTarget'> {
  const removed: Positioned<Stroke>[] = [];
  const inserted: Positioned<Stroke>[] = [];
  let next = 0;
  strokes.forEach((entity, index) => {
    const slices = replacementFor(entity);
    if (!slices) {
      next++;
      return;
    }
    removed.push({ entity, index });
    for (const slice of slices) inserted.push({ entity: slice, index: next++ });
  });
  return { collection: 'strokesByTarget', removed, inserted };
}

export function applyChanges<T extends { id: string }>(
  items: T[] | undefined,
  removed: Positioned<T>[],
  inserted: Positioned<T>[],
  sourceIds?: ReadonlySet<string>,
): T[] {
  const source = items ?? [];
  if (sourceIds && !removed.length && inserted.length && inserted.every(({ entity, index }, position) =>
    index === source.length + position && !sourceIds.has(entity.id))) {
    return source.concat(inserted.map(({ entity }) => entity));
  }

  const replacedIds = new Set<string>();
  for (let position = 0; position < removed.length; position += 1) replacedIds.add(removed[position].entity.id);
  for (let position = 0; position < inserted.length; position += 1) replacedIds.add(inserted[position].entity.id);

  const survivors: T[] = [];
  for (let position = 0; position < source.length; position += 1) {
    const item = source[position];
    if (!replacedIds.has(item.id)) survivors.push(item);
  }
  if (inserted.length === 0) return survivors;

  const result: T[] = [];
  let survivorIndex = 0;
  for (let position = 0; position < inserted.length; position += 1) {
    const { entity, index } = inserted[position];
    if (index < result.length || index < 0 || !Number.isInteger(index)) {
      while (survivorIndex < survivors.length) result.push(survivors[survivorIndex++]);
      for (let remaining = position; remaining < inserted.length; remaining += 1) {
        result.splice(inserted[remaining].index, 0, inserted[remaining].entity);
      }
      return result;
    }
    const targetSurvivors = Math.min(index - result.length, survivors.length - survivorIndex);
    for (let count = 0; count < targetSurvivors; count += 1) result.push(survivors[survivorIndex++]);
    result.push(entity);
  }
  while (survivorIndex < survivors.length) result.push(survivors[survivorIndex++]);
  return result;
}

function compareTargetRows(left: TargetRows, right: TargetRows): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
}

function groupTargetRows<T extends TargetRows>(rows: T[]): ByTarget<T> {
  const items: ByTarget<T> = {};
  rows.sort(compareTargetRows);
  for (const row of rows) (items[row.targetId] ??= []).push(row);
  return items;
}

function rebaseHistory(
  history: Record<string, TargetBatchEdit[][]>,
  prefixLengths: Record<InkCollection, Record<CanvasTargetId, number>>,
  targetScoped: boolean,
): Record<string, TargetBatchEdit[][]> {
  if (!Object.values(prefixLengths).some((lengths) => Object.keys(lengths).length)) return history;
  return mapHistoryBatches(history, (edit, key) => {
    if (!(edit.collection in prefixLengths)) return edit;
    const entityEdit = edit as TargetEdit;
    const targetId = entityEdit.targetId ?? (targetScoped ? key as CanvasTargetId : undefined);
    const offset = targetId ? prefixLengths[entityEdit.collection][targetId] ?? 0 : 0;
    if (offset === 0) return edit;
    return {
      ...entityEdit,
      removed: entityEdit.removed.map((slot) => ({ ...slot, index: slot.index + offset })),
      inserted: entityEdit.inserted.map((slot) => ({ ...slot, index: slot.index + offset })),
    } as TargetEdit;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface WorkspaceCacheEntry {
  request: number;
  pins: number;
  scope?: WorkspaceContentScope;
  targets?: Set<CanvasTargetId>;
  inFlight?: Promise<void>;
  deleted?: boolean;
  remoteRows?: PendingEntities;
  remoteDocumentIds?: Set<string>;
  layersByDoc?: Map<string, LayerMeta[]>;
}

interface WorkspaceCache {
  entries: Map<string, WorkspaceCacheEntry>;
  activeId: string | null;
  metadataInFlight?: Promise<void>;
}

export const useInkStore = create<InkStore>()((set, get, api) => {
  const strokeInterner = createStrokeInterner();
  const backgroundEvictionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let previewRequest = 0;
  let toolBeforeClip: (Pick<InkStore, 'activeTool' | 'activeBrushPreset'> & { slotId?: string }) | undefined;
  let pendingEntities = emptyPendingEntities();
  let writingEntities: PendingEntities | undefined;
  const streamLocalEdits = new Map<string, Set<string>>();
  let pendingTargets = new Set<CanvasTargetId>();
  let pendingClipCreations = new Map<string, PdfClipCard>();
  let pendingLinkWorkspaces = new Set<string>();
  let pendingOps = new Map<string, SyncOperation>();
  // Keep rebased timestamps and tombstones available to history entries without replacing live row objects.
  const entityTimestampFloors = new WeakMap<VersionedEntity, number>();
  let pendingPreferences: Partial<InkPreferences> = {};
  let pendingWorkspaceSettingsPatch: Partial<WorkspaceSettings> | undefined;
  let pendingWorkspaceSettingsAuthWrite = false;
  let workspaceSettingsAuthRevision = 0;
  let pendingSettingsMigration = false;
  let pendingToolWheel: WorkspaceToolWheel | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelDeferredPersistence: (() => void) | undefined;
  let workspaceCaches = new WeakMap<typeof inkDb, WorkspaceCache>();
  let flushInFlight: Promise<void> | undefined;
  let contentRevision = 0;
  let popoutCheckpoint: PopoutInkCheckpoint | undefined;
  let checkpointInFlight: CheckpointBatch | undefined;
  let pdfJumpNonce = 0;
  const eraseSessions = new Map<CanvasTargetId, EraseSession>();
  const targetStrokeIndexes = new Map<CanvasTargetId, CachedStrokeIndex>();
  const erasePreviewListeners = new Map<CanvasTargetId, Set<ErasePreviewListener>>();
  const chunkHistorySeq = new WeakMap<object, number>();

  function runChunkOperation(targetId: CanvasTargetId, operation: (engine: ClientChunkStoreEngine) => void | Promise<void>,
    recordHistory = true, onCommit?: (lsn: number | undefined) => void): void {
    const seq = recordHistory ? ++historySeq : 0;
    let reported = false;
    void enqueueChunkTargetOperation(targetId, async (engine) => {
      if (!canEditWorkspaceContent()) return;
      const previous = engine.undoManager.undoTop;
      const previousLsn = onCommit ? engine.currentLsn : undefined;
      await operation(engine);
      if (onCommit) {
        reported = true;
        onCommit(engine.currentLsn !== previousLsn ? engine.currentLsn : undefined);
      }
      const next = engine.undoManager.undoTop;
      if (recordHistory && next && next !== previous) {
        chunkHistorySeq.set(next, seq);
        const state = get();
        const workspaceId = historyWorkspaceId(state, targetId);
        const redoByTarget = { ...state.redoByTarget };
        const workspaceRedoById = { ...state.workspaceRedoById };
        deleteHistoryKey(redoByTarget, targetId);
        deleteHistoryKey(workspaceRedoById, workspaceId);
        set({ redoByTarget, workspaceRedoById });
      } else set({});
    }).then(() => { if (!reported) onCommit?.(undefined); }, (error: unknown) => {
      set({ persistenceError: errorMessage(error) });
      if (!reported) onCommit?.(undefined);
    });
  }

  async function editableChunkStrokes(engine: ClientChunkStoreEngine, ids: Iterable<string>): Promise<Stroke[]> {
    const editable = editableStrokeLayers(get(), engine.targetId);
    const rows = await Promise.all([...new Set(ids)].filter((id) => engine.hasStroke(id)).map((id) => engine.getStroke(id)));
    return rows.filter((row): row is Stroke => Boolean(row && editable(row)));
  }

  const setStoreState = api.setState;
  api.setState = ((state: Parameters<typeof setStoreState>[0], replace?: boolean) => {
    if (replace && state === api.getInitialState()) {
      resetTrackedStrokeHeap();
      for (const evictionTimer of backgroundEvictionTimers.values()) clearTimeout(evictionTimer);
      backgroundEvictionTimers.clear();
      workspaceCaches = new WeakMap();
      const sessions = [...eraseSessions];
      for (const [targetId] of sessions) discardEraseSession(targetId);
      targetStrokeIndexes.clear();
      setStoreState(state, true);
      for (const [targetId, session] of sessions) resetPublishedErasePreview(targetId, session);
    } else if (replace) {
      resetTrackedStrokeHeap();
      skipTrackedStrokeHeapUpdate = true;
      try { setStoreState(state, true); } finally { skipTrackedStrokeHeapUpdate = false; }
    } else {
      setStoreState((previous) => {
        const patch = typeof state === 'function' ? state(previous) : state;
        if (patch === previous || inkDb !== personalInkDb || (!patch.documents && !patch.folders)) return patch;
        const session = patch.workspaceSettings ?? previous.workspaceSettings;
        return { ...patch,
          ...(patch.documents && { documents: accountCacheBlocked() ? [] : filterAccountDocuments(patch.documents, session) }),
          ...(patch.folders && { folders: accountCacheBlocked() ? [] : filterAccountFolders(patch.folders, session) }),
        };
      });
    }
  }) as typeof setStoreState;

  function clearAccountWorkspaceMemory(): void {
    clearChunkStoreEngineRegistrations();
    for (const evictionTimer of backgroundEvictionTimers.values()) clearTimeout(evictionTimer);
    backgroundEvictionTimers.clear();
    workspaceCaches.delete(inkDb);
    contentRevision++;
    previewRequest++;
    streamLocalEdits.clear();
    for (const [targetId, session] of eraseSessions) {
      discardEraseSession(targetId);
      resetPublishedErasePreview(targetId, session);
    }
    targetStrokeIndexes.clear();
    set({
      ...initialLibrary, strokesByTarget: {}, notesByTarget: {}, clipsByTarget: {}, docRefsByTarget: {},
      pageFramesByTarget: {}, imagesByTarget: {}, undoByTarget: {}, redoByTarget: {},
      workspaceUndoById: {}, workspaceRedoById: {}, selectionByTarget: {}, erasePreviewByTarget: {},
      spatialLinks: [], linkingDraft: null, reboxingLink: null, workspaceSnapshots: [], timeMachinePreview: null,
      timeMachineOpen: false, hydratedWorkspaceIds: [], hydratingWorkspaceIds: [], activePdfName: null,
      activePdfDocId: null, scratchpadPinnedPageId: null, pdfPageCount: 0, pdfCurrentPage: 1, pdfJumpRequest: null,
      navHistory: [], pendingRemoteHandoff: null, recentAiBatch: null,
      isSharedWorkspace: false, workspaceOwnerUserId: null, lastToolWheelBeforePreset: null, lastActiveToolWheel: null,
      ...wheelStateFields(buildToolWheelFromStore(defaultPreferences)),
    });
    invalidateAnchorPreviewCache();
  }

  function discardPrivatePendingEdits(localIds: ReadonlySet<string>): void {
    for (const [key, op] of pendingOps) {
      if (localIds.has(op.documentId)) continue;
      pendingOps.delete(key);
      if (op.collection === 'spatialLinks') pendingEntities.spatialLinks.delete(op.entityId);
      else if (op.collection === 'toolPresets') pendingEntities.toolSets.delete(op.entityId);
      else if (['strokes', 'notes', 'clips', 'docRefs', 'pageFrames', 'images'].includes(op.collection)) {
        const collection = `${op.collection}ByTarget` as InkCollection;
        pendingEntities[collection].delete(op.entityId);
      }
    }
    for (const target of pendingTargets) if (!localIds.has(documentIdForTarget(target))) pendingTargets.delete(target);
    for (const [id, clip] of pendingClipCreations) {
      if (!localIds.has(documentIdForTarget(clip.targetId))) pendingClipCreations.delete(id);
    }
    for (const id of pendingLinkWorkspaces) if (!localIds.has(id)) pendingLinkWorkspaces.delete(id);
    pendingToolWheel = undefined;
  }

  function workspaceCache(db = inkDb): WorkspaceCache {
    const existing = workspaceCaches.get(db);
    if (existing) return existing;
    const cache: WorkspaceCache = { entries: new Map(), activeId: null };
    workspaceCaches.set(db, cache);
    return cache;
  }

  function workspaceEntry(cache: WorkspaceCache, workspaceId: string): WorkspaceCacheEntry {
    const existing = cache.entries.get(workspaceId);
    if (existing) return existing;
    const entry: WorkspaceCacheEntry = { request: 0, pins: 0 };
    cache.entries.set(workspaceId, entry);
    return entry;
  }

  function notifyErasePreview(targetId: CanvasTargetId, changes: readonly ErasePreviewChange[]): void {
    if (!changes.length) return;
    for (const listener of erasePreviewListeners.get(targetId) ?? []) listener(changes);
  }

  function publishErasePreview(targetId: CanvasTargetId, session: EraseSession): void {
    session.frame = undefined;
    if (eraseSessions.get(targetId) !== session) return;
    const changes: ErasePreviewChange[] = [];
    if (erasePreviewListeners.has(targetId)) {
      for (const [original, change] of session.pending) {
        changes.push({ original, previous: change.previous ?? [original],
          current: session.replacements.get(original) ?? [original],
          removed: [...change.removed], inserted: [...change.inserted] });
      }
    }
    session.pending.clear();
    notifyErasePreview(targetId, changes);
  }

  function getPublishedErasePreview(targetId: CanvasTargetId): EraseReplacements | undefined {
    const session = eraseSessions.get(targetId);
    if (!session?.replacements.size) return undefined;
    if (!session.pending.size) return session.replacements;
    // Only a new consumer or a changed committed source needs a snapshot.
    const published = new Map(session.replacements);
    for (const [original, { previous }] of session.pending) {
      if (previous) published.set(original, previous);
      else published.delete(original);
    }
    return published.size ? published : undefined;
  }

  function discardEraseSession(targetId: CanvasTargetId): EraseSession | undefined {
    const session = eraseSessions.get(targetId);
    if (!session) return undefined;
    eraseSessions.delete(targetId);
    if (session.frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(session.frame);
    return session;
  }

  function resetPublishedErasePreview(targetId: CanvasTargetId, session: EraseSession): void {
    if (!erasePreviewListeners.has(targetId)) return;
    const changes: ErasePreviewChange[] = [];
    for (const [original, fragments] of session.replacements) {
      const pending = session.pending.get(original);
      const previous = pending ? pending.previous : fragments;
      if (previous) changes.push({ original, previous, current: [original], removed: previous, inserted: [original] });
    }
    notifyErasePreview(targetId, changes);
  }

  function syncTargetStrokeIndex(targetId: CanvasTargetId, source: Stroke[] | undefined): CachedStrokeIndex {
    const existing = targetStrokeIndexes.get(targetId);
    if (!existing) {
      const created: CachedStrokeIndex = { source, index: new StrokeSpatialIndex(source) };
      targetStrokeIndexes.set(targetId, created);
      return created;
    }
    if (existing.source !== source) {
      const { removed, inserted } = getIncrementalStrokeChanges(existing.source, source ?? []);
      for (const stroke of removed) existing.index.remove(stroke.id);
      for (const stroke of inserted) existing.index.insert(stroke);
      existing.source = source;
    }
    return existing;
  }

  function revertEraseSessionIndex(session: EraseSession): void {
    if (!session.replacements.size) return;
    for (const [original, fragments] of session.replacements) {
      for (const fragment of fragments) session.index.remove(fragment.id);
      if (!session.removedOriginals?.has(original)) session.index.insert(original);
    }
  }

  function clearErasePreview(targetId: CanvasTargetId, revertIndex = true, preserveFinishing = false, publishReset = true): void {
    const session = discardEraseSession(targetId);
    if (session?.chunk && !(preserveFinishing && session.finishing)) session.cancelled = true;
    if (session && revertIndex) revertEraseSessionIndex(session);
    if (session && get().hydratedWorkspaceIds.length > MAX_HYDRATED_WORKSPACES) {
      scheduleWorkspaceLimit(workspaceCache());
    }
    if (get().erasePreviewByTarget[targetId]) {
      const preview = { ...get().erasePreviewByTarget };
      delete preview[targetId];
      set({ erasePreviewByTarget: preview });
    }
    if (session && publishReset) resetPublishedErasePreview(targetId, session);
  }

  function applyEraseCandidates(targetId: CanvasTargetId, session: EraseSession, candidates: Iterable<Stroke>,
    points: readonly Point[], radius: number, mode: EraserMode): void {
    const state = get();
    const layers = editableStrokeLayers(state, targetId);
    let eraserBatch: EraserSegmentIndex | undefined;
    for (const stroke of candidates) {
      if (!layers(stroke)) continue;
      eraserBatch ??= createEraserSegmentIndex(points);
      const slices = sliceStrokeByEraserBatch(stroke, eraserBatch, radius + stroke.brush.size * .25);
      if (slices.length === 1 && slices[0] === stroke) continue;

      const original = session.owners.get(stroke) ?? stroke;
      const previous = session.replacements.get(original);
      let change = session.pending.get(original);
      if (!change) {
        change = { previous, removed: new Set(), inserted: new Set() };
        session.pending.set(original, change);
      }
      if (!change.inserted.delete(stroke)) change.removed.add(stroke);

      const fragments = mode === 'partial' ? slices.map((slice) =>
        slice.pointerType ? { ...slice, bbox: strokeBounds(slice) } : slice) : [];
      const remaining: Stroke[] = [];
      for (const part of previous ?? [stroke]) {
        if (part === stroke) {
          for (const fragment of fragments) remaining.push(fragment);
        } else remaining.push(part);
      }
      session.replacements.set(original, remaining);
      session.chunkEditedIds?.add(original.id);
      session.index.remove(stroke.id);
      for (const fragment of fragments) {
        session.owners.set(fragment, original);
        session.index.insert(fragment);
        change.inserted.add(fragment);
      }
    }
    if (eraseSessions.get(targetId) !== session || !session.pending.size || session.frame !== undefined) return;
    if (!state.erasePreviewByTarget[targetId]) {
      set({ erasePreviewByTarget: { ...get().erasePreviewByTarget, [targetId]: session.replacements } });
    }
    if (eraseSessions.get(targetId) !== session) return;
    if (typeof requestAnimationFrame === 'function') {
      session.frame = requestAnimationFrame(() => publishErasePreview(targetId, session));
    } else publishErasePreview(targetId, session);
  }

  function hasPendingRoomStroke(): boolean {
    const { connectionStatus, workspaceId } = useCollabStore.getState();
    if (connectionStatus !== 'connected' || !workspaceId || !pendingEntities.strokesByTarget.size) return false;
    const scope = workspaceContentScope(workspaceId, get().documents);
    for (const op of pendingOps.values()) {
      if (op.collection === 'strokes' && scope.docIds.has(op.documentId)) return true;
    }
    return false;
  }

  function cancelScheduledPersistence(): void {
    clearTimeout(timer);
    timer = undefined;
    cancelDeferredPersistence?.();
    cancelDeferredPersistence = undefined;
  }

  function schedulePersistence(): void {
    cancelScheduledPersistence();
    if (hasPendingRoomStroke()) {
      // The existing single writer drains edits made during a write and retries failed batches on the next flush.
      void flushInkOnly().catch(() => undefined);
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (isWritingFrozen() && !hasPendingRoomStroke()) {
        cancelDeferredPersistence = deferDuringWritingFreeze('ink-persistence', () => {
          cancelDeferredPersistence = undefined;
          void get().flushPersistence().catch(() => undefined);
        });
      } else {
        void get().flushPersistence().catch(() => undefined);
      }
    }, persistenceDelayMs);
  }

  function saveDocumentPatch(docId: string, patch: Parameters<typeof updateDocument>[1], staged?: Partial<InkStore>): void {
    const documents = staged?.documents ?? get().documents;
    const doc = documents.find(({ id }) => id === docId);
    if (!doc) return;
    void updateDocument(docId, patch, true, staged && {
      current: doc,
      update: (next) => { staged.documents = documents.map((entry) => entry === doc ? next : entry); },
    }).catch(() => undefined);
  }

  function savePreferences(patch: Partial<InkPreferences>, staged?: Partial<InkStore>, workspaceSettingsAuthWrite?: boolean): void {
    const previous = staged ? { ...get(), ...staged } : get();
    const { workspaceSettings: workspaceSettingsPatch, ...otherPreferences } = patch;
    const writesAuthTokens = workspaceSettingsAuthWrite ?? (workspaceSettingsPatch !== undefined &&
      ('authToken' in workspaceSettingsPatch || 'refreshToken' in workspaceSettingsPatch));
    if (writesAuthTokens) workspaceSettingsAuthRevision += 1;
    const normalizedPatch: Partial<InkPreferences> = workspaceSettingsPatch
      ? { ...otherPreferences, workspaceSettings: { ...previous.workspaceSettings, ...workspaceSettingsPatch } as WorkspaceSettings }
      : otherPreferences;
    const wheelChanged = 'wheelSlots' in patch || 'brushSlots' in patch || 'activeTool' in patch ||
      'activeBrushPreset' in patch || 'activeWheelSlotIndex' in patch;
    if (Object.keys(otherPreferences).length) pendingPreferences = { ...pendingPreferences, ...otherPreferences };
    if (workspaceSettingsPatch) {
      pendingWorkspaceSettingsPatch = { ...(pendingWorkspaceSettingsPatch ?? {}), ...workspaceSettingsPatch };
      pendingWorkspaceSettingsAuthWrite ||= writesAuthTokens;
    }
    if (wheelChanged) {
      const wheel = buildToolWheelFromStore({ ...previous, ...normalizedPatch });
      if (wheel.activeTool === 'clip' && previous.activeTool !== 'clip') {
        const { activeTool, activeWheelSlotIndex, activeBrushPreset, wheelSlots } = previous;
        toolBeforeClip = { activeTool, activeBrushPreset, slotId: wheelSlots[activeWheelSlotIndex]?.slotId };
      } else if (wheel.activeTool !== 'clip') toolBeforeClip = undefined;
      const fields = { ...normalizedPatch, ...wheelStateFields(wheel) };
      if (staged) Object.assign(staged, fields);
      else set(fields);
      persistToolWheel(wheel, staged);
    } else if (staged) Object.assign(staged, normalizedPatch);
    else set(normalizedPatch);
    schedulePersistence();
  }

  function queueWorkspaceSettingsPatch(patch: Partial<WorkspaceSettings>, writesAuthTokens: boolean): void {
    if (writesAuthTokens) workspaceSettingsAuthRevision += 1;
    pendingWorkspaceSettingsPatch = { ...(pendingWorkspaceSettingsPatch ?? {}), ...patch };
    pendingWorkspaceSettingsAuthWrite ||= writesAuthTokens;
    schedulePersistence();
  }

  function clearPendingWorkspaceTokenWrite(): void {
    workspaceSettingsAuthRevision += 1;
    pendingWorkspaceSettingsAuthWrite = false;
    if (!pendingWorkspaceSettingsPatch) return;
    const { authToken: _authToken, refreshToken: _refreshToken, ...nonTokenPatch } = pendingWorkspaceSettingsPatch;
    pendingWorkspaceSettingsPatch = Object.keys(nonTokenPatch).length ? nonTokenPatch : undefined;
  }

  function persistToolWheel(wheel = buildToolWheelFromStore(get()), staged?: Partial<InkStore>): void {
    const state = staged ? { ...get(), ...staged } : get();
    pendingPreferences = {
      ...pendingPreferences,
      wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots, activeTool: wheel.activeTool,
      activeWheelSlotIndex: wheel.activeWheelSlotIndex, activeBrushPreset: state.activeBrushPreset,
    };
    pendingToolWheel = wheel;
    const lastActiveToolWheel = cloneToolWheel(wheel);
    if (staged) staged.lastActiveToolWheel = lastActiveToolWheel;
    else set({ lastActiveToolWheel });
    if (state.activeTabId && useCollabStore.getState().mode !== 'guest') {
      saveDocumentPatch(state.activeTabId, { toolWheel: wheel }, staged);
    }
  }

  function loadWorkspaceToolWheel(wheel: WorkspaceToolWheel): void {
    toolBeforeClip = undefined;
    set(wheelStateFields(cloneToolWheel(wheel)));
  }

  function wheelSlotPatch(index: number, wheel: WorkspaceToolWheel, current: BrushPreset): Partial<InkPreferences> | undefined {
    const slot = wheel.wheelSlots[index];
    const activeTool = slot && wheelSlotTool(slot);
    if (!activeTool) return;
    const fallback = wheel.brushSlots.find(({ id }) => id === current.id) ?? current;
    const rawBrush = slot.kind === 'brush' ? slot.preset ?? fallback : activeTool === 'eraser'
      ? wheel.brushSlots.find(({ kind }) => kind === 'eraser') ?? DEFAULT_ERASER : fallback;
    const activeBrushPreset = sanitizeBrushPreset(rawBrush);
    const group = quickInkGroupForBrush(activeTool === 'eraser' ? activeBrushPreset.kind : activeTool);
    const slots = sanitizeQuickInkSlots(get().quickInkSlots);
    const activeQuickInkIndices = sanitizeQuickInkIndices(get().activeQuickInkIndices);
    const matched = normalizeRecentHex(activeBrushPreset.color);
    const matchedIndex = matched ? slots[group].findIndex((candidate) => normalizeRecentHex(candidate) === matched) : -1;
    if (matchedIndex >= 0) activeQuickInkIndices[group] = matchedIndex;
    return {
      wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots, activeTool, activeBrushPreset,
      activeWheelSlotIndex: index, activeQuickInkIndices,
    };
  }

  function activateWheelSlot(index: number, wheel = buildToolWheelFromStore(get())): void {
    const patch = wheelSlotPatch(index, wheel, get().activeBrushPreset);
    if (patch) savePreferences(patch);
  }

  function activeToolPatch(state: InkStore, activeTool: InkTool): Partial<InkPreferences> | undefined {
    const wheel = buildToolWheelFromStore(state);
    const tool = activeTool === 'lasso' ? 'select-lasso' : activeTool;
    const matches = (slot: WheelSlotConfig) => wheelSlotTool(slot) === tool;
    const current = wheel.wheelSlots[wheel.activeWheelSlotIndex];
    if (current && matches(current) && state.activeWheelSlotIndex === wheel.activeWheelSlotIndex && state.activeTool === activeTool) return;
    const preferred = wheel.wheelSlots.findIndex((slot) => matches(slot) && slot.kind === 'brush' && slot.brushId === state.activeBrushPreset.id);
    const index = preferred >= 0 ? preferred : wheel.wheelSlots.findIndex(matches);
    if (index >= 0) return wheelSlotPatch(index, wheel, state.activeBrushPreset);
    const activeBrushPreset = state.activeBrushPreset.kind === activeTool ? state.activeBrushPreset
      : wheel.brushSlots.find((slot) => slot.kind === activeTool)
        ?? defaultBrushes.find((slot) => slot.kind === activeTool) ?? state.activeBrushPreset;
    return { activeTool, activeBrushPreset, activeWheelSlotIndex: -1 };
  }

  function restoreTool(state: InkStore, tool: ToolSnapshot, staged: Partial<InkStore>): void {
    if (sameValue(tool, toolSnapshot(state))) return;
    const { activeBrushPreset: brush, activeWheelSlotIndex: index } = tool;
    const wheelSlots = state.wheelSlots.map((slot, slotIndex) => {
      if (slot.kind === 'brush' && slot.brushId === brush.id) return { ...slot, preset: brush };
      if (slotIndex === index && slot.kind === 'tool' && slot.tool === 'eraser' && tool.activeTool === 'eraser') {
        return { ...slot, eraserSize: brush.size, eraserMode: brush.eraserMode };
      }
      return slot;
    });
    savePreferences({ ...tool, wheelSlots }, staged);
  }

  function replaceActiveSlot(slot: WheelSlotConfig, extra?: Partial<InkPreferences>): void {
    const { activeWheelSlotIndex, wheelSlots } = get();
    savePreferences({ ...extra, wheelSlots: wheelSlots.map((candidate, index) => index === activeWheelSlotIndex ? slot : candidate) });
  }

  function timestampAfter(entity: VersionedEntity, key: string, now: number): number {
    return Math.max(nextEntityUpdatedAt(entity, now), (entityTimestampFloors.get(entity) ?? -1) + 1,
      (pendingOps.get(key)?.timestamp ?? -1) + 1);
  }

  function stampEntity<T extends VersionedEntity>(entity: T, previous: T | undefined, key: string, now: number): T {
    const reinsertedAfter = Math.max(pendingOps.get(key)?.timestamp ?? -1, entityTimestampFloors.get(entity) ?? -1);
    const timestamp = Math.max(entity.updatedAt ?? entity.createdAt,
      previous ? timestampAfter(previous, key, now) : reinsertedAfter + 1);
    return entity.updatedAt === timestamp ? entity : { ...entity, updatedAt: timestamp };
  }

  function queueSpatialLink(link: SpatialLink, remove = false, previous?: SpatialLink): SpatialLink {
    const key = `spatialLinks:${link.id}`;
    const now = Date.now();
    const row = remove ? link : stampEntity(link, previous, key, now);
    const timestamp = remove ? timestampAfter(previous ?? link, key, now) : row.updatedAt ?? row.createdAt;
    streamLocalEdits.get(link.workspaceId)?.add(`spatialLinks:${link.id}`);
    pendingLinkWorkspaces.add(link.workspaceId);
    pendingEntities.spatialLinks.set(link.id, remove ? null : row);
    pendingOps.set(key, createSyncOperation('spatialLinks', link.workspaceId, link.id, remove ? undefined : row, timestamp));
    if (remove) entityTimestampFloors.set(link, timestamp);
    return row;
  }

  function saveSpatialLink(link: SpatialLink, remove = false, recordHistory = true): void {
    if (!canEditWorkspaceContent()) return;
    const links = get().spatialLinks;
    const index = links.findIndex(({ id }) => id === link.id);
    const previous = links[index];
    if (remove ? !previous : sameValue(previous, link)) return;
    const edit: SpatialLinkEdit = {
      collection: 'spatialLinks',
      removed: previous ? [{ entity: previous, index }] : [],
      inserted: remove ? [] : [{ entity: link, index: index < 0 ? links.length : index }],
    };
    if (recordHistory) commitWorkspace(link.workspaceId, [edit]);
    else {
      set(applyBatch(undefined, [edit]));
      recordEdits(undefined, [edit]);
      schedulePersistence();
    }
  }

  function editAnchor(linkId: string, side: 'from' | 'to', update: (anchor: SpatialAnchor) => SpatialAnchor): void {
    const link = get().spatialLinks.find(({ id }) => id === linkId);
    if (!link) return;
    const anchor = update(link[side]);
    saveSpatialLink({ ...link, [side]: anchor });
  }

  function anchorEdits(targetId: CanvasTargetId, transforms: SpatialAnchorTransform[]): SpatialLinkEdit {
    const byLink = new Map<string, SpatialAnchorTransform[]>();
    for (const transform of transforms) {
      const entries = byLink.get(transform.linkId) ?? [];
      entries.push(transform);
      byLink.set(transform.linkId, entries);
    }
    const edit: SpatialLinkEdit = { collection: 'spatialLinks', removed: [], inserted: [] };
    get().spatialLinks.forEach((entity, index) => {
      const entries = byLink.get(entity.id)?.filter(({ side }) => entity[side].targetId === targetId);
      if (!entries?.length) return;
      const next = { ...entity };
      for (const { side, bbox, badgeOffset } of entries) {
        next[side] = { ...next[side], bbox: { ...bbox }, badgeOffset: badgeOffset ? { ...badgeOffset } : next[side].badgeOffset };
      }
      edit.removed.push({ entity, index });
      edit.inserted.push({ entity: next, index });
    });
    return edit;
  }

  function saveToolSet(toolSet: ToolSet, remove = false): void {
    pendingEntities.toolSets.set(toolSet.id, remove ? null : toolSet);
    pendingOps.set(`toolPresets:${toolSet.id}`, createSyncOperation('toolPresets', toolSet.id, toolSet.id, remove ? undefined : toolSet));
    set(({ toolSets }) => ({ toolSets: [...toolSets.filter(({ id }) => id !== toolSet.id), ...(remove ? [] : [toolSet])] }));
    schedulePersistence();
  }

  function saveLayers(docId: string | null, patch: LayerSnapshot, staged?: Partial<InkStore>): void {
    if (docId && (staged?.documents ?? get().documents).some((doc) => doc.id === docId)) {
      saveDocumentPatch(docId, patch, staged);
      if (patch.layers) {
        for (const entry of workspaceCache().entries.values()) {
          if (entry.layersByDoc?.has(docId)) entry.layersByDoc.set(docId, patch.layers);
        }
      }
    } else savePreferences({ ...patch, ...('layerMode' in patch && { layerMode: patch.layerMode ?? 'auto' }) }, staged);
  }

  function layerEdit(docId: string | null, patch: LayerSnapshot, coalesceKey?: string): LayerStateEdit {
    const before = layerSnapshot(get(), docId);
    return computeLayerDelta(docId, before, { ...before, ...patch }, coalesceKey);
  }

  function commitLayers(docId: string | null, patch: LayerSnapshot, coalesceKey?: string): void {
    const edit = layerEdit(docId, patch, coalesceKey);
    if (isEmptyLayerEdit(edit)) return;
    const state = get();
    commitWorkspace(docId ? workspaceIdForDocument(state.documents, docId) : historyWorkspaceId(state), [edit]);
  }

  function patchLayer(id: LayerId, patch: Partial<LayerMeta>, docId: string | null, coalesceKey?: string): void {
    const state = get();
    if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
    const layers = selectDocumentLayers(state, docId);
    if (layers.some((layer) => layer.id === id)) {
      commitLayers(docId, { layers: layers.map((layer) => layer.id === id ? { ...layer, ...patch } : layer) }, coalesceKey);
    }
  }

  function layerOwner(docId?: string): string | null {
    return docId === undefined ? get().activeTabId : docId;
  }

  function creationLayer(targetId: CanvasTargetId, autoId: LayerId, explicitId?: LayerId): LayerId | null {
    const state = get();
    const docId = documentIdForTarget(targetId);
    const doc = state.documents.find(({ id }) => id === docId);
    const layers = selectDocumentLayers(state, docId);
    const mode = doc ? doc.layerMode ?? 'auto' : state.layerMode;
    const activeId = doc ? doc.activeLayerId : state.activeLayerId;
    const manualLayer = mode === 'manual' && autoId !== 'ai-notes'
      ? resolveManualLayer(layers, activeId) : undefined;
    const id = explicitId ?? manualLayer?.id ?? (mode === 'manual' && autoId !== 'ai-notes' ? undefined : autoId);
    const ensured = id === autoId ? ensureAutoLayer(layers, autoId) : layers;
    const layer = ensured.find((item) => item.id === id);
    if (!layer || layer.locked || !layer.visible) {
      const message = !layer ? '\u6ca1\u6709\u53ef\u5199\u56fe\u5c42' : layer.locked ? '\u5f53\u524d\u56fe\u5c42\u5df2\u9501\u5b9a' : '\u5f53\u524d\u56fe\u5c42\u5df2\u9690\u85cf';
      const recoverable = Boolean(layer && !layer.system && layer.id !== 'base');
      set({
        layerNotice: {
          targetId,
          text: message,
          docId,
          layerId: layer?.id,
          layerName: layer?.name,
          locked: layer?.locked,
          visible: layer?.visible,
          recoverable,
        },
      });
      return null;
    }
    if (ensured !== layers) saveLayers(docId, { layers: ensured });
    return layer.id;
  }

  function layerWritable(targetId: CanvasTargetId, entity: InkEntity<InkCollection>): boolean {
    if (inkDb === personalInkDb && accountCacheBlocked()) return false;
    const layers = selectDocumentLayers(get(), documentIdForTarget(targetId));
    const id = entityLayerId(entity, layers);
    return isWritableLayer(layers.find((layer) => layer.id === id));
  }

  function editActiveBrush(patch: Partial<Omit<BrushPreset, 'id' | 'kind'>>, extra?: Partial<InkPreferences>): void {
    const { activeTool, activeBrushPreset, brushSlots, wheelSlots, activeWheelSlotIndex } = get();
    if (activeTool !== activeBrushPreset.kind) return;
    const brush = { ...activeBrushPreset, ...patch };
    savePreferences({
      ...extra,
      activeBrushPreset: brush,
      brushSlots: brushSlots.map((slot) => slot.id === brush.id && slot.kind === brush.kind ? brush : slot),
      wheelSlots: wheelSlots.map((slot, index) => slot.kind === 'brush' && index === activeWheelSlotIndex
        ? { ...slot, preset: brush } : slot),
    });
  }

  /** Preference patch recording `color` as most recent, or an empty patch when nothing changes. */
  function recentColorPatch(color: unknown): Partial<InkPreferences> {
    if (typeof color !== 'string' || !normalizeRecentHex(color)) return {};
    const current = get().recentColors;
    const next = pushRecentColor(current, color);
    return next.length === current.length && next.every((item, index) => item === current[index]) ? {} : { recentColors: next };
  }

  function applyEdit(state: InkCollections, targetId: CanvasTargetId, input: TargetEdit, reverse: boolean,
    now = Date.now()): Partial<InkCollections> {
    const collection = input.collection.slice(0, -'ByTarget'.length) as Exclude<keyof RemoteWorkspaceRows, 'spatialLinks'>;
    const [removals, insertions] = reverse ? [input.inserted, input.removed] : [input.removed, input.inserted];
    const current = state[input.collection][targetId] ?? [];
    let currentById: Map<string, InkEntity<InkCollection>> | undefined;
    const before = removals.map(({ entity, index }) => {
      const atIndex = current[index];
      let row = atIndex;
      if (row?.id !== entity.id) {
        currentById ??= new Map(current.map((item) => [item.id, item]));
        row = currentById.get(entity.id) ?? entity;
      }
      return { entity: input.collection === 'strokesByTarget' ? normalizeCommittedStroke(row as Stroke) : row, index };
    });
    const previousById = new Map(before.map(({ entity }) => [entity.id, entity]));
    const after = insertions.map(({ entity, index }) => {
      const row = stampEntity(entity, previousById.get(entity.id), `${collection}:${entity.id}`, now);
      return { entity: input.collection === 'strokesByTarget' ? normalizeCommittedStroke(row as Stroke) : row, index };
    });
    const edit = { ...input, removed: before, inserted: after } as TargetEdit;
    pendingTargets.add(targetId);
    const docId = documentIdForTarget(targetId);
    if (docId && inkDb.syncOps) {
      const owner = get().documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
      const localEdits = streamLocalEdits.get(owner);
      for (const { entity } of before) localEdits?.add(`${collection}:${entity.id}`);
      for (const { entity } of after) localEdits?.add(`${collection}:${entity.id}`);
      const insertedIds = new Set(after.map(({ entity }) => entity.id));
      const metadataOnlyIds = new Set(collection === 'strokes' ? after.flatMap(({ entity }) => {
        const previous = previousById.get(entity.id) as Stroke | undefined;
        return previous && isStrokeMetadataOnlyUpdate(previous, entity as Stroke) ? [entity.id] : [];
      }) : []);
      for (const [position, { entity }] of before.entries()) {
        if (insertedIds.has(entity.id)) continue;
        const key = `${collection}:${entity.id}`;
        const operation = createSyncOperation(collection, docId, entity.id, undefined, timestampAfter(entity, key, now));
        pendingOps.set(key, coalesceSyncOperation(pendingOps.get(key), operation));
        entityTimestampFloors.set(removals[position].entity, operation.timestamp);
      }
      for (const { entity } of after) {
        const value = collection === 'strokes' ? stripLegacyTranscriptionStrokeIds(entity as Stroke) : entity;
        const key = `${collection}:${entity.id}`;
        const timestamp = entity.updatedAt ?? entity.createdAt;
        const operation = collection === 'strokes' && metadataOnlyIds.has(entity.id)
          ? createSyncPatchOperation(collection, docId, entity.id, strokeMetadataPatchValue(entity as Stroke), timestamp)
          : createSyncOperation(collection, docId, entity.id, value, timestamp);
        pendingOps.set(key, coalesceSyncOperation(pendingOps.get(key), operation));
      }
    }
    if (edit.collection === 'strokesByTarget') {
      const { removed, inserted } = edit;
      queueChanges(pendingEntities.strokesByTarget, removed, inserted);
      const previous = state.strokesByTarget[targetId];
      let next: Stroke[];
      if (previous && removed.length > 0 && removed.length === inserted.length && removed.every(({ entity, index }, i) =>
        previous[index] === entity && inserted[i].index === index && inserted[i].entity.id === entity.id)) {
        next = previous.slice();
        for (const { entity, index } of inserted) next[index] = entity;
      } else {
        next = applyChanges(previous, removed, inserted, previous && strokeIdsForSource(previous));
      }
      recordIncrementalStrokeChange(previous, next, removed.map(({ entity }) => entity), inserted.map(({ entity }) => entity));
      return {
        strokesByTarget: {
          ...state.strokesByTarget,
          [targetId]: next,
        },
      };
    }
    if (edit.collection === 'notesByTarget') {
      const { removed, inserted } = edit;
      queueChanges(pendingEntities.notesByTarget, removed, inserted);
      return {
        notesByTarget: {
          ...state.notesByTarget,
          [targetId]: applyChanges(state.notesByTarget[targetId], removed, inserted),
        },
      };
    }
    if (edit.collection === 'imagesByTarget') {
      const { removed, inserted } = edit;
      queueChanges(pendingEntities.imagesByTarget, removed, inserted);
      return { imagesByTarget: {
        ...state.imagesByTarget,
        [targetId]: applyChanges(state.imagesByTarget[targetId], removed, inserted),
      } };
    }
    if (edit.collection === 'docRefsByTarget') {
      const { removed, inserted } = edit;
      queueChanges(pendingEntities.docRefsByTarget, removed, inserted);
      return { docRefsByTarget: {
        ...state.docRefsByTarget,
        [targetId]: applyChanges(state.docRefsByTarget[targetId], removed, inserted),
      } };
    }
    if (edit.collection === 'pageFramesByTarget') {
      const { removed, inserted } = edit;
      queueChanges(pendingEntities.pageFramesByTarget, removed, inserted);
      return { pageFramesByTarget: {
        ...state.pageFramesByTarget,
        [targetId]: applyChanges(state.pageFramesByTarget[targetId], removed, inserted),
      } };
    }
    const { removed, inserted } = edit;
    const removedIds = new Set(removed.map(({ entity }) => entity.id));
    const insertedIds = new Set(inserted.map(({ entity }) => entity.id));
    for (const id of removedIds) if (!insertedIds.has(id)) pendingClipCreations.delete(id);
    for (const { entity } of inserted) {
      if (!removedIds.has(entity.id) || pendingClipCreations.has(entity.id)) pendingClipCreations.set(entity.id, entity);
    }
    queueChanges(pendingEntities.clipsByTarget, removed, inserted);
    return {
      clipsByTarget: {
        ...state.clipsByTarget,
        [targetId]: applyChanges(state.clipsByTarget[targetId], removed, inserted),
      },
    };
  }

  function normalizeCommittedStroke(stroke: Stroke): Stroke {
    return compactStroke(stripLegacyTranscriptionStrokeIds(stroke), strokeInterner);
  }

  function applyBatch(targetId: CanvasTargetId | undefined, batch: TargetBatchEdit[], reverse = false, now = Date.now()): Partial<InkStore> {
    const { strokesByTarget, notesByTarget, clipsByTarget, docRefsByTarget, pageFramesByTarget, imagesByTarget, spatialLinks } = get();
    const content: InkCollections = { strokesByTarget, notesByTarget, clipsByTarget, docRefsByTarget, pageFramesByTarget, imagesByTarget };
    const staged: Partial<InkStore> = {};
    const affectedDocs = new Set<string>();
    const changedIdsByTarget = new Map<CanvasTargetId, Set<string>>();
    let links = spatialLinks;
    const ordered = reverse ? [...batch].reverse() : batch;
    for (const edit of ordered) {
      if (edit.collection === 'spatialLinks') continue;
      if (edit.collection === 'layers') {
        const current = layerSnapshot({ ...get(), ...staged }, edit.docId);
        const patch = applyLayerDelta(current, edit, reverse);
        if (Object.keys(patch).length) saveLayers(edit.docId, patch, staged);
        continue;
      }
      if (edit.collection === 'pdfPages') {
        saveDocumentPatch(edit.docId, reverse ? edit.before : edit.after, staged);
        continue;
      }
      if (edit.collection === 'workspace') {
        const child = edit.childTrash;
        void applyWorkspaceStructureSnapshot(edit.workspaceId, reverse ? edit.before : edit.after,
          child && { docId: child.docId, trashedAt: reverse ? child.before : child.after }).catch(() => undefined);
        continue;
      }
      if (edit.collection === 'selection') continue;
      const editedTarget = edit.targetId ?? targetId;
      if (!editedTarget) continue;
      Object.assign(content, applyEdit(content, editedTarget, edit, reverse, now));
      if (inkDb.syncOps) affectedDocs.add(documentIdForTarget(editedTarget));
      let changedIds = changedIdsByTarget.get(editedTarget);
      if (!changedIds) {
        changedIds = new Set();
        changedIdsByTarget.set(editedTarget, changedIds);
      }
      if (edit.collection !== 'pageFramesByTarget') {
        for (const { entity } of edit.removed) changedIds.add(entity.id);
        for (const { entity } of edit.inserted) changedIds.add(entity.id);
      }
      if (edit.collection !== 'clipsByTarget' && edit.collection !== 'docRefsByTarget') continue;
      const documents = staged.documents ?? get().documents;
      const ownerDocId = documentIdForTarget(editedTarget);
      const workspaceId = documents.find(({ id }) => id === ownerDocId)?.parentWorkspaceId ?? ownerDocId;
      const linksById = new Map(links.map((link) => [link.id, link]));
      if (edit.collection === 'docRefsByTarget') {
        for (const { entity: card } of reverse ? edit.removed : edit.inserted) {
          if (linksById.has(docRefLinkId(card.id))) continue;
          const link = queueSpatialLink(createDocRefSpatialLink(workspaceId, card));
          linksById.set(link.id, link);
        }
        if (linksById.size > links.length) links = [...linksById.values()];
        continue;
      }
      const previousClips = new Map((reverse ? edit.inserted : edit.removed).map(({ entity }) => [entity.id, entity]));
      let replaced = false;
      for (const { entity: clip } of reverse ? edit.removed : edit.inserted) {
        const existing = linksById.get(clipLinkId(clip.id));
        const previous = previousClips.get(clip.id);
        if (existing && previous?.sourceDocId === clip.sourceDocId && previous.sourcePage === clip.sourcePage &&
          previous.sourceRect === clip.sourceRect && previous.sourceLabel === clip.sourceLabel) continue;
        const source = documents.find(({ id }) => id === clip.sourceDocId);
        const workspace = documents.find(({ id }) => id === workspaceId)?.workspace;
        const sourceLabel = clip.sourceLabel ?? workspace?.resources.find(({ docId }) => docId === clip.sourceDocId)?.label
          ?? (source && extractShortLabel(source.title));
        const next = createClipSpatialLink(workspaceId, clip, ownerDocId, sourceLabel, source?.kind);
        if (existing) {
          next.label = existing.label;
          next.from.badgeOffset = existing.from.badgeOffset;
          next.to.badgeOffset = existing.to.badgeOffset;
        }
        const link = queueSpatialLink(next, false, existing);
        linksById.set(link.id, link);
        replaced = true;
      }
      if (replaced) links = [...linksById.values()];
    }
    for (const [target, changedIds] of changedIdsByTarget) {
      invalidateAnchorPreviewCache(target);
      if (!hasSpatialLinkReferences(links, target, changedIds)) continue;
      const result = reconcileSpatialLinksAfterTargetEdit(links, target, content, changedIds);
      if (result.deletedIds.length) {
        const removed = new Set(result.deletedIds);
        for (const link of links) if (removed.has(link.id)) queueSpatialLink(link, true);
      }
      if (result.updated.length) {
        const previous = new Map(links.map((link) => [link.id, link]));
        const updated = new Map(result.updated.map((link) => [link.id, queueSpatialLink(link, false, previous.get(link.id))]));
        links = result.nextLinks.map((link) => updated.get(link.id) ?? link);
      } else if (result.deletedIds.length) links = result.nextLinks;
    }
    for (const edit of ordered) {
      if (edit.collection !== 'spatialLinks') continue;
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      const insertedIds = new Set(inserted.map(({ entity }) => entity.id));
      const affectedIds = new Set(removed.map(({ entity }) => entity.id));
      for (const id of insertedIds) affectedIds.add(id);
      const current = links.flatMap((entity, index) => affectedIds.has(entity.id) ? [{ entity, index }] : []);
      const currentById = new Map(current.map(({ entity }) => [entity.id, entity]));
      for (const { entity } of removed) {
        if (insertedIds.has(entity.id)) continue;
        queueSpatialLink(entity, true, currentById.get(entity.id));
      }
      const stamped = inserted.map(({ entity, index }) => ({
        entity: queueSpatialLink(entity, false, currentById.get(entity.id)), index,
      }));
      for (const { entity } of [...removed, ...inserted]) {
        invalidateAnchorPreviewCache(entity.from.targetId);
        invalidateAnchorPreviewCache(entity.to.targetId);
      }
      // Reconciliation may have changed an anchor as its contents moved. The explicit edit owns its final region.
      links = applyChanges(links, current, stamped);
    }
    Object.assign(staged, content, { spatialLinks: links });
    const documents = staged.documents ?? get().documents;
    if (documents.some((doc) => affectedDocs.has(doc.id) && doc.syncState !== 'unsynced' && doc.syncState !== 'local-only')) {
      staged.documents = documents.map((doc) => affectedDocs.has(doc.id) && doc.syncState !== 'unsynced' && doc.syncState !== 'local-only'
        ? { ...doc, syncState: 'unsynced', syncError: undefined } : doc);
    }
    for (const edit of ordered) {
      if (edit.collection !== 'selection') continue;
      const state = { ...get(), ...staged };
      const ids = editableSelectionIds(state, edit.targetId, reverse ? edit.beforeIds : edit.afterIds);
      staged.selectionByTarget = selectionByTargetWith(state, edit.targetId, ids);
      const tool = reverse ? edit.beforeTool : edit.afterTool;
      if (tool) restoreTool(state, tool, staged);
      else if (batch.length === 1 && ids.length && !isSelectionTool(state.activeTool)) {
        const patch = activeToolPatch(state, 'select-lasso');
        if (patch) savePreferences(patch, staged);
      }
    }
    return staged;
  }

  function recordEdits(targetId: CanvasTargetId | undefined, batch: TargetBatchEdit[]): void {
    const { documents } = get();
    const workspaceIds = new Set<string>();
    for (const edit of batch) {
      if (edit.collection === 'selection' || edit.collection === 'workspace') continue;
      if (edit.collection === 'spatialLinks') {
        for (const { entity } of [...edit.removed, ...edit.inserted]) workspaceIds.add(entity.workspaceId);
        continue;
      }
      const target = editTarget(edit) ?? targetId;
      const docId = edit.collection === 'layers' || edit.collection === 'pdfPages' ? edit.docId : target && documentIdForTarget(target);
      const doc = documents.find(({ id }) => id === docId);
      if (doc) workspaceIds.add(doc.parentWorkspaceId ?? doc.id);
    }
    for (const id of workspaceIds) recordWorkspaceEditForAutoSnapshot(id);
  }

  function recordRemovedLinks(batch: TargetBatchEdit[], before: SpatialLink[], after?: SpatialLink[]): void {
    if (!after || before === after || !before.length) return;
    const covered = new Set(after.map(({ id }) => id));
    for (const edit of batch) {
      if (edit.collection !== 'spatialLinks') continue;
      for (const { entity } of edit.removed) covered.add(entity.id);
    }
    // Clip and document-reference reconciliation can drop a link with its own edits.
    const removed = before.flatMap((entity, index) => covered.has(entity.id) ? [] : [{ entity, index }]);
    if (!removed.length) return;
    const layerRemoval = batch.findIndex((edit) => edit.collection === 'layers');
    batch.splice(layerRemoval < 0 ? batch.length : layerRemoval, 0, { collection: 'spatialLinks', removed, inserted: [] });
  }

  function targetHistoryPatch(targetId: CanvasTargetId, batch: TargetBatchEdit[]): Partial<InkStore> {
    const state = get();
    const { undoByTarget, redoByTarget, workspaceUndoById, workspaceRedoById } = state;
    const activeWorkspaceId = historyWorkspaceId(state, targetId);
    const redo: ByTarget<TargetBatchEdit[]> = { ...redoByTarget };
    const workspaceRedo = { ...workspaceRedoById };
    deleteHistoryKey(redo, targetId);
    deleteHistoryKey(workspaceRedo, activeWorkspaceId);
    for (const edit of batch) {
      const target = editTarget(edit);
      if (target) {
        deleteHistoryKey(redo, target);
        deleteHistoryKey(workspaceRedo, historyWorkspaceId(state, target));
      }
    }
    batchSeq.set(batch, ++historySeq);
    return enforceGlobalHistoryBudget({
      undoByTarget: { ...undoByTarget, [targetId]: boundedHistory([...(undoByTarget[targetId] ?? []), batch]) },
      redoByTarget: redo,
      workspaceUndoById,
      workspaceRedoById: workspaceRedo,
    }, { targetId, workspaceId: activeWorkspaceId });
  }

  function commit(targetId: CanvasTargetId, ...edits: TargetBatchEdit[]): void {
    if (!canEditWorkspaceContent()) return;
    const chunkEdits = new Map<CanvasTargetId, { removed: string[]; inserted: Stroke[] }>();
    const localEdits = edits.filter((edit) => {
      if (edit.collection !== 'strokesByTarget') return true;
      const target = edit.targetId ?? targetId;
      if (!getChunkStoreEngineForTarget(target)) return true;
      let batch = chunkEdits.get(target);
      if (!batch) {
        batch = { removed: [], inserted: [] };
        chunkEdits.set(target, batch);
      }
      for (const { entity } of edit.removed) batch.removed.push(entity.id);
      for (const { entity } of edit.inserted) batch.inserted.push(toPlainStroke(stripLegacyTranscriptionStrokeIds(entity)));
      return false;
    });
    for (const [target, { removed, inserted }] of chunkEdits) {
      if (removed.length || inserted.length) runChunkOperation(target, (engine) => engine.editStrokes(removed, inserted));
    }
    const normalizedEdits = localEdits.map((edit) => edit.collection === 'strokesByTarget' ? {
      ...edit,
      removed: edit.removed.map(({ entity, index }) => ({ entity: normalizeCommittedStroke(entity), index })),
      inserted: edit.inserted.map(({ entity, index }) => ({ entity: normalizeCommittedStroke(entity), index })),
    } : edit);
    const batch = normalizedEdits.filter((edit) => edit.collection === 'layers'
      ? !isEmptyLayerEdit(edit)
      : !('removed' in edit) || edit.removed.length || edit.inserted.length);
    if (!batch.length) return;
    const before = get().spatialLinks;
    const changes = applyBatch(targetId, batch);
    recordRemovedLinks(batch, before, changes.spatialLinks);
    set({ ...changes, ...targetHistoryPatch(targetId, batch) });
    schedulePersistence();
    recordEdits(targetId, batch);
  }

  function workspaceHistoryPatch(workspaceId: string, batch: TargetBatchEdit[]): Partial<InkStore> {
    const { documents, undoByTarget, redoByTarget, workspaceUndoById, workspaceRedoById } = get();
    const stack = workspaceUndoById[workspaceId] ?? [];
    const previous = stack.at(-1);
    const edit = batch.length === 1 ? batch[0] : undefined;
    const last = previous?.length === 1 ? previous[0] : undefined;
    const seq = ++historySeq;
    const coalesce = edit?.collection === 'layers' && last?.collection === 'layers' && edit.coalesceKey
      && edit.docId === last.docId && edit.coalesceKey === last.coalesceKey && batchSeq.get(previous!) === seq - 1
      && edit.timestamp! - last.timestamp! <= 800;
    const entry = coalesce ? [coalesceLayerEdit(last, edit)] : batch;
    batchSeq.set(entry, seq);
    const redo = { ...redoByTarget };
    for (const target of Object.keys(redo) as CanvasTargetId[]) {
      if (workspaceIdForTarget(documents, target) === workspaceId) delete redo[target];
    }
    const workspaceRedo = { ...workspaceRedoById };
    deleteHistoryKey(workspaceRedo, workspaceId);
    return enforceGlobalHistoryBudget({
      undoByTarget,
      redoByTarget: redo,
      workspaceUndoById: { ...workspaceUndoById, [workspaceId]: boundedHistory([...(coalesce ? stack.slice(0, -1) : stack), entry]) },
      workspaceRedoById: workspaceRedo,
    }, { workspaceId });
  }

  function commitWorkspace(workspaceId: string, batch: TargetBatchEdit[]): void {
    if (!canEditWorkspaceContent()) return;
    const before = get().spatialLinks;
    const changes = applyBatch(undefined, batch);
    recordRemovedLinks(batch, before, changes.spatialLinks);
    set({ ...changes, ...workspaceHistoryPatch(workspaceId, batch) });
    schedulePersistence();
    recordEdits(undefined, batch);
  }

  function replayHistory(reverse: boolean, targetId?: CanvasTargetId, workspaceIdOverride?: string | null): void {
    if (targetId && getChunkStoreEngineForTarget(targetId)) {
      runChunkOperation(targetId, (engine) => replayLocalHistory(reverse, targetId, workspaceIdOverride, engine), false);
      return;
    }
    void replayLocalHistory(reverse, targetId, workspaceIdOverride);
  }

  function replayLocalHistory(reverse: boolean, targetId?: CanvasTargetId, workspaceIdOverride?: string | null,
    engine?: ClientChunkStoreEngine): void | Promise<void> {
    if (!canEditWorkspaceContent()) return;
    const workspaceId = historyWorkspaceId(get(), targetId, workspaceIdOverride);
    const sourceTarget = reverse ? 'undoByTarget' : 'redoByTarget';
    const destinationTarget = reverse ? 'redoByTarget' : 'undoByTarget';
    const sourceWorkspace = reverse ? 'workspaceUndoById' : 'workspaceRedoById';
    const destinationWorkspace = reverse ? 'workspaceRedoById' : 'workspaceUndoById';
    while (true) {
      const state = get();
      const targetStack = targetId ? state[sourceTarget][targetId] ?? [] : [];
      const workspaceStack = state[sourceWorkspace][workspaceId] ?? [];
      const targetBatch = targetStack.at(-1);
      const workspaceBatch = workspaceStack.at(-1);
      const targetSeq = targetBatch ? batchSeq.get(targetBatch) ?? 0 : 0;
      const workspaceSeq = workspaceBatch ? batchSeq.get(workspaceBatch) ?? 0 : 0;
      const useTarget = !!targetBatch && (!workspaceBatch || (reverse ? targetSeq >= workspaceSeq : targetSeq <= workspaceSeq));
      const batch = useTarget ? targetBatch : workspaceBatch;
      const chunk = reverse ? engine?.undoManager.undoTop : engine?.undoManager.redoTop;
      const chunkSeq = chunk ? chunkHistorySeq.get(chunk) ?? 0 : 0;
      const seq = useTarget ? targetSeq : workspaceSeq;
      if (engine && chunk && (!batch || (reverse ? chunkSeq >= seq : chunkSeq <= seq))) {
        historySeq++;
        return (reverse ? engine.undo() : engine.redo()).then(() => undefined);
      }
      if (!batch) return;
      const source = useTarget ? sourceTarget : sourceWorkspace;
      const destination = useTarget ? destinationTarget : destinationWorkspace;
      const key = useTarget ? targetId! : workspaceId;
      const destinationHistory: Record<string, TargetBatchEdit[][]> = state[destination];
      const nextSourceStack = (useTarget ? targetStack : workspaceStack).slice(0, -1);
      const remaining = withHistoryEntry(state[source] as Record<string, TargetBatchEdit[][]>, key, nextSourceStack);
      const edit = batch.length === 1 ? batch[0] : undefined;
      if (edit?.collection === 'selection' && sameSelection(state.selectionByTarget[edit.targetId] ?? [],
        editableSelectionIds(state, edit.targetId, reverse ? edit.beforeIds : edit.afterIds))) {
        set({ [source]: remaining });
        continue;
      }
      // Replaying a batch interrupts an opacity drag while preserving the batch's original order.
      historySeq++;
      const nextMaps: HistoryMaps = {
        undoByTarget: state.undoByTarget,
        redoByTarget: state.redoByTarget,
        workspaceUndoById: state.workspaceUndoById,
        workspaceRedoById: state.workspaceRedoById,
        [source]: remaining,
        [destination]: { ...destinationHistory, [key]: boundedHistory([...(destinationHistory[key] ?? []), batch]) },
      };
      set({
        ...applyBatch(useTarget ? targetId : undefined, batch, reverse),
        ...enforceGlobalHistoryBudget(nextMaps, { targetId, workspaceId }),
      });
      schedulePersistence();
      recordEdits(useTarget ? targetId : undefined, batch);
      return;
    }
  }

  function selectionBatch(targetId: CanvasTargetId, selection: InkSelection, insert: boolean): TargetEdit[] {
    function edit<K extends InkCollection>(collection: K, entities: InkEntity<K>[]): TargetEdit {
      const entries = get()[collection][targetId] ?? [];
      const replacements = new Map(entities.map((entity) => [entity.id, entity]));
      const removed = insert || !replacements.size ? [] : entries.flatMap((entity, index) => {
        const replacement = replacements.get(entity.id);
        return replacement && layerWritable(targetId, entity) && layerWritable(targetId, replacement) ? [{ entity, index }] : [];
      });
      const inserted = insert ? entities.filter((entity) => layerWritable(targetId, entity))
        .map((entity, index) => ({ entity, index: entries.length + index })) :
        removed.map(({ entity, index }) => ({ entity: replacements.get(entity.id)!, index }));
      return { collection, removed, inserted } as TargetEdit;
    }
    return [
      edit('strokesByTarget', selection.strokes), edit('notesByTarget', selection.notes),
      edit('clipsByTarget', selection.clips), edit('imagesByTarget', selection.images),
      edit('docRefsByTarget', selection.docRefs?.map((card) => normalizeDocRefCard(card)) ?? []),
      edit('pageFramesByTarget', selection.pageFrames.map(normalizePageFrame)),
    ];
  }

  function selectedContent(targetId: CanvasTargetId, ids: Iterable<string>): InkSelection {
    const state = get();
    const selected = new Set(ids);
    const filter = <T extends { id: string }>(entries: T[] | undefined) =>
      (entries ?? []).filter(({ id }) => selected.has(id));
    return {
      strokes: getChunkStoreEngineForTarget(targetId) ? [] : filter(state.strokesByTarget[targetId]), notes: filter(state.notesByTarget[targetId]),
      clips: filter(state.clipsByTarget[targetId]), images: filter(state.imagesByTarget[targetId]),
      docRefs: filter(state.docRefsByTarget[targetId]),
      pageFrames: filter(state.pageFramesByTarget[targetId]),
    };
  }

  function copySelectionToTarget(targetId: CanvasTargetId, selection: InkSelection): InkSelection {
    const now = Date.now();
    const copy = <T extends InkEntity<InkCollection>>(entity: T): T =>
      ({ ...entity, id: crypto.randomUUID(), targetId, createdAt: now, updatedAt: now });
    return {
      strokes: selection.strokes.map((stroke) => ({ ...copy(stroke), cluster_id: null, transcription: undefined, dirty: true })),
      notes: selection.notes.map(copy),
      clips: selection.clips.map(copy),
      docRefs: selection.docRefs?.map((card) => normalizeDocRefCard(copy(card))),
      pageFrames: selection.pageFrames.map(copy),
      images: selection.images.map(copy),
    };
  }

  function resolvePlacement(targetId: CanvasTargetId, selection: InkSelection): InkSelection {
    const route = <T extends { layerId?: LayerId }>(entities: T[], autoId: (entity: T) => LayerId): T[] =>
      entities.flatMap((entity) => {
        const layerId = creationLayer(targetId, autoId(entity));
        return layerId ? [{ ...entity, layerId }] : [];
      });
    return {
      strokes: route(selection.strokes, autoLayerIdForStroke),
      notes: route(selection.notes, (note) => note.layerId === 'ai-notes' ? 'ai-notes' : 'tool:text'),
      clips: route(selection.clips, () => 'tool:images'),
      docRefs: route(selection.docRefs ?? [], () => 'tool:images'),
      pageFrames: route(selection.pageFrames, () => 'tool:images'),
      images: route(selection.images, () => 'tool:images'),
    };
  }

  function changeSingle<K extends InkCollection>(
    collection: K,
    targetId: CanvasTargetId,
    id: string,
    change: (existing: InkEntity<K> | undefined) => InkEntity<K> | undefined,
  ): boolean {
    if (!canEditWorkspaceContent()) return false;
    const state = get();
    const entries = state[collection][targetId] ?? [];
    const strokes = collection === 'strokesByTarget' ? state.strokesByTarget[targetId] : undefined;
    const index = strokes && !hasStrokeId(strokes, id) ? -1 : entries.findIndex((entry) => entry.id === id);
    const oldEntity = entries[index];
    if (oldEntity && !layerWritable(targetId, oldEntity)) return false;
    const nextEntity = change(oldEntity);
    if (oldEntity === nextEntity || (nextEntity && !layerWritable(targetId, nextEntity))) return false;
    commit(targetId, {
      collection,
      removed: oldEntity ? [{ entity: oldEntity, index }] : [],
      inserted: nextEntity ? [{ entity: nextEntity, index: index < 0 ? entries.length : index }] : [],
    } as TargetEdit);
    return true;
  }

  function routeEntityInsertion<T extends { targetId: CanvasTargetId; layerId?: LayerId }>(entity: T, autoId: LayerId, explicitId?: LayerId): T | null {
    const id = creationLayer(entity.targetId, autoId, explicitId);
    if (id === null) return null;
    return entity.layerId === id ? entity : { ...entity, layerId: id };
  }

  function insertEntity<K extends InkCollection>(collection: K, entity: InkEntity<K>, autoId: LayerId, explicitId?: LayerId): boolean {
    const routed = routeEntityInsertion(entity, autoId, explicitId);
    return routed !== null && changeSingle(collection, routed.targetId, routed.id, () => routed);
  }

  function hydrateFromDb(): Promise<void> {
    if (get().hydrated) return Promise.resolve();
    const db = inkDb;
    const cache = workspaceCache(db);
    if (cache.metadataInFlight) return cache.metadataInFlight;
    cache.metadataInFlight = (async () => {
      try {
        const [[settings, lastWheel, toolSets]] = await Promise.all([
          db.transaction('r', [db.kv, db.toolSets], () => Promise.all([
            db.kv.get(settingsKey),
            db.kv.get(LAST_ACTIVE_TOOL_WHEEL_KEY),
            db.toolSets.toArray(),
          ])),
          loadPersonalGlyphBank().catch(() => undefined),
        ]);
        if (inkDb !== db || workspaceCaches.get(db) !== cache) return;
        const persisted = settings?.value as Partial<InkPreferences> | undefined;
        const stored = migrateStoredPreferences(persisted);
        if (stored !== persisted) {
          pendingSettingsMigration = true;
          schedulePersistence();
        }
        const boardPaper = { ...defaultPreferences.boardPaper, ...stored?.boardPaper, ...pendingPreferences.boardPaper };
        const preferences = {
          ...defaultPreferences,
          ...stored,
          ...pendingPreferences,
          boardPaper,
          scratchpadPaper: boardPaper,
          stylusSettings: {
            ...defaultPreferences.stylusSettings, ...stored?.stylusSettings, ...pendingPreferences.stylusSettings,
          },
          themeSettings: {
            ...defaultPreferences.themeSettings, ...stored?.themeSettings, ...pendingPreferences.themeSettings,
          },
          workspaceSettings: {
            ...defaultWorkspaceSettings,
            ...stored?.workspaceSettings,
            ...(pendingWorkspaceSettingsAuthWrite
              ? pendingWorkspaceSettingsPatch
              : (() => {
                const { authToken: _authToken, refreshToken: _refreshToken, ...workspaceSettings } =
                  pendingWorkspaceSettingsPatch ?? {};
                return workspaceSettings;
              })()),
            singleKeyShortcutsEnabled: pendingWorkspaceSettingsPatch?.singleKeyShortcutsEnabled
              ?? stored?.workspaceSettings?.singleKeyShortcutsEnabled
              ?? defaultWorkspaceSettings.singleKeyShortcutsEnabled,
          },
        };
        if (pendingWorkspaceSettingsPatch && 'accountProfile' in pendingWorkspaceSettingsPatch &&
            pendingWorkspaceSettingsPatch.accountProfile === undefined) {
          delete preferences.workspaceSettings.accountProfile;
        }
        const healedServerUrl = healTauriServerUrl(preferences.workspaceSettings.serverUrl, suiteConfig.cloud?.defaultServerUrl);
        if (healedServerUrl !== preferences.workspaceSettings.serverUrl) {
          preferences.workspaceSettings.serverUrl = healedServerUrl;
          pendingWorkspaceSettingsPatch = { ...(pendingWorkspaceSettingsPatch ?? {}), serverUrl: healedServerUrl };
          schedulePersistence();
        }
        if (preferences.penBoxStyle !== 'wheel' && preferences.penBoxStyle !== 'capsule') preferences.penBoxStyle = defaultPreferences.penBoxStyle;
        preferences.wheelGuideDismissed = preferences.wheelGuideDismissed === true;
        preferences.wheelPosition = sanitizeWheelPosition(preferences.wheelPosition);
        if (typeof preferences.workspaceSidebarOpen !== 'boolean') preferences.workspaceSidebarOpen = true;
        preferences.workspaceSidebarWidth = clampWorkspaceSidebarWidth(preferences.workspaceSidebarWidth);
        preferences.recentColors = sanitizeRecentColors(preferences.recentColors);
        preferences.quickInkSlots = sanitizeQuickInkSlots(preferences.quickInkSlots);
        preferences.activeQuickInkIndices = sanitizeQuickInkIndices(preferences.activeQuickInkIndices);
        preferences.brushSlots = preferences.brushSlots.map(sanitizeBrushPreset);
        preferences.activeBrushPreset = sanitizeBrushPreset(preferences.activeBrushPreset);
        preferences.selectionColors = parseSelectionColors(preferences.selectionColors) ?? [...defaultPreferences.selectionColors];
        preferences.themeSettings.uiScale = normalizeUiScale(preferences.themeSettings.uiScale);
        const wheel = buildToolWheelFromStore({
          ...preferences,
          wheelSlots: pendingPreferences.wheelSlots ?? stored?.wheelSlots ?? (stored ? undefined : DEFAULT_WHEEL_SLOTS),
          activeWheelSlotIndex: pendingPreferences.activeWheelSlotIndex ?? stored?.activeWheelSlotIndex,
        });
        const persistedWheel = lastWheel?.value as WorkspaceToolWheel | undefined;
        set({
          ...preferences,
          ...wheelStateFields(wheel),
          toolSets: [...BUILT_IN_TOOL_SETS, ...mergePendingRows(toolSets, pendingEntities.toolSets)
            .filter((row) => !BUILT_IN_TOOL_SETS.some(({ id }) => id === row.id))],
          lastActiveToolWheel: pendingToolWheel ?? (persistedWheel ? cloneToolWheel(persistedWheel) : null),
          hydrated: true,
          persistenceError: null,
        });
      } catch (error) {
        if (inkDb === db && workspaceCaches.get(db) === cache) set({ persistenceError: errorMessage(error) });
        throw error;
      }
    })().finally(() => { cache.metadataInFlight = undefined; });
    return cache.metadataInFlight;
  }

  async function readAfterConcurrentWrites<T>(read: () => Promise<T>, isCurrent: () => boolean, apply: (rows: T) => void): Promise<void> {
    // A flush takes rows out of the pending maps before the write commits.
    while (isCurrent()) {
      const revision = contentRevision;
      const rows = await read();
      const writing = flushInFlight;
      if (!writing && revision === contentRevision) {
        if (isCurrent()) apply(rows);
        return;
      }
      await writing;
    }
  }

  function applyWorkspaceContent(
    workspaceId: string, cache: WorkspaceCache, entry: WorkspaceCacheEntry,
    data: Awaited<ReturnType<typeof readWorkspaceContent>>, makeRecent: boolean,
  ): void {
    const state = get();
    const firstLoad = !state.hydratedWorkspaceIds.includes(workspaceId);
    const belongs = (target: CanvasTargetId) => workspaceContainsTarget(data.scope, target)
      || Boolean(entry.remoteDocumentIds?.has(documentIdForTarget(target)));
    const shouldReplace = (target: CanvasTargetId) => belongs(target)
      || ((entry.targets?.has(target) || (entry.scope && workspaceContainsTarget(entry.scope, target)))
        && !otherWorkspaceContainsTarget(cache, workspaceId, target));
    const targets = new Set<CanvasTargetId>();
    function reconcile<T extends TargetRows>(rows: T[], local: ByTarget<T>, pending: Map<string, T | null>,
      remote?: Map<string, T | null>) {
      const overlay = remote?.size ? new Map([...remote, ...pending]) : pending;
      const grouped = groupTargetRows(mergePendingRows(rows, overlay).filter(({ targetId }) => belongs(targetId)));
      const prefixLengths: Record<CanvasTargetId, number> = {};
      const items = { ...local };
      for (const target of Object.keys(local) as CanvasTargetId[]) {
        if (shouldReplace(target)) delete items[target];
      }
      for (const [key, fromDisk] of Object.entries(grouped)) {
        const target = key as CanvasTargetId;
        targets.add(target);
        const previous = local[target];
        if (!previous?.length) {
          items[target] = fromDisk;
          continue;
        }
        const byId = new Map(fromDisk.map((row) => [row.id, row]));
        const sameRows = previous.length === fromDisk.length
          && previous.every((row) => sameEntity(row, byId.get(row.id)));
        if (sameRows) {
          items[target] = previous;
        } else if (firstLoad) {
          // Existing local undo positions describe the already-visible tail.
          const existing = previous.flatMap((row) => {
            const stored = byId.get(row.id);
            if (!stored) return [];
            byId.delete(row.id);
            return [sameEntity(row, stored) ? row : stored];
          });
          prefixLengths[target] = byId.size;
          items[target] = [...byId.values(), ...existing];
        } else {
          const previousRows = new Map(previous.map((row) => [row.id, row]));
          items[target] = fromDisk.map((row) => {
            const before = previousRows.get(row.id);
            return before && sameEntity(before, row) ? before : row;
          });
        }
      }
      return { items, prefixLengths };
    }
    const pendingStrokes = new Map([...pendingEntities.strokesByTarget].map(([id, stroke]) =>
      [id, stroke ? normalizeCommittedStroke(stroke) : null]));
    const remote = entry.remoteRows;
    const strokes = reconcile(data.strokes.map(normalizeCommittedStroke), state.strokesByTarget, pendingStrokes, remote?.strokesByTarget);
    const notes = reconcile(data.notes, state.notesByTarget, pendingEntities.notesByTarget, remote?.notesByTarget);
    const clips = reconcile(data.clips, state.clipsByTarget, pendingEntities.clipsByTarget, remote?.clipsByTarget);
    const docRefs = reconcile(data.docRefs, state.docRefsByTarget, pendingEntities.docRefsByTarget, remote?.docRefsByTarget);
    const pageFrames = reconcile(data.pageFrames, state.pageFramesByTarget, pendingEntities.pageFramesByTarget, remote?.pageFramesByTarget);
    const images = reconcile(data.images, state.imagesByTarget, pendingEntities.imagesByTarget, remote?.imagesByTarget);
    const content = {
      strokesByTarget: strokes.items, notesByTarget: notes.items, clipsByTarget: clips.items,
      docRefsByTarget: docRefs.items, pageFramesByTarget: pageFrames.items, imagesByTarget: images.items,
    };
    const prefixLengths = {
      strokesByTarget: strokes.prefixLengths, notesByTarget: notes.prefixLengths,
      clipsByTarget: clips.prefixLengths, docRefsByTarget: docRefs.prefixLengths, imagesByTarget: images.prefixLengths,
      pageFramesByTarget: pageFrames.prefixLengths,
    };
    const changedLayersByDoc = new Map<string, Set<LayerId>>();
    if (!firstLoad && entry.layersByDoc) {
      for (const doc of state.documents) {
        if (!data.scope.docIds.has(doc.id)) continue;
        const prevLayers = entry.layersByDoc.get(doc.id);
        if (!prevLayers) continue;
        const nextLayers = doc.layers ?? [];
        if (sameValue(prevLayers, nextLayers)) continue;
        const changed = diffLayerLists(prevLayers, nextLayers);
        if (changed.size) changedLayersByDoc.set(doc.id, changed);
      }
    }
    const unchanged = (target: CanvasTargetId) => (Object.keys(content) as InkCollection[])
      .every((key) => state[key][target] === content[key][target]);
    function validHistory(history: Record<string, TargetBatchEdit[][]>, targetScoped: boolean) {
      if (firstLoad) return rebaseHistory(history, prefixLengths, targetScoped);
      return Object.fromEntries(Object.entries(history)
        .filter(([target]) => !targetScoped || unchanged(target as CanvasTargetId))
        .map(([key, batches]) => [key, batches.filter((batch) => batch.every((edit) => {
          if (edit.collection === 'layers') return !layerEditConflicts(edit, changedLayersByDoc);
          const target = editTarget(edit);
          return !target || unchanged(target);
        }))])
        .filter(([, batches]) => (batches as TargetBatchEdit[][]).length > 0));
    }
    const workspaceLinks = mergePendingRows(data.spatialLinks, remote?.spatialLinks.size
      ? new Map([...remote.spatialLinks, ...pendingEntities.spatialLinks]) : pendingEntities.spatialLinks)
      .filter((link) => link.workspaceId === workspaceId);
    for (const target of targets) {
      const source = strokes.items[target];
      if (source) strokeIdsForSource(source);
    }
    entry.scope = data.scope;
    entry.targets = targets;
    const nextLayersByDoc = new Map<string, LayerMeta[]>();
    for (const doc of state.documents) {
      if (data.scope.docIds.has(doc.id)) nextLayersByDoc.set(doc.id, doc.layers ?? []);
    }
    entry.layersByDoc = nextLayersByDoc;
    set({
      ...content,
      spatialLinks: [...state.spatialLinks.filter((link) => link.workspaceId !== workspaceId), ...workspaceLinks],
      undoByTarget: validHistory(state.undoByTarget, true),
      redoByTarget: validHistory(state.redoByTarget, true),
      workspaceUndoById: validHistory(state.workspaceUndoById, false),
      workspaceRedoById: validHistory(state.workspaceRedoById, false),
      hydratedWorkspaceIds: makeRecent || firstLoad
        ? [...state.hydratedWorkspaceIds.filter((id) => id !== workspaceId), workspaceId] : state.hydratedWorkspaceIds,
    });
    invalidateAnchorPreviewCache();
  }

  function loadWorkspace(workspaceId: string, cache: WorkspaceCache, entry: WorkspaceCacheEntry, makeRecent: boolean): Promise<void> {
    const db = inkDb;
    const isCurrent = () => inkDb === db && workspaceCaches.get(db) === cache && cache.entries.get(workspaceId) === entry;
    const task = Promise.resolve(entry.inFlight).catch(() => undefined).then(async () => {
      if (!isCurrent() || entry.deleted) return;
      if (!get().hydrated) await hydrateFromDb();
      if (db === personalInkDb) {
        if (accountCacheBlocked()) return;
        const document = await db.documents.get(workspaceId);
        if (document && !isAccountRecordVisible(document, get().workspaceSettings)) return;
      }
      await readAfterConcurrentWrites(
        () => readWorkspaceContent(workspaceId, db, db === inkDb ? get().documents : undefined),
        () => isCurrent() && !entry.deleted,
        (data) => applyWorkspaceContent(workspaceId, cache, entry, data, makeRecent),
      );
    }).finally(() => {
      if (entry.inFlight !== task) return;
      entry.inFlight = undefined;
      if (isCurrent()) set((state) => ({ hydratingWorkspaceIds: state.hydratingWorkspaceIds.filter((id) => id !== workspaceId) }));
    });
    entry.inFlight = task;
    if (!get().hydratingWorkspaceIds.includes(workspaceId)) {
      set((state) => ({ hydratingWorkspaceIds: [...state.hydratingWorkspaceIds, workspaceId] }));
    }
    return task;
  }

  async function hydrateWorkspace(workspaceId: string, options?: { force?: boolean; protectWorkspaceIds?: readonly string[] }): Promise<void> {
    const cache = workspaceCache();
    const entry = workspaceEntry(cache, workspaceId);
    entry.request++;
    if (entry.deleted) return;
    if (!options?.force && get().hydratedWorkspaceIds.includes(workspaceId)) {
      set((state) => ({ hydratedWorkspaceIds: [...state.hydratedWorkspaceIds.filter((id) => id !== workspaceId), workspaceId] }));
    } else if (!options?.force && entry.inFlight) {
      await entry.inFlight;
    } else {
      await loadWorkspace(workspaceId, cache, entry, true);
    }
    for (const [backgroundId, evictionTimer] of backgroundEvictionTimers) {
      clearTimeout(evictionTimer);
      backgroundEvictionTimers.delete(backgroundId);
    }
    await enforceWorkspaceLimit(cache, workspaceId, options?.protectWorkspaceIds);
  }

  function hasUnflushedWorkspaceEdit(workspaceId: string, collection: RemoteWorkspaceBatch['collection'], id: string): boolean {
    const key = collection === 'spatialLinks' ? collection : `${collection}ByTarget` as const;
    return pendingEntities[key].has(id) || Boolean(writingEntities?.[key].has(id)) ||
      Boolean(streamLocalEdits.get(workspaceId)?.has(`${collection}:${id}`));
  }

  function beginRemoteWorkspaceBatches(workspaceId: string): void {
    const entry = workspaceEntry(workspaceCache(), workspaceId);
    entry.remoteRows ??= emptyPendingEntities();
    streamLocalEdits.set(workspaceId, new Set());
  }

  function applyRemoteWorkspaceBatch(workspaceId: string, batch: RemoteWorkspaceBatch): void {
    const state = get();
    const cache = workspaceCache();
    if (cache.activeId !== workspaceId && !state.hydratedWorkspaceIds.includes(workspaceId) &&
        !state.hydratingWorkspaceIds.includes(workspaceId)) return;
    const entry = workspaceEntry(cache, workspaceId);
    if (entry.deleted) return;
    const { collection, documentIds, deleteIds = [] } = batch;
    const remote = entry.remoteRows ??= emptyPendingEntities();
    const scope = entry.scope ??= workspaceContentScope(workspaceId, state.documents);
    if (documentIds) {
      entry.remoteDocumentIds ??= new Set();
      for (const id of documentIds) entry.remoteDocumentIds.add(id);
    }
    const belongs = (targetId: CanvasTargetId) => workspaceContainsTarget(scope, targetId)
      || Boolean(documentIds?.has(documentIdForTarget(targetId)));
    const clean = (id: string) => !hasUnflushedWorkspaceEdit(workspaceId, collection, id);
    const deletes = new Set(deleteIds.filter(clean));
    if (collection === 'spatialLinks') {
      const puts = new Map((batch.puts ?? []).filter(({ id, workspaceId: owner }) => owner === workspaceId && clean(id))
        .map((row) => [row.id, row]));
      for (const id of deletes) remote.spatialLinks.set(id, null);
      for (const [id, row] of puts) remote.spatialLinks.set(id, row);
      const links = state.spatialLinks.flatMap((row) => {
        if (row.workspaceId !== workspaceId) return [row];
        const put = puts.get(row.id);
        puts.delete(row.id);
        return put ? [put] : deletes.has(row.id) ? [] : [row];
      }).concat([...puts.values()]);
      if (links.length !== state.spatialLinks.length || links.some((link, index) => link !== state.spatialLinks[index])) {
        set({ spatialLinks: links });
        invalidateAnchorPreviewCache();
      }
      return;
    }

    const key = `${collection}ByTarget` as const;
    const overlay: Map<string, TargetRows | null> = remote[key];
    const byTarget: ByTarget<TargetRows> = state[key];
    const puts = new Map<string, TargetRows>();
    for (let row of batch.puts ?? []) {
      if (!clean(row.id) || !belongs(row.targetId)) continue;
      if (collection === 'strokes') row = normalizeCommittedStroke(row as Stroke);
      if (collection === 'pageFrames') row = normalizePageFrame(row as CanvasPageFrame);
      puts.set(row.id, row);
    }
    for (const id of deletes) overlay.set(id, null);
    for (const [id, row] of puts) overlay.set(id, row);
    const additions = groupTargetRows([...puts.values()]);
    const targets = new Set(Object.keys(additions) as CanvasTargetId[]);
    if (deletes.size || puts.size) {
      for (const target of Object.keys(byTarget) as CanvasTargetId[]) {
        if (!targets.has(target) && belongs(target) && byTarget[target].some(({ id }) => deletes.has(id) || puts.has(id))) {
          targets.add(target);
        }
      }
    }
    let next: ByTarget<TargetRows> | undefined;
    for (const target of targets) {
      const previous = byTarget[target] ?? [];
      const existingIds = new Set(previous.map(({ id }) => id));
      const incoming = (additions[target] ?? []).filter(({ id }) => !existingIds.has(id));
      const rows: TargetRows[] = [];
      let index = 0;
      const seen = new Set<string>();
      for (const row of previous) {
        const put = puts.get(row.id);
        if (seen.has(row.id) || (put ? put.targetId !== target : deletes.has(row.id))) continue;
        seen.add(row.id);
        while (index < incoming.length && compareTargetRows(incoming[index], row) < 0) rows.push(incoming[index++]);
        rows.push(put ?? row);
      }
      rows.push(...incoming.slice(index));
      if (rows.length === previous.length && rows.every((row, i) => row === previous[i])) continue;
      next ??= { ...byTarget };
      next[target] = rows;
      (entry.targets ??= new Set()).add(target);
    }
    if (next) {
      set({ [key]: next } as Partial<InkStore>);
      invalidateAnchorPreviewCache();
    }
  }

  function finishRemoteWorkspaceBatches(workspaceId: string): void {
    const entry = workspaceCache().entries.get(workspaceId);
    if (entry?.remoteRows) {
      entry.remoteRows = undefined;
      entry.remoteDocumentIds = undefined;
      contentRevision++;
    }
    streamLocalEdits.delete(workspaceId);
  }

  function otherWorkspaceContainsTarget(cache: WorkspaceCache, workspaceId: string, target: CanvasTargetId): boolean {
    return get().hydratedWorkspaceIds.some((otherId) => {
      if (otherId === workspaceId) return false;
      const other = cache.entries.get(otherId);
      return other?.targets?.has(target) || (other?.scope && workspaceContainsTarget(other.scope, target));
    });
  }

  function otherWorkspaceReferencesDoc(
    cache: WorkspaceCache, workspaceId: string, docId: string, documents: readonly InkDocument[],
  ): boolean {
    return get().hydratedWorkspaceIds.some((otherId) => {
      if (otherId === workspaceId) return false;
      const other = cache.entries.get(otherId);
      return Boolean(other?.scope?.docIds.has(docId) || workspaceContentScope(otherId, documents).docIds.has(docId));
    });
  }

  async function evictWorkspace(
    workspaceId: string, options?: { deleted?: boolean; documents?: readonly InkDocument[] }, onlyIfOverLimit = false,
  ): Promise<void> {
    const db = inkDb;
    const cache = workspaceCache(db);
    const entry = workspaceEntry(cache, workspaceId);
    const request = entry.request;
    if (options?.deleted) entry.deleted = true;
    await get().flushPersistence();
    if (inkDb !== db || workspaceCaches.get(db) !== cache || cache.entries.get(workspaceId) !== entry) return;
    const state = get();
    if (!options?.deleted && (entry.deleted || cache.activeId === workspaceId || entry.pins || entry.inFlight || entry.request !== request
      || (onlyIfOverLimit && state.hydratedWorkspaceIds.length <= MAX_HYDRATED_WORKSPACES))) return;

    const scope = workspaceContentScope(workspaceId, options?.documents ?? state.documents);
    const evictedStrokes = Object.entries(state.strokesByTarget).flatMap(([targetId, strokes]) =>
      strokes.filter((stroke) => (entry.targets?.has(targetId as CanvasTargetId) ||
        (entry.scope && workspaceContainsTarget(entry.scope, targetId as CanvasTargetId)) ||
        workspaceContainsTarget(scope, targetId as CanvasTargetId)) && !otherWorkspaceContainsTarget(cache, workspaceId, targetId as CanvasTargetId)));
    const belongs = (target: CanvasTargetId) => entry.targets?.has(target)
      || (entry.scope && workspaceContainsTarget(entry.scope, target)) || workspaceContainsTarget(scope, target);
    if (workspaceHasPendingWrites(workspaceId, entry)
      || (!options?.deleted && [...eraseSessions.keys()].some(belongs))) return;

    const remove = (target: CanvasTargetId) => belongs(target) && !otherWorkspaceContainsTarget(cache, workspaceId, target);
    function withoutWorkspace<T>(items: Record<string, T>): Record<string, T> {
      return Object.fromEntries(Object.entries(items).filter(([target]) => !remove(target as CanvasTargetId)));
    }
    function withoutWorkspaceHistory(history: Record<string, TargetBatchEdit[][]>, targetScoped: boolean) {
      return Object.fromEntries(Object.entries(targetScoped ? withoutWorkspace(history) : history)
        .filter(([key]) => targetScoped || key !== workspaceId)
        .map(([key, batches]) => [key, batches.filter((batch) => batch.every((edit) => {
          if (edit.collection === 'workspace') return edit.workspaceId !== workspaceId;
          if (edit.collection === 'layers' || edit.collection === 'pdfPages') {
            return !edit.docId || workspaceIdForDocument(state.documents, edit.docId) !== workspaceId;
          }
          const target = editTarget(edit);
          return (!target || !remove(target)) && (edit.collection !== 'spatialLinks'
            || [...edit.inserted, ...edit.removed].every(({ entity }) => entity.workspaceId !== workspaceId));
        }))])
        .filter(([, batches]) => (batches as TargetBatchEdit[][]).length > 0));
    }
    const removedSessions = new Map<CanvasTargetId, EraseSession>();
    for (const [target, session] of eraseSessions) {
      if (!remove(target)) continue;
      discardEraseSession(target);
      removedSessions.set(target, session);
    }
    for (const target of [...targetStrokeIndexes.keys()]) {
      if (remove(target)) targetStrokeIndexes.delete(target);
    }
    cache.entries.delete(workspaceId);
    set({
      strokesByTarget: withoutWorkspace(state.strokesByTarget),
      notesByTarget: withoutWorkspace(state.notesByTarget),
      clipsByTarget: withoutWorkspace(state.clipsByTarget),
      docRefsByTarget: withoutWorkspace(state.docRefsByTarget),
      pageFramesByTarget: withoutWorkspace(state.pageFramesByTarget),
      imagesByTarget: withoutWorkspace(state.imagesByTarget),
      undoByTarget: withoutWorkspaceHistory(state.undoByTarget, true),
      redoByTarget: withoutWorkspaceHistory(state.redoByTarget, true),
      workspaceUndoById: withoutWorkspaceHistory(state.workspaceUndoById, false),
      workspaceRedoById: withoutWorkspaceHistory(state.workspaceRedoById, false),
      selectionByTarget: withoutWorkspace(state.selectionByTarget),
      erasePreviewByTarget: withoutWorkspace(state.erasePreviewByTarget),
      spatialLinks: state.spatialLinks.filter((link) => link.workspaceId !== workspaceId),
      hydratedWorkspaceIds: state.hydratedWorkspaceIds.filter((id) => id !== workspaceId),
      hydratingWorkspaceIds: state.hydratingWorkspaceIds.filter((id) => id !== workspaceId),
    });
    for (const [target, session] of removedSessions) resetPublishedErasePreview(target, session);
    if (evictedStrokes.length) {
      strokeGeometryCache.deleteStrokes(evictedStrokes);
      releaseRasterStrokes(evictedStrokes, true);
    }
    backgroundEvictionTimers.delete(workspaceId);
    const evictedDocIds = new Set(scope.docIds);
    for (const docId of entry.scope?.docIds ?? []) evictedDocIds.add(docId);
    for (const docId of evictedDocIds) {
      if (otherWorkspaceReferencesDoc(cache, workspaceId, docId, state.documents)) continue;
      previewBitmapCache.invalidate(docId);
      previewBitmapCache.invalidate(pageFrameBitmapKey(docId));
    }
    invalidateAnchorPreviewCache();
    canvasMemoryGovernor.enforceBudget();
  }

  async function enforceWorkspaceLimit(cache: WorkspaceCache, current?: string, protectedIds?: readonly string[]): Promise<void> {
    const attempted = new Set<string>();
    while (cache === workspaceCache() && get().hydratedWorkspaceIds.length > MAX_HYDRATED_WORKSPACES) {
      const victim = get().hydratedWorkspaceIds.find((id) => {
        const entry = cache.entries.get(id);
        return id !== current && id !== cache.activeId && !protectedIds?.includes(id)
          && !entry?.pins && !entry?.inFlight && !backgroundEvictionTimers.has(id) && !attempted.has(id);
      });
      if (!victim) break;
      attempted.add(victim);
      await evictWorkspace(victim, undefined, true);
    }
  }

  function scheduleBackgroundWorkspaceEviction(cache: WorkspaceCache, workspaceId: string): void {
    if (!get().hydratedWorkspaceIds.includes(workspaceId) || workspaceId === cache.activeId ||
        backgroundEvictionTimers.has(workspaceId)) return;
    const entry = cache.entries.get(workspaceId);
    if (!entry || entry.pins || entry.inFlight || workspaceHasPendingWrites(workspaceId, entry) ||
      [...eraseSessions.keys()].some((target) =>
      entry.targets?.has(target) || (entry.scope && workspaceContainsTarget(entry.scope, target)))) return;
    const evictionTimer = setTimeout(() => {
      backgroundEvictionTimers.delete(workspaceId);
      if (cache !== workspaceCache() || cache.activeId === workspaceId) return;
      void evictWorkspace(workspaceId).catch((error: unknown) => set({ persistenceError: errorMessage(error) }));
    }, BACKGROUND_WORKSPACE_EVICT_GRACE_MS);
    backgroundEvictionTimers.set(workspaceId, evictionTimer);
  }

  function workspaceHasPendingWrites(workspaceId: string, entry: WorkspaceCacheEntry): boolean {
    const belongs = (target: CanvasTargetId) => entry.targets?.has(target) ||
      Boolean(entry.scope && workspaceContainsTarget(entry.scope, target));
    if ([...pendingTargets].some(belongs) || pendingLinkWorkspaces.has(workspaceId) ||
        [...pendingOps.values()].some((operation) => operation.documentId === workspaceId || entry.scope?.docIds.has(operation.documentId))) return true;
    if (!writingEntities) return false;
    return [writingEntities.strokesByTarget, writingEntities.notesByTarget, writingEntities.clipsByTarget,
      writingEntities.docRefsByTarget, writingEntities.pageFramesByTarget, writingEntities.imagesByTarget]
      .some((entities) => [...entities.values()].some((entity) => entity !== null && belongs(entity.targetId)));
  }

  function scheduleWorkspaceLimit(cache: WorkspaceCache): void {
    void enforceWorkspaceLimit(cache).catch((error: unknown) => set({ persistenceError: errorMessage(error) }));
  }

  function setActiveWorkspaceId(workspaceId: string | null): void {
    const cache = workspaceCache();
    if (cache.activeId === workspaceId) return;
    const previousWorkspaceId = cache.activeId;
    cache.activeId = workspaceId;
    const currentTimer = workspaceId ? backgroundEvictionTimers.get(workspaceId) : undefined;
    if (currentTimer !== undefined) {
      clearTimeout(currentTimer);
      backgroundEvictionTimers.delete(workspaceId!);
    }
    if (workspaceId) workspaceEntry(cache, workspaceId).request++;
    if (previousWorkspaceId && previousWorkspaceId !== workspaceId) {
      scheduleBackgroundWorkspaceEviction(cache, previousWorkspaceId);
    }
    void enforceWorkspaceLimit(cache, workspaceId ?? undefined).catch((error: unknown) => set({ persistenceError: errorMessage(error) }));
  }

  function pinWorkspace(workspaceId: string): () => void {
    const cache = workspaceCache();
    const entry = workspaceEntry(cache, workspaceId);
    entry.request++;
    entry.pins++;
    let pinned = true;
    return () => {
      if (!pinned) return;
      pinned = false;
      entry.pins--;
      scheduleWorkspaceLimit(cache);
    };
  }

  async function writeBatch(entities: PendingEntities, preferences: Partial<InkPreferences>, ops: Map<string, SyncOperation>,
    migrateSettings: boolean, toolWheel?: WorkspaceToolWheel, checkpoint?: PopoutInkCheckpoint,
    workspaceSettingsPatch?: Partial<WorkspaceSettings>, writeWorkspaceSettingsAuth = false,
    authRevision = workspaceSettingsAuthRevision): Promise<void> {
    const db = inkDb;
    const imageMetadata = new Map<string, ReturnType<typeof extractInlineImageToBlob>>();
    async function storedImage<T extends { imageDataUrl: string }>(entity: T): Promise<T> {
      const imageDataUrl = typeof entity.imageDataUrl === 'string' ? entity.imageDataUrl : '';
      if (!imageDataUrl.startsWith('data:image/')) return entity;
      let metadata = imageMetadata.get(imageDataUrl);
      if (!metadata) {
        metadata = extractInlineImageToBlob(imageDataUrl);
        imageMetadata.set(imageDataUrl, metadata);
      }
      return { ...entity, ...(await metadata), imageDataUrl: '' };
    }
    const persistedEntities: PendingEntities = {
      ...entities,
      clipsByTarget: new Map(await Promise.all([...entities.clipsByTarget].map(async ([id, entity]) =>
        [id, entity ? await storedImage(entity) : null] as const))),
      imagesByTarget: new Map(await Promise.all([...entities.imagesByTarget].map(async ([id, entity]) =>
        [id, entity ? await storedImage(entity) : null] as const))),
    };
    const persistedOps = await Promise.all([...ops.values()].map(async (operation) => {
      if ((operation.collection !== 'clips' && operation.collection !== 'images') || operation.action !== 'put' ||
          !operation.value || typeof operation.value !== 'object' || Array.isArray(operation.value)) return operation;
      return { ...operation, value: await storedImage(operation.value as { imageDataUrl: string }) };
    }));
    const tables = [db.strokes, db.notes, db.clips, db.docRefs, db.pageFrames, db.images, db.kv, db.spatialLinks,
      db.toolSets, db.syncOps, db.syncVersions].filter(Boolean);
    const rebased = await db.transaction('rw', tables, async () => {
      if (checkpoint && await isPopoutBatchCommitted(checkpoint)) return;
      const entityOps = persistedOps.filter((op) => Object.hasOwn(syncRowCollections, op.collection));
      const durableHeads = db.syncOps && db.syncVersions ? await readEntitySyncTimestamps(db, entityOps) : new Map<string, number>();
      const timestamps = new Map<string, number>();
      const overrides = new Map<VersionedEntity, number>();
      const queuedOps = persistedOps.map((op) => {
        const key = syncEntityKey(op);
        const head = durableHeads.get(key);
        if (head === undefined || op.timestamp > head) return op;
        const timestamp = head + 1;
        timestamps.set(key, timestamp);
        const collection = syncRowCollections[op.collection as keyof typeof syncRowCollections];
        const row = entities[collection].get(op.entityId);
        if (row) overrides.set(row, timestamp);
        if (op.action === 'delete') return { ...op, timestamp };
        const value = op.action === 'patch' && collection === 'strokesByTarget' && row
          ? strokeMetadataPatchValue({ ...row as Stroke, updatedAt: timestamp })
          : { ...op.value as object, updatedAt: timestamp };
        return { ...op, timestamp, value };
      });
      const writes: PromiseLike<unknown>[] = [];
      function writeEntities<T extends { updatedAt?: number }>(
        table: { bulkPut(rows: T[]): PromiseLike<unknown>; bulkDelete(keys: string[]): PromiseLike<unknown> },
        changes: Map<string, T | null>, collection: string, prepare?: (row: T) => T,
      ): void {
        const puts: T[] = [];
        const deletes: string[] = [];
        for (const [id, value] of changes) {
          if (value === null) deletes.push(id);
          else {
            const timestamp = timestamps.get(`${collection}:${id}`);
            const row = timestamp === undefined ? value : { ...value, updatedAt: timestamp };
            puts.push(prepare ? prepare(row) : row);
          }
        }
        if (puts.length > 0) writes.push(table.bulkPut(puts));
        if (deletes.length > 0) writes.push(table.bulkDelete(deletes));
      }
      writeEntities(db.strokes, entities.strokesByTarget, 'strokes', (stroke) => toPlainStroke(stripLegacyTranscriptionStrokeIds(stroke)));
      writeEntities(db.notes, entities.notesByTarget, 'notes');
      writeEntities(db.clips, persistedEntities.clipsByTarget, 'clips');
      writeEntities(db.docRefs, entities.docRefsByTarget, 'docRefs');
      writeEntities(db.pageFrames, entities.pageFramesByTarget, 'pageFrames');
      writeEntities(db.images, persistedEntities.imagesByTarget, 'images');
      writeEntities(db.spatialLinks, entities.spatialLinks, 'spatialLinks');
      writeEntities(db.toolSets, entities.toolSets, 'toolPresets');
      if (toolWheel) writes.push(db.kv.put({ key: LAST_ACTIVE_TOOL_WHEEL_KEY, value: toolWheel }));
      if (migrateSettings || Object.keys(preferences).length > 0 || workspaceSettingsPatch) {
        const stored = await db.kv.get(settingsKey);
        const existing = migrateStoredPreferences(stored?.value as Partial<InkPreferences> | undefined);
        const existingWorkspaceSettings = existing?.workspaceSettings ?? defaultWorkspaceSettings;
        const nextWorkspaceSettings = workspaceSettingsPatch
          ? { ...existingWorkspaceSettings, ...workspaceSettingsPatch }
          : existingWorkspaceSettings;
        const canWriteAuthTokens = writeWorkspaceSettingsAuth && authRevision === workspaceSettingsAuthRevision;
        if (workspaceSettingsPatch && !canWriteAuthTokens) {
          nextWorkspaceSettings.authToken = existingWorkspaceSettings.authToken;
          nextWorkspaceSettings.refreshToken = existingWorkspaceSettings.refreshToken;
        }
        if (workspaceSettingsPatch && 'accountProfile' in workspaceSettingsPatch && workspaceSettingsPatch.accountProfile === undefined) {
          delete nextWorkspaceSettings.accountProfile;
        }
        const value = {
          settingsVersion: CURRENT_SETTINGS_VERSION,
          ...existing,
          ...preferences,
          ...(workspaceSettingsPatch && { workspaceSettings: nextWorkspaceSettings }),
        };
        writes.push(db.kv.put({ key: settingsKey, value }));
      }
      if (checkpoint) writes.push(markPopoutBatchCommitted(checkpoint));
      await Promise.all(writes);
      if (queuedOps.length && db.syncOps) await putCoalescedSyncOps(queuedOps, db.syncOps);
      return overrides;
    });
    if (rebased) for (const [row, timestamp] of rebased) entityTimestampFloors.set(row, timestamp);
  }

  function hasPendingInkWork(): boolean {
    return pendingEntities.strokesByTarget.size > 0 ||
      pendingEntities.notesByTarget.size > 0 ||
      pendingEntities.clipsByTarget.size > 0 ||
      pendingEntities.docRefsByTarget.size > 0 ||
      pendingEntities.pageFramesByTarget.size > 0 ||
      pendingEntities.imagesByTarget.size > 0 ||
      pendingEntities.spatialLinks.size > 0 ||
      pendingEntities.toolSets.size > 0 ||
      Boolean(pendingToolWheel) ||
      Object.keys(pendingPreferences).length > 0 ||
      Boolean(pendingWorkspaceSettingsPatch) ||
      pendingSettingsMigration;
  }

  function flushInkOnly(): Promise<void> {
    if (flushInFlight) return flushInFlight;
    let failed = false;
    flushInFlight = Promise.resolve().then(async () => {
      if (!get().hydrated) await hydrateFromDb();
      while (hasPendingInkWork()) {
        const entities = pendingEntities;
        const targets = pendingTargets;
        const clips = pendingClipCreations;
        const linkWorkspaces = pendingLinkWorkspaces;
        const preferences = pendingPreferences;
        const workspaceSettingsPatch = pendingWorkspaceSettingsPatch;
        const writeWorkspaceSettingsAuth = pendingWorkspaceSettingsAuthWrite;
        const authRevision = workspaceSettingsAuthRevision;
        const ops = pendingOps;
        const migrateSettings = pendingSettingsMigration;
        const toolWheel = pendingToolWheel;
        const checkpoint = popoutCheckpoint && ops.size
          ? { ...popoutCheckpoint, revision: ++popoutCheckpoint.revision } : undefined;
        if (checkpoint) checkpointInFlight = { revision: checkpoint.revision, ops: [...ops.values()], targetIds: [...targets] };
        pendingToolWheel = undefined;
        writingEntities = entities;
        pendingEntities = emptyPendingEntities();
        pendingTargets = new Set();
        pendingClipCreations = new Map();
        pendingLinkWorkspaces = new Set();
        pendingPreferences = {};
        pendingWorkspaceSettingsPatch = undefined;
        pendingWorkspaceSettingsAuthWrite = false;
        pendingOps = new Map();
        pendingSettingsMigration = false;
        try {
          await withIdbQuotaRetry(() => writeBatch(entities, preferences, ops, migrateSettings, toolWheel, checkpoint,
            workspaceSettingsPatch, writeWorkspaceSettingsAuth, authRevision));
          contentRevision++;
        } catch (error) {
          pendingEntities = {
            strokesByTarget: new Map([...entities.strokesByTarget, ...pendingEntities.strokesByTarget]),
            notesByTarget: new Map([...entities.notesByTarget, ...pendingEntities.notesByTarget]),
            clipsByTarget: new Map([...entities.clipsByTarget, ...pendingEntities.clipsByTarget]),
            docRefsByTarget: new Map([...entities.docRefsByTarget, ...pendingEntities.docRefsByTarget]),
            pageFramesByTarget: new Map([...entities.pageFramesByTarget, ...pendingEntities.pageFramesByTarget]),
            imagesByTarget: new Map([...entities.imagesByTarget, ...pendingEntities.imagesByTarget]),
            spatialLinks: new Map([...entities.spatialLinks, ...pendingEntities.spatialLinks]),
            toolSets: new Map([...entities.toolSets, ...pendingEntities.toolSets]),
          };
          pendingTargets = new Set([...targets, ...pendingTargets]);
          pendingLinkWorkspaces = new Set([...linkWorkspaces, ...pendingLinkWorkspaces]);
          pendingClipCreations = new Map([...clips, ...pendingClipCreations]);
          for (const [id, clip] of pendingEntities.clipsByTarget) {
            if (!pendingClipCreations.has(id)) continue;
            if (clip) pendingClipCreations.set(id, clip);
            else pendingClipCreations.delete(id);
          }
          let retryWorkspacePatch = workspaceSettingsPatch;
          if (authRevision !== workspaceSettingsAuthRevision && retryWorkspacePatch) {
            const { authToken: _authToken, refreshToken: _refreshToken, ...nonTokenPatch } = retryWorkspacePatch;
            retryWorkspacePatch = Object.keys(nonTokenPatch).length ? nonTokenPatch : undefined;
          }
          if (retryWorkspacePatch) {
            pendingWorkspaceSettingsPatch = { ...retryWorkspacePatch, ...(pendingWorkspaceSettingsPatch ?? {}) };
          }
          pendingPreferences = { ...preferences, ...pendingPreferences };
          pendingWorkspaceSettingsAuthWrite ||= writeWorkspaceSettingsAuth && authRevision === workspaceSettingsAuthRevision;
          pendingOps = new Map([...ops, ...pendingOps]);
          pendingSettingsMigration ||= migrateSettings;
          pendingToolWheel ??= toolWheel;
          throw error;
        } finally {
          writingEntities = undefined;
          checkpointInFlight = undefined;
        }
        const workspaceForDoc = (docId: string) => get().documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
        const updatedAt = Date.now();
        for (const targetId of targets) {
          const docId = documentIdForTarget(targetId);
          multiWindowSync.publish({ type: 'ink-target-updated', workspaceId: workspaceForDoc(docId), targetId, docId, updatedAt });
        }
        for (const clip of clips.values()) {
          multiWindowSync.publish({ type: 'pdf-clip-created', targetId: clip.targetId, sourceDocId: clip.sourceDocId,
            pageNumber: clip.sourcePage, clipId: clip.id, workspaceId: workspaceForDoc(documentIdForTarget(clip.targetId)) });
        }
        for (const workspaceId of linkWorkspaces) multiWindowSync.publish({ type: 'spatial-links-updated', workspaceId });
      }
      set({ persistenceError: null });
    }).catch((error) => {
      failed = true;
      set({ persistenceError: errorMessage(error) });
      throw error;
    }).finally(() => {
      flushInFlight = undefined;
      if (!failed && hasPendingInkWork() && timer === undefined && !cancelDeferredPersistence) schedulePersistence();
    });
    return flushInFlight;
  }

  async function flushPersistence(): Promise<void> {
    cancelScheduledPersistence();
    const chunkFlush = flushChunkTargetOperations();
    if (chunkFlush) await chunkFlush;
    do {
      await flushInkOnly();
    } while (hasPendingInkWork() || flushInFlight);

    await flushLibrary();

    while (hasPendingInkWork() || flushInFlight) {
      cancelScheduledPersistence();
      await flushInkOnly();
    }
    set({ persistenceError: null });
  }

  function checkpointPopoutInk(): void {
    if (!popoutCheckpoint) return;
    const batches = checkpointInFlight ? [checkpointInFlight] : [];
    if (pendingOps.size) {
      batches.push({ revision: popoutCheckpoint.revision + 1, ops: [...pendingOps.values()], targetIds: [...pendingTargets] });
    }
    if (batches.length) writePopoutInkCheckpoint(popoutCheckpoint, batches);
  }

  function unaffectedHistory(
    state: InkStore,
    changedEntityIds: Set<string>,
    changedLayersByDoc?: ReadonlyMap<string, ReadonlySet<LayerId>>,
  ) {
    function validHistory(history: Record<string, TargetBatchEdit[][]>) {
      return Object.fromEntries(Object.entries(history).map(([target, batches]) => {
        const unaffected = batches.filter((batch) => batch.every((edit) => {
          if (edit.collection === 'layers') return !layerEditConflicts(edit, changedLayersByDoc);
          return !('inserted' in edit) || [...edit.inserted, ...edit.removed].every(({ entity }) => !changedEntityIds.has(entity.id));
        }));
        return [target, unaffected] as const;
      }).filter(([, batches]) => batches.length > 0));
    }
    return { undoByTarget: validHistory(state.undoByTarget), redoByTarget: validHistory(state.redoByTarget),
      workspaceUndoById: validHistory(state.workspaceUndoById), workspaceRedoById: validHistory(state.workspaceRedoById) };
  }

  function pruneLayerHistory(changedLayersByDoc: ReadonlyMap<string, ReadonlySet<LayerId>>): void {
    if (!changedLayersByDoc.size) return;
    set((state) => unaffectedHistory(state, new Set(), changedLayersByDoc));
  }

  function applyRoomStrokes(workspaceId: string, targetId: CanvasTargetId, changes: ReadonlyMap<string, Stroke | null>): boolean {
    const state = get();
    const entry = workspaceCache().entries.get(workspaceId);
    const mounted = useCollabStore.getState().committedStrokeIdsByTarget[targetId] !== undefined;
    if (state.activeTabId !== workspaceId || !state.hydratedWorkspaceIds.includes(workspaceId) ||
        entry?.deleted || entry?.remoteRows || eraseSessions.has(targetId) ||
        (!mounted && targetId !== `board:${workspaceId}`) ||
        !workspaceContainsTarget(entry?.scope ?? workspaceContentScope(workspaceId, state.documents), targetId)) return false;
    for (const id of changes.keys()) if (hasUnflushedWorkspaceEdit(workspaceId, 'strokes', id)) return false;

    const previous = state.strokesByTarget[targetId] ?? [];
    const removed: Stroke[] = [];
    const inserted = [...changes.values()].filter((row): row is Stroke => row !== null)
      .map(normalizeCommittedStroke).sort(compareTargetRows);
    const next: Stroke[] = [];
    let index = 0;
    for (const row of previous) {
      if (changes.has(row.id)) {
        removed.push(row);
        continue;
      }
      while (index < inserted.length && compareTargetRows(inserted[index], row) < 0) next.push(inserted[index++]);
      next.push(row);
    }
    next.push(...inserted.slice(index));
    contentRevision++;
    if (!removed.length && !inserted.length) return true;
    if (entry) (entry.targets ??= new Set()).add(targetId);
    recordIncrementalStrokeChange(previous, next, removed, inserted);
    set({ strokesByTarget: { ...state.strokesByTarget, [targetId]: next },
      ...unaffectedHistory(state, new Set(changes.keys())) });
    invalidateAnchorPreviewCache(targetId);
    return true;
  }

  async function refreshWindowContent(requestedTargets: readonly CanvasTargetId[], requestedWorkspaces: readonly string[], canApply: () => boolean,
    targetsByCollection?: InkTargetChanges): Promise<boolean> {
    const db = inkDb;
    const cache = workspaceCache(db);
    const isCurrent = () => inkDb === db && workspaceCaches.get(db) === cache;
    const relevantTargets = (targets: readonly CanvasTargetId[]) => {
      if (!targets.length) return [];
      const state = get();
      const ids = new Set([...state.hydratedWorkspaceIds, ...state.hydratingWorkspaceIds]);
      const scopes = [...ids].map((id) => ({
        entry: cache.entries.get(id),
        current: workspaceContentScope(id, state.documents),
      }));
      return targets.filter((target) => pendingTargets.has(target) || state.strokesByTarget[target] ||
        state.notesByTarget[target] || state.clipsByTarget[target] || state.docRefsByTarget[target] ||
        state.pageFramesByTarget[target] || state.imagesByTarget[target] ||
        scopes.some(({ entry, current }) => entry?.targets?.has(target) || workspaceContainsTarget(current, target) ||
          (entry?.scope && workspaceContainsTarget(entry.scope, target))));
    };
    const relevantWorkspaces = (ids: readonly string[]) => {
      const state = get();
      return ids.filter((id) => state.hydratedWorkspaceIds.includes(id) || state.hydratingWorkspaceIds.includes(id) ||
        pendingLinkWorkspaces.has(id) || state.spatialLinks.some((link) => link.workspaceId === id));
    };
    let targetIds = relevantTargets(requestedTargets);
    let workspaceIds = relevantWorkspaces(requestedWorkspaces);
    if (!targetIds.length && !workspaceIds.length) return true;
    await flushPersistence();
    if (!isCurrent()) return true;
    if (!canApply()) return false;
    const collectionTargets = (collection: InkCollection) => targetsByCollection
      ? targetIds.filter((target) => targetsByCollection[collection]?.has(target)) : targetIds;
    const strokeTargets = collectionTargets('strokesByTarget');
    const noteTargets = collectionTargets('notesByTarget');
    const clipTargets = collectionTargets('clipsByTarget');
    const docRefTargets = collectionTargets('docRefsByTarget');
    const pageFrameTargets = collectionTargets('pageFramesByTarget');
    const imageTargets = collectionTargets('imagesByTarget');
    // A workspace opening concurrently must retry a hydration read that preceded the room commit.
    if (targetsByCollection) contentRevision++;
    const revision = contentRevision;
    const [strokes, notes, clips, docRefs, pageFrames, images, links] = await db.transaction(
      'r', [db.strokes, db.notes, db.clips, db.docRefs, db.pageFrames, db.images, db.spatialLinks],
      async () => Promise.all([
        strokeTargets.length ? (async () => {
          const rows: Stroke[] = [];
          const legacyIds: string[] = [];
          await db.strokes.where('targetId').anyOf(strokeTargets).each((stroke) => {
            if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
            rows.push(stripLegacyTranscriptionStrokeIds(stroke));
          });
          if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(db, legacyIds);
          return rows;
        })() : [],
        noteTargets.length ? db.notes.where('targetId').anyOf(noteTargets).toArray() : [],
        clipTargets.length ? db.clips.where('targetId').anyOf(clipTargets).toArray() : [],
        docRefTargets.length ? db.docRefs.where('targetId').anyOf(docRefTargets).toArray() : [],
        pageFrameTargets.length ? db.pageFrames.where('targetId').anyOf(pageFrameTargets).toArray() : [],
        imageTargets.length ? db.images.where('targetId').anyOf(imageTargets).toArray() : [],
        workspaceIds.length ? db.spatialLinks.where('workspaceId').anyOf(workspaceIds).toArray() : [],
      ]),
    );
    if (!isCurrent()) return true;
    targetIds = relevantTargets(targetIds);
    workspaceIds = relevantWorkspaces(workspaceIds);
    if (!canApply() || revision !== contentRevision || flushInFlight ||
      collectionTargets('strokesByTarget').some((targetId) => eraseSessions.has(targetId))) return false;
    const state = get();
    const changedTargets = new Set<CanvasTargetId>();
    const changedEntityIds = new Set<string>();
    function reload<T extends { id: string; targetId: CanvasTargetId; createdAt: number }>(
      collection: InkCollection, rows: T[], local: ByTarget<T>, pending: Map<string, T | null>,
    ): ByTarget<T> {
      const targets = collectionTargets(collection);
      if (!targets.length) return local;
      const grouped = groupTargetRows(mergePendingRows(rows, pending));
      let next = local;
      for (const targetId of targets) {
        const previous = local[targetId] ?? [];
        const fromDisk = grouped[targetId] ?? [];
        const byId = new Map(previous.map((entity) => [entity.id, entity]));
        const entries = fromDisk.map((entity) => {
          const before = byId.get(entity.id);
          return before && sameEntity(before, entity) ? before : entity;
        });
        if (entries.length === previous.length && entries.every((entity, index) => entity === previous[index])) continue;
        const current = new Set(entries);
        for (const entity of previous) if (!current.has(entity)) changedEntityIds.add(entity.id);
        for (const entity of entries) if (!byId.has(entity.id)) changedEntityIds.add(entity.id);
        if (next === local) next = { ...local };
        next[targetId] = entries;
        changedTargets.add(targetId);
      }
      return next;
    }
    const content = {
      strokesByTarget: reload('strokesByTarget', strokes, state.strokesByTarget,
        new Map([...pendingEntities.strokesByTarget].map(([id, stroke]) => [id, stroke ? stripLegacyTranscriptionStrokeIds(stroke) : null]))),
      notesByTarget: reload('notesByTarget', notes, state.notesByTarget, pendingEntities.notesByTarget),
      clipsByTarget: reload('clipsByTarget', clips, state.clipsByTarget, pendingEntities.clipsByTarget),
      docRefsByTarget: reload('docRefsByTarget', docRefs, state.docRefsByTarget, pendingEntities.docRefsByTarget),
      pageFramesByTarget: reload('pageFramesByTarget', pageFrames.map(normalizePageFrame), state.pageFramesByTarget, pendingEntities.pageFramesByTarget),
      imagesByTarget: reload('imagesByTarget', images, state.imagesByTarget, pendingEntities.imagesByTarget),
    };
    const refreshedWorkspaces = new Set(workspaceIds);
    const spatialLinks = workspaceIds.length
      ? mergePendingRows([...state.spatialLinks.filter(({ workspaceId }) => !refreshedWorkspaces.has(workspaceId)),
        ...links.filter(({ workspaceId }) => refreshedWorkspaces.has(workspaceId))],
        pendingEntities.spatialLinks)
      : state.spatialLinks;
    if (changedTargets.size || spatialLinks !== state.spatialLinks) {
      contentRevision++;
      for (const target of changedTargets) {
        const source = content.strokesByTarget[target];
        if (source) strokeIdsForSource(source);
      }
      const linksById = new Map(spatialLinks.map((link) => [link.id, link]));
      for (const link of state.spatialLinks) {
        if (!sameValue(link, linksById.get(link.id))) changedEntityIds.add(link.id);
      }
      set({ ...content, spatialLinks, ...unaffectedHistory(state, changedEntityIds) });
      if (workspaceIds.length) invalidateAnchorPreviewCache();
      else for (const targetId of changedTargets) invalidateAnchorPreviewCache(targetId);
    }
    return true;
  }

  return {
    ...defaultPreferences,
    ...initialLibrary,
    ...wheelStateFields(buildToolWheelFromStore(defaultPreferences)),
    activePdfName: null,
    activePdfDocId: null,
    scratchpadPinnedPageId: null,
    pdfPageCount: 0,
    pdfCurrentPage: 1,
    pdfJumpRequest: null,
    erasePreviewByTarget: {},
    layerNotice: null,
    strokesByTarget: {},
    notesByTarget: {},
    clipsByTarget: {},
    docRefsByTarget: {},
    pageFramesByTarget: {},
    imagesByTarget: {},
    undoByTarget: {},
    redoByTarget: {},
    workspaceUndoById: {},
    workspaceRedoById: {},
    selectionByTarget: {},
    hiddenAuthorIds: [],
    highlightedAuthorId: null,
    protectOwnerLayer: false,
    allowForkExport: true,
    isSharedWorkspace: false,
    workspaceOwnerUserId: null,
    hydrated: false,
    hydratedWorkspaceIds: [],
    hydratingWorkspaceIds: [],
    persistenceError: null,
    spatialLinks: [],
    linkingDraft: null,
    reboxingLink: null,
    pdfLinkMode: 'clip',
    navHistory: [],
    toolSets: [...BUILT_IN_TOOL_SETS],
    lastActiveToolWheel: null,
    lastToolWheelBeforePreset: null,
    timeMachineOpen: false,
    timeMachinePreview: null,
    workspaceSnapshots: [],
    userHasNavigatedLocally: false,
    localLastInteractionAt: 0,
    pendingRemoteHandoff: null,
    recentAiBatch: null,

    addResourceCard: (card, link) => {
      if (!canEditWorkspaceContent()) return false;
      const { targetId } = card;
      const note = 'content' in card;
      const entity = routeEntityInsertion(card, note ? 'tool:text' : 'tool:images');
      if (!entity || !layerWritable(targetId, entity)) return false;
      const collection = note ? 'notesByTarget' : 'imagesByTarget';
      const index = get()[collection][targetId]?.length ?? 0;
      commit(targetId, { collection, removed: [], inserted: [{ entity, index }] } as TargetEdit,
        { collection: 'spatialLinks', removed: [], inserted: [{ entity: link, index: get().spatialLinks.length }] });
      return true;
    },
    addSpatialLink: (link, options) => {
      if (!get().spatialLinks.some(({ id }) => id === link.id)) saveSpatialLink(structuredClone(link), false, options?.recordHistory);
    },
    updateSpatialLink: (id, patch) => {
      const link = get().spatialLinks.find((entry) => entry.id === id);
      if (link && (Object.keys(patch) as (keyof typeof patch)[]).some((key) => !sameValue(link[key], patch[key]))) {
        saveSpatialLink({ ...link, ...structuredClone(patch) });
      }
    },
    deleteSpatialLink: (id) => {
      const link = get().spatialLinks.find((entry) => entry.id === id);
      if (link) saveSpatialLink(link, true);
      if (get().reboxingLink?.linkId === id) set({ reboxingLink: null });
    },
    updateSpatialAnchorOffset: (linkId, side, badgeOffset) => {
      if (badgeOffset && (!Number.isFinite(badgeOffset.dx) || !Number.isFinite(badgeOffset.dy))) return;
      editAnchor(linkId, side, (anchor) => sameValue(anchor.badgeOffset, badgeOffset) ? anchor
        : { ...anchor, badgeOffset: badgeOffset && { ...badgeOffset } });
    },
    renameSpatialLink: (linkId, label) => get().updateSpatialLink(linkId, { label: label.trim() || undefined }),
    updateSpatialAnchorRegion: (linkId, side, bbox, elementIds) => {
      const { minX, minY, maxX, maxY } = bbox;
      if (![minX, minY, maxX, maxY].every(Number.isFinite) || minX >= maxX || minY >= maxY) return;
      editAnchor(linkId, side, (anchor) => sameValue(anchor.bbox, bbox) && sameValue(anchor.elementIds, elementIds) ? anchor
        : { ...anchor, bbox: { ...bbox }, elementIds: elementIds?.slice() });
    },
    transformSpatialAnchorsForTarget: (targetId, transforms) => commit(targetId, anchorEdits(targetId, transforms)),
    startSpatialLinkRebox: (reboxingLink) => {
      const link = get().spatialLinks.find(({ id }) => id === reboxingLink.linkId);
      if (link?.[reboxingLink.side].targetId === reboxingLink.targetId) set({ reboxingLink, linkingDraft: null });
    },
    cancelSpatialLinkRebox: () => set({ reboxingLink: null }),
    commitSpatialLinkRebox: (targetId, bbox) => {
      const { reboxingLink } = get();
      if (!reboxingLink || reboxingLink.targetId !== targetId) return false;
      get().updateSpatialAnchorRegion(reboxingLink.linkId, reboxingLink.side, bbox);
      set({ reboxingLink: null });
      return true;
    },
    setPdfLinkMode: (pdfLinkMode) => set({ pdfLinkMode }),
    startLinkingDraft: (linkingDraft) => set({ linkingDraft: structuredClone(linkingDraft), reboxingLink: null }),
    cancelLinkingDraft: () => set({ linkingDraft: null }),
    completeLinkingDraft: (target, label) => {
      if (!canEditWorkspaceContent()) return null;
      const { linkingDraft } = get();
      if (!linkingDraft) return null;
      const now = Date.now();
      const link: SpatialLink = {
        id: crypto.randomUUID(), workspaceId: linkingDraft.workspaceId, from: linkingDraft.source, to: target,
        label: label ?? linkingDraft.suggestedLabel, kind: 'link', createdAt: now, updatedAt: now,
      };
      get().addSpatialLink(link);
      set({ linkingDraft: null });
      return link;
    },
    pushNavHistory: (entry) => set(({ navHistory }) => ({ navHistory: [...navHistory, structuredClone(entry)] })),
    popNavHistory: () => {
      const { navHistory } = get();
      if (navHistory.length) set({ navHistory: navHistory.slice(0, -1) });
      return navHistory.at(-1);
    },
    clearNavHistory: () => set({ navHistory: [] }),
    loadWorkspaceToolWheel,
    applyToolSet: (id, options) => {
      const state = get();
      const toolSet = state.toolSets.find((entry) => entry.id === id);
      if (!toolSet) return;
      const previous = buildToolWheelFromStore(state);
      const wheel = applyToolSetToWheel(toolSet, previous);
      const doc = state.documents.find((entry) => entry.id === state.activeTabId);
      const canClip = !doc || resolveStudyWorkspace(doc, state.documents).resources.some(isDocumentResource);
      set({ lastToolWheelBeforePreset: previous });
      loadWorkspaceToolWheel(canClip ? wheel : adaptToolWheelForCanvasOnly(wheel));
      persistToolWheel();
      schedulePersistence();
      if (options?.applySuggestedPaper && toolSet.suggestedPaper) {
        const context = resolveFocusedContext(doc, state.documents);
        if (context?.kind === 'canvas' && context.resource) {
          void updateCanvasSettings(context.workspaceId, context.resource.id, { paperOverride: toolSet.suggestedPaper }).catch(() => undefined);
        } else if (context?.ownerDoc) {
          void updateDocumentPaper(context.ownerDoc.id, 'scratchpad', toolSet.suggestedPaper).catch(() => undefined);
        } else if (!doc) get().setBoardPaper(toolSet.suggestedPaper);
      }
    },
    undoLastToolSet: () => {
      const { lastToolWheelBeforePreset } = get();
      if (!lastToolWheelBeforePreset) return;
      loadWorkspaceToolWheel(lastToolWheelBeforePreset);
      set({ lastToolWheelBeforePreset: null });
      persistToolWheel();
      schedulePersistence();
    },
    saveCurrentAsToolSet: (name) => {
      const trimmed = name.trim();
      if (!trimmed) return undefined;
      const { wheelSlots, brushSlots } = buildToolWheelFromStore(get());
      const now = Date.now();
      const toolSet: ToolSet = { id: crypto.randomUUID(), name: trimmed, icon: 'custom', wheelSlots, brushSlots,
        createdAt: now, updatedAt: now };
      saveToolSet(toolSet);
      return toolSet;
    },
    renameToolSet: (id, name) => {
      const toolSet = get().toolSets.find((entry) => entry.id === id);
      const trimmed = name.trim();
      if (toolSet && !toolSet.builtIn && trimmed && toolSet.name !== trimmed) saveToolSet({ ...toolSet, name: trimmed, updatedAt: Date.now() });
    },
    deleteToolSet: (id) => {
      const state = get();
      const toolSet = state.toolSets.find((entry) => entry.id === id);
      if (!toolSet || toolSet.builtIn) return;
      if (state.activeToolSetId === id) {
        set({ activeToolSetId: undefined });
        persistToolWheel();
      }
      saveToolSet(toolSet, true);
    },
    setTimeMachineOpen: (timeMachineOpen, options) => {
      const clearPreview = !timeMachineOpen && !options?.keepPreview;
      if (clearPreview) previewRequest++;
      set({ timeMachineOpen, ...(clearPreview && { timeMachinePreview: null }) });
      if (timeMachineOpen) scheduleWorkspaceDiskSnapshotSync(get().activeTabId ?? undefined, true);
    },
    enterTimeMachinePreview: async (entry) => {
      const request = ++previewRequest;
      const activeTabId = get().activeTabId;
      const snapshot = await previewWorkspaceSnapshot(entry);
      if (request === previewRequest && activeTabId === get().activeTabId) {
        set({ timeMachinePreview: { workspaceId: snapshot.workspaceId, snapshot, showDiff: false } });
      }
    },
    toggleTimeMachineDiff: () => {
      const preview = get().timeMachinePreview;
      if (preview) set({ timeMachinePreview: { ...preview, showDiff: !preview.showDiff } });
    },
    exitTimeMachinePreview: () => { previewRequest++; set({ timeMachinePreview: null }); },
    refreshWorkspaceSnapshots: async (workspaceId) => {
      const snapshots = await listWorkspaceSnapshots(workspaceId);
      set({ workspaceSnapshots: snapshots });
      return snapshots;
    },
    markLocalNavigation: () => set({ userHasNavigatedLocally: true, localLastInteractionAt: Date.now() }),
    setPendingRemoteHandoff: (pendingRemoteHandoff) => set({ pendingRemoteHandoff }),
    dismissPendingRemoteHandoff: () => set({ pendingRemoteHandoff: null }),
    recordAiBatch: (batch) => {
      if (!batch.batchId.trim() || batch.count <= 0) return;
      const previous = get().recentAiBatch;
      if (previous?.batchId !== batch.batchId) {
        set({ recentAiBatch: batch });
        return;
      }
      set({ recentAiBatch: { ...previous, ...batch, count: previous.count + batch.count,
        timestamp: Math.max(previous.timestamp, batch.timestamp) } });
    },
    dismissAiBatch: () => set({ recentAiBatch: null }),
    undoAiBatch: async () => {
      const { recentAiBatch: batch, workspaceSettings: { serverUrl, authToken } } = get();
      if (!batch || batch.undo?.status === 'pending' || batch.undo?.status === 'success') return;
      const pending = { status: 'pending' } as const;
      set({ recentAiBatch: { ...batch, undo: pending } });
      let undo: AiBatchUndo;
      try {
        if (!serverUrl.trim() || navigator.onLine === false) {
          undo = { status: 'error', message: '无法连接同步服务器，请联网后重试' };
        } else {
          const { reverted, skipped } = await revertBatch(serverUrl, authToken, batch.batchId, true);
          const message = skipped.length
            ? `AI 的 ${reverted.length} 项修改已撤销（${skipped.length} 项因你随后编辑而跳过）`
            : `已撤销 AI 的 ${reverted.length} 项编辑`;
          undo = { status: 'success', message };
        }
      } catch {
        undo = { status: 'error', message: '撤销失败，请稍后重试' };
      }
      // Another batch may have arrived, or the user may have dismissed this one.
      const current = get().recentAiBatch;
      if (current?.undo === pending) set({ recentAiBatch: { ...current, undo } });
    },

    setWorkspaceMode: (workspaceMode) => savePreferences({ workspaceMode }),
    toggleWorkspaceSidebar: () => savePreferences({ workspaceSidebarOpen: !get().workspaceSidebarOpen }),
    setWorkspaceSidebarWidth: (width) => savePreferences({ workspaceSidebarWidth: clampWorkspaceSidebarWidth(width) }),
    setWorkspaceSettings: (patch, options) => {
      const { workspaceSettings: previous, recentAiBatch } = get();
      const workspaceSettings = { ...previous, ...patch };
      const identityChanged = workspaceSettings.serverUrl !== previous.serverUrl ||
        workspaceSettings.authToken !== previous.authToken ||
        workspaceSettings.accountId !== previous.accountId;
      if (inkDb === personalInkDb && !accountCacheBlocked() && previous.authToken &&
          (previous.authToken !== workspaceSettings.authToken || previous.serverUrl !== workspaceSettings.serverUrl)) invalidateAccountWork();
      if (inkDb === personalInkDb && previous.authToken && previous.accountId &&
          (!workspaceSettings.authToken || workspaceSettings.accountId !== previous.accountId)) clearAccountWorkspaceMemory();
      if (identityChanged) {
        delete workspaceSettings.accountProfile;
        if (recentAiBatch) set({ recentAiBatch: null });
      }
      const persistPatch: Partial<WorkspaceSettings> = identityChanged
        ? { ...patch, accountProfile: undefined }
        : { ...patch };
      set({ workspaceSettings });
      if (options?.persist === false) {
        clearPendingWorkspaceTokenWrite();
        const { authToken: _authToken, refreshToken: _refreshToken, ...nonTokenPatch } = persistPatch;
        if (Object.keys(nonTokenPatch).length) queueWorkspaceSettingsPatch(nonTokenPatch, false);
        else if (hasPendingInkWork()) schedulePersistence();
      } else {
        queueWorkspaceSettingsPatch(persistPatch, 'authToken' in patch || 'refreshToken' in patch);
      }
    },
    replaceRefreshedTokens: (tokens) => {
      const { authToken, refreshToken, expectedAuthToken, expectedAccountId, expectedServerUrl, persist = true } = tokens;
      const nextAccess = authToken.trim();
      if (!nextAccess) return false;
      const previous = get().workspaceSettings;
      if (!previous.authToken?.trim()) return false;
      if (expectedAuthToken !== undefined && previous.authToken.trim() !== expectedAuthToken.trim()) return false;
      if (expectedAccountId !== undefined && previous.accountId !== expectedAccountId) return false;
      if (expectedServerUrl !== undefined && previous.serverUrl !== expectedServerUrl) return false;
      const tokenPatch: Partial<WorkspaceSettings> = {
        authToken: nextAccess,
        ...('refreshToken' in tokens ? { refreshToken: refreshToken?.trim() || undefined } : {}),
      };
      const workspaceSettings = { ...previous, ...tokenPatch };
      set({ workspaceSettings });
      if (persist) queueWorkspaceSettingsPatch(tokenPatch, true);
      else clearPendingWorkspaceTokenWrite();
      return true;
    },
    setZenMode: (zenMode) => savePreferences({ zenMode }),
    toggleZenMode: () => savePreferences({ zenMode: !get().zenMode }),
    setActiveTool: (activeTool) => {
      const patch = activeToolPatch(get(), activeTool);
      if (patch) {
        const group = activeTool === 'highlighter' ? 'highlighter' : 'writing';
        const color = patch.activeBrushPreset?.color;
        const index = color ? sanitizeQuickInkSlots(get().quickInkSlots)[group].findIndex((slot) => normalizeRecentHex(slot) === normalizeRecentHex(color)) : -1;
        const activeQuickInkIndices = sanitizeQuickInkIndices(get().activeQuickInkIndices);
        if (index >= 0) activeQuickInkIndices[group] = index;
        savePreferences({ ...patch, activeQuickInkIndices });
      }
    },
    setActiveBrushPreset: (preset) => {
      const wheel = buildToolWheelFromStore(get());
      const selected = typeof preset === 'string' ? wheel.brushSlots.find((slot) => slot.id === preset) : preset;
      const brush = selected && sanitizeBrushPreset(selected);
      if (!brush) return;
      const index = wheel.wheelSlots.findIndex((slot) => slot.kind === 'brush' && slot.brushId === brush.id);
      const slot = wheel.wheelSlots[index];
      if (slot?.kind === 'brush') {
        wheel.wheelSlots[index] = { ...slot, preset: { ...brush } };
        activateWheelSlot(index, wheel);
        return;
      }
      if (brush.kind === 'eraser' && wheel.wheelSlots.some((candidate) => wheelSlotTool(candidate) === 'eraser')) {
        get().setActiveTool('eraser');
      } else savePreferences({ activeBrushPreset: brush, activeTool: brush.kind, activeWheelSlotIndex: -1 });
    },
    setBrushSlots: (brushSlots) => {
      brushSlots = brushSlots.map(sanitizeBrushPreset);
      const { activeBrushPreset, activeTool, wheelSlots } = get();
      const nextSlots = wheelSlots.map((slot) => {
        const updated = slot.kind === 'brush' && brushSlots.find(({ id }) => id === slot.brushId);
        return updated ? { ...slot, preset: { ...updated } } : slot;
      });
      const matching = brushSlots.find((slot) => slot.id === activeBrushPreset.id);
      savePreferences({
        brushSlots, wheelSlots: nextSlots,
        ...(matching && { activeBrushPreset: matching, activeTool: activeTool === activeBrushPreset.kind ? matching.kind : activeTool }),
      });
    },
    updateBrushSlot: (id, patch) => {
      get().setBrushSlots(get().brushSlots.map((slot) => slot.id === id ? { ...slot, ...patch } : slot));
    },
    setActiveColor: (color) => {
      const { activeTool, setShapeConfig, setLaserConfig } = get();
      if (activeTool === 'shape') setShapeConfig({ color });
      else if (activeTool === 'laser') setLaserConfig({ color });
      else {
        const state = get();
        const group = quickInkGroupForBrush(activeTool);
        const quickInkSlots = sanitizeQuickInkSlots(state.quickInkSlots);
        const activeQuickInkIndices = sanitizeQuickInkIndices(state.activeQuickInkIndices);
        const slots = quickInkSlots[group];
        const normalized = normalizeRecentHex(color);
        const matchingIndex = normalized ? slots.findIndex((slot) => normalizeRecentHex(slot) === normalized) : -1;
        const currentColor = normalizeRecentHex(state.activeBrushPreset.color);
        const currentSlotIndex = currentColor ? slots.findIndex((slot) => normalizeRecentHex(slot) === currentColor) : -1;
        const index = matchingIndex >= 0
          ? matchingIndex
          : (currentSlotIndex >= 0 ? currentSlotIndex : activeQuickInkIndices[group]);
        if (matchingIndex < 0 && normalized) {
          quickInkSlots[group] = slots.map((slot, slotIndex) => slotIndex === index ? normalized : slot);
        }
        activeQuickInkIndices[group] = index;
        editActiveBrush({ color: normalized ?? color }, { ...recentColorPatch(color), quickInkSlots, activeQuickInkIndices });
      }
    },
    selectQuickInkSlot: (index) => {
      if (!Number.isInteger(index) || index < 0 || index > 2) return;
      const state = get();
      const group = quickInkGroupForBrush(state.activeTool);
      const quickInkSlots = sanitizeQuickInkSlots(state.quickInkSlots);
      const activeQuickInkIndices = sanitizeQuickInkIndices(state.activeQuickInkIndices);
      const color = quickInkSlots[group][index];
      activeQuickInkIndices[group] = index;
      if (state.activeTool === 'shape') state.setShapeConfig({ color });
      else if (state.activeTool === 'laser') state.setLaserConfig({ color });
      else editActiveBrush({ color }, { ...recentColorPatch(color), quickInkSlots, activeQuickInkIndices });
    },
    setActiveSize: (size) => {
      if (!Number.isFinite(size) || size <= 0) return;
      const { activeTool, wheelSlots, activeWheelSlotIndex, setShapeConfig, setLaserConfig } = get();
      const slot = wheelSlots[activeWheelSlotIndex];
      if (activeTool === 'shape') setShapeConfig({ strokeWidth: size });
      else if (activeTool === 'laser') setLaserConfig({ size });
      else if (slot?.kind === 'tool' && slot.tool === 'eraser') replaceActiveSlot({ ...slot, eraserSize: size });
      else editActiveBrush({ size });
    },
    setActiveOpacity: (opacity) => {
      if (!Number.isFinite(opacity)) return;
      const value = Math.max(0, Math.min(1, opacity));
      if (get().activeTool === 'shape') get().setShapeConfig({ opacity: value });
      else editActiveBrush({ opacity: value });
    },
    setEngineeringSubMode: (engineeringSubMode) => editActiveBrush({ engineeringSubMode }),
    setEraserMode: (eraserMode) => {
      const { activeTool, wheelSlots, activeWheelSlotIndex } = get();
      const slot = wheelSlots[activeWheelSlotIndex];
      if (slot?.kind === 'tool' && slot.tool === 'eraser') replaceActiveSlot({ ...slot, eraserMode });
      else if (activeTool === 'eraser') editActiveBrush({ eraserMode });
    },
    setBoardPaper: (patch) => {
      const boardPaper = { ...get().boardPaper, ...patch };
      savePreferences({ boardPaper, scratchpadPaper: boardPaper });
    },
    setScratchpadPaper: (patch) => get().setBoardPaper(patch),
    setSyncScratchpadPaper: (syncScratchpadPaper) => savePreferences({ syncScratchpadPaper }),
    setActivePdf: (activePdfName, activePdfDocId, pageCount = 0) => set({
      activePdfName,
      activePdfDocId,
      scratchpadPinnedPageId: activePdfDocId === get().activePdfDocId ? get().scratchpadPinnedPageId : null,
      pdfPageCount: normalizePageCount(pageCount),
      pdfCurrentPage: 1,
      pdfJumpRequest: get().pdfJumpRequest?.docId === activePdfDocId ? get().pdfJumpRequest : null,
    }),
    updatePdfPages: (docId, next) => {
      if (!canEditWorkspaceContent()) return false;
      const doc = get().documents.find(({ id }) => id === docId);
      if (doc?.kind !== 'pdf') return false;
      const before = pdfPagesSnapshot(doc.pageCount, doc);
      const after = pdfPagesSnapshot(doc.pageCount, {
        virtualPages: next.virtualPages ?? before.virtualPages,
        hiddenPages: next.hiddenPages ?? before.hiddenPages,
      });
      if (sameValue(before, after) || (doc.pageCount > 0 && !listPdfPages(doc.pageCount, after.virtualPages, after.hiddenPages).length)) return false;
      commitWorkspace(doc.parentWorkspaceId ?? doc.id, [{ collection: 'pdfPages', docId, before, after }]);
      return true;
    },
    setPdfPageCount: (pageCount) => {
      const pdfPageCount = normalizePageCount(pageCount);
      const { activePdfDocId, pdfCurrentPage, pdfJumpRequest } = get();
      const foreign = pdfJumpRequest?.docId && pdfJumpRequest.docId !== activePdfDocId;
      set({
        pdfPageCount,
        pdfCurrentPage: normalizePage(pdfCurrentPage, pdfPageCount),
        pdfJumpRequest: foreign ? pdfJumpRequest : pdfJumpRequest && {
          ...pdfJumpRequest,
          page: normalizePage(pdfJumpRequest.page, pdfPageCount),
        },
      });
    },
    setPdfCurrentPage: (page) => set({ pdfCurrentPage: normalizePage(page, get().pdfPageCount) }),
    setPdfMarginPx: (margin) => {
      if (Number.isFinite(margin)) savePreferences({ pdfMarginPx: clampMarginPx(margin) });
    },
    requestPdfJump: (page, bbox, docId, paneId) => {
      // A jump into another pane's PDF cannot be clamped against the active PDF's page count.
      const foreign = docId !== undefined && docId !== get().activePdfDocId;
      const target = foreign ? Math.max(1, Math.round(Number.isFinite(page) ? page : 1)) : normalizePage(page, get().pdfPageCount);
      set({ pdfJumpRequest: { page: target, nonce: ++pdfJumpNonce, bbox, ...(docId !== undefined && { docId }), ...(paneId && { paneId }) } });
    },
    clearPdfJumpRequest: (nonce) => {
      if (nonce === undefined || nonce === get().pdfJumpRequest?.nonce) set({ pdfJumpRequest: null });
    },
    setClipMode: (clipMode) => {
      const { activeTool, activeBrushPreset, setActiveTool, setActiveBrushPreset, wheelSlots } = get();
      if (clipMode) setActiveTool('clip');
      else if (activeTool === 'clip') {
        const previous = toolBeforeClip;
        const index = wheelSlots.findIndex(({ slotId }) => slotId === previous?.slotId);
        const slot = wheelSlots[index];
        if (slot && wheelSlotTool(slot) === previous?.activeTool) activateWheelSlot(index);
        else if (previous) {
          savePreferences({ activeTool: previous.activeTool, activeBrushPreset: previous.activeBrushPreset, activeWheelSlotIndex: -1 });
        } else setActiveBrushPreset(activeBrushPreset);
      }
    },
    setScratchpadOpen: (scratchpadOpen) => savePreferences({ scratchpadOpen }),
    setScratchpadScope: () => savePreferences({ scratchpadScope: 'page' }),
    setScratchpadPinnedPageId: (scratchpadPinnedPageId) => set({ scratchpadPinnedPageId }),
    setSelectionLockStrokeWidth: (selectionLockStrokeWidth) => savePreferences({ selectionLockStrokeWidth }),
    setSelectionColors: (colors) => {
      const selectionColors = parseSelectionColors(colors);
      if (!selectionColors) return;
      const id = 'selectionColors';
      pendingOps.set(`preferences:${id}`, createSyncOperation('preferences', id, id, { id, selectionColors }));
      savePreferences({ selectionColors });
    },
    toggleAuthorVisibility: (authorKey) => set((state) => {
      if (state.hiddenAuthorIds.includes(authorKey)) {
        return { hiddenAuthorIds: state.hiddenAuthorIds.filter((key) => key !== authorKey) };
      }
      const hiddenAuthorIds = [...state.hiddenAuthorIds, authorKey];
      const next = { ...state, hiddenAuthorIds };
      // Drop hidden strokes from existing selections before keyboard edits can act on them.
      const selectionByTarget: InkStore['selectionByTarget'] = {};
      for (const target of Object.keys(state.selectionByTarget) as CanvasTargetId[]) {
        const ids = editableSelectionIds(next, target, state.selectionByTarget[target] ?? []);
        if (ids.length) selectionByTarget[target] = ids;
      }
      return { hiddenAuthorIds, selectionByTarget };
    }),
    resetAuthorFilter: () => set({ hiddenAuthorIds: [] }),
    setHighlightedAuthorId: (highlightedAuthorId) => set((state) => ({
      highlightedAuthorId,
      ...(highlightedAuthorId && state.hiddenAuthorIds.includes(highlightedAuthorId)
        ? { hiddenAuthorIds: state.hiddenAuthorIds.filter((id) => id !== highlightedAuthorId) } : {}),
    })),
    setCollaborationPolicy: (policy) => set(policy),
    toggleLayerVisibility: (id, explicitDocId) => {
      const docId = layerOwner(explicitDocId);
      const state = get();
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const layer = selectDocumentLayers(state, docId).find((item) => item.id === id);
      if (layer) patchLayer(id, { visible: !layer.visible }, docId);
    },
    setLayerVisibility: (id, visible, explicitDocId) => patchLayer(id, { visible }, layerOwner(explicitDocId)),
    setLayerLocked: (id, locked, explicitDocId) => patchLayer(id, { locked }, layerOwner(explicitDocId)),
    restoreLayerWritable: (id, explicitDocId) => {
      const docId = explicitDocId === undefined ? layerOwner() : explicitDocId;
      const state = get();
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return false;
      const layer = selectDocumentLayers(state, docId).find((item) => item.id === id);
      if (!layer || layer.system || layer.id === 'base') return false;
      patchLayer(id, { visible: true, locked: false }, docId);
      return true;
    },
    setLayerOpacity: (id, opacity, explicitDocId) => patchLayer(id, { opacity: normalizeLayerOpacity(opacity) }, layerOwner(explicitDocId), id),
    setLayerMode: (layerMode, explicitDocId) => {
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !get().documents.some((doc) => doc.id === docId)) return;
      commitLayers(docId, { layerMode });
    },
    selectLayer: (id, explicitDocId) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      if (selectDocumentLayers(state, docId).some((layer) => layer.id === id)) {
        saveLayers(docId, { layerMode: 'manual', activeLayerId: id });
      }
    },
    createLayer: (explicitDocId) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return '';
      const layers = selectDocumentLayers(state, docId);
      const id = `custom:${crypto.randomUUID()}`;
      let index = 1;
      while (layers.some(({ name }) => name === `图层 ${index}`)) index++;
      const layer: LayerMeta = { id, name: `图层 ${index}`, visible: true, locked: false, opacity: 1,
        ...(state.isSharedWorkspace ? { visibility: 'shared' as const, ownerUserId: state.workspaceSettings.accountId } : {}) };
      commitLayers(docId, { layers: [...layers, layer], layerMode: 'manual', activeLayerId: id });
      return id;
    },
    createPrivateDraftLayer: (explicitDocId) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return '';
      const currentUserId = state.workspaceSettings.accountId || (!state.isSharedWorkspace ? 'local' : '');
      if (!currentUserId) {
        set({ layerNotice: { targetId: docId ? `board:${docId}` : 'board:local', text: '请先登录后创建私有草稿层' } });
        return '';
      }
      const layers = selectDocumentLayers(state, docId);
      const existingNames = new Set(layers.map(({ name }) => name));
      let name = '私有草稿';
      let index = 2;
      while (existingNames.has(name)) name = `私有草稿 ${index++}`;
      const id = `private:${crypto.randomUUID()}`;
      const layer: LayerMeta = { id, name, visible: true, locked: false, opacity: 1,
        visibility: 'private', ownerUserId: currentUserId };
      commitLayers(docId, { layers: [...layers, layer], layerMode: 'manual', activeLayerId: id });
      return id;
    },
    renameLayer: (id, name, explicitDocId) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const layers = selectDocumentLayers(state, docId);
      const layer = layers.find((item) => item.id === id);
      const trimmed = name.trim();
      if (!layer || !trimmed || trimmed === layer.name) return;
      commitLayers(docId, {
        layers: layers.map((item) => item === layer ? { ...layer, name: trimmed } : item),
        layerMode: 'manual', ...(isWritableLayer(layer) ? { activeLayerId: id } : {}),
      });
    },
    reorderLayer: (id, destination, explicitDocId) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const layers = [...selectDocumentLayers(state, docId)];
      const from = layers.findIndex((item) => item.id === id);
      const to = layers.findIndex((item) => item.id === destination);
      if (from < 0 || to < 0 || from === to) return;
      const [layer] = layers.splice(from, 1);
      layers.splice(to, 0, layer);
      commitLayers(docId, { layers, layerMode: 'manual' });
    },
    deleteLayer: (id, explicitDocId) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const doc = state.documents.find((item) => item.id === docId);
      const layers = selectDocumentLayers(state, docId);
      const layer = layers.find((item) => item.id === id);
      if (!layer || layer.system || layer.locked || !layers.some((item) => item.id !== id && isWritableLayer(item))) return;
      const edits: TargetBatchEdit[] = [];
      for (const collection of inkCollections) {
        for (const key of Object.keys(state[collection])) {
          const targetId = key as CanvasTargetId;
          if (documentIdForTarget(targetId) !== docId) continue;
          const removed = state[collection][targetId].flatMap((entity, index) =>
            entityLayerId(entity, layers) === id ? [{ entity, index }] : []);
          if (removed.length) edits.push({ collection, targetId, removed, inserted: [] } as TargetEdit);
        }
      }
      const next = layers.filter((item) => item.id !== id);
      edits.push(layerEdit(docId, { layers: next,
        ...((doc ? doc.activeLayerId : state.activeLayerId) === id ? { activeLayerId: resolveManualLayer(next)?.id } : {}) }));
      commitWorkspace(docId ? workspaceIdForDocument(state.documents, docId) : historyWorkspaceId(state), edits);
    },
    getCreationLayer: creationLayer,
    setStylusSettings: (patch) => savePreferences({ stylusSettings: { ...get().stylusSettings, ...patch } }),
    setMagneticSnapEnabled: (magneticSnapEnabled) => savePreferences({ magneticSnapEnabled }),
    setThemeSettings: (patch) => savePreferences({ themeSettings: { ...get().themeSettings, ...patch } }),
    setPenBoxDock: (penBoxDock) => savePreferences({ penBoxDock }),
    setPenBoxStyle: (penBoxStyle) => {
      if (penBoxStyle === 'wheel' || penBoxStyle === 'capsule') savePreferences({ penBoxStyle });
    },
    dismissWheelGuide: () => savePreferences({ wheelGuideDismissed: true }),
    setWheelPosition: (position) => savePreferences({ wheelPosition: sanitizeWheelPosition(position) }),
    activateWheelSlot,
    setWheelSlot: (index, slot) => {
      if (!Number.isInteger(index) || index < 0 || index >= DEFAULT_WHEEL_SLOTS.length) return;
      const wheel = buildToolWheelFromStore(get());
      const previous = wheel.wheelSlots[index];
      const { slotId } = previous;
      if (slot.kind === 'brush') {
        const source = slot.preset ?? wheel.brushSlots.find(({ id }) => id === slot.brushId)
          ?? defaultBrushes.find(({ id }) => id === slot.brushId);
        if (!source) return;
        const brushId = `slot-${index}-${source.kind}-${crypto.randomUUID()}`;
        const preset = { ...source, pressureGamma: source.pressureGamma ?? get().stylusSettings.pressureGamma, id: brushId };
        wheel.wheelSlots[index] = { slotId, kind: 'brush', brushId, preset };
      } else if (slot.kind === 'shape') wheel.wheelSlots[index] = { slotId, kind: 'shape', shapeConfig: { ...slot.shapeConfig } };
      else wheel.wheelSlots[index] = { ...slot, slotId };
      if (previous.kind === 'brush') wheel.brushSlots = wheel.brushSlots.filter(({ id }) => id !== previous.brushId);
      if (index === wheel.activeWheelSlotIndex && slot.kind === 'tool' && slot.tool === 'clip') {
        const state = get();
        const doc = state.documents.find(({ id }) => id === state.activeTabId);
        const clipAvailable = doc ? resolveStudyWorkspace(doc, state.documents).resources.some(isDocumentResource)
          : Boolean(state.activePdfDocId);
        if (clipAvailable) activateWheelSlot(index, wheel);
        else savePreferences({ wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots, activeWheelSlotIndex: undefined });
      } else if (index === wheel.activeWheelSlotIndex) activateWheelSlot(index, wheel);
      else savePreferences({ wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots });
    },
    moveWheelSlot: (fromIndex, toIndex) => {
      const { wheelSlots, activeWheelSlotIndex } = get();
      if (fromIndex === toIndex || !wheelSlots[fromIndex] || !wheelSlots[toIndex]) return;
      const active = wheelSlots[activeWheelSlotIndex];
      const next = [...wheelSlots];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      savePreferences({ wheelSlots: next, activeWheelSlotIndex: next.indexOf(active) });
    },
    resetWheelSlots: () => savePreferences({ wheelSlots: undefined, activeWheelSlotIndex: undefined }),
    addRecentColor: (color) => {
      const patch = recentColorPatch(color);
      if (patch.recentColors) savePreferences(patch);
    },
    setActiveSmoothing: (smoothing) => {
      if (Number.isFinite(smoothing)) editActiveBrush({ smoothing: Math.max(0, Math.min(1, smoothing)) });
    },
    setActivePressureGamma: (pressureGamma) => {
      if (Number.isFinite(pressureGamma) && pressureGamma > 0) editActiveBrush({ pressureGamma });
    },
    setShapeConfig: (patch) => {
      const { activeTool, shapeConfig, wheelSlots, activeWheelSlotIndex } = get();
      if (activeTool !== 'shape') return;
      const slot = wheelSlots[activeWheelSlotIndex];
      const next = { ...shapeConfig, ...patch };
      if (patch.maskReveal && next.fillMode === 'stroke') next.fillMode = 'fill';
      if (slot?.kind === 'shape') replaceActiveSlot({ ...slot, shapeConfig: next }, recentColorPatch(patch.color ?? patch.fillColor));
      else set({ shapeConfig: next });
    },
    setLaserConfig: (patch) => {
      const { activeTool, laserConfig, wheelSlots, activeWheelSlotIndex } = get();
      if (activeTool !== 'laser') return;
      const slot = wheelSlots[activeWheelSlotIndex];
      const next = { ...laserConfig, ...patch };
      if (slot?.kind === 'tool' && slot.tool === 'laser') replaceActiveSlot({ ...slot, laserConfig: next }, recentColorPatch(patch.color));
      else set({ laserConfig: next });
    },

    addStroke: (stroke, explicitId, onChunkCommit) => {
      if (!getChunkStoreEngineForTarget(stroke.targetId)) {
        return insertEntity('strokesByTarget', stroke, autoLayerIdForStroke(stroke), explicitId);
      }
      if (!canEditWorkspaceContent()) return false;
      const routed = routeEntityInsertion(stroke, autoLayerIdForStroke(stroke), explicitId);
      if (!routed) return false;
      runChunkOperation(stroke.targetId, async (engine) => {
        const previous = await engine.getStroke(routed.id);
        if (previous && !layerWritable(stroke.targetId, previous)) return;
        await engine.editStrokes([], [toPlainStroke(stripLegacyTranscriptionStrokeIds(routed))]);
      }, true, onChunkCommit);
      return true;
    },
    toggleShapeMaskReveal: (targetId, strokeId) => {
      if (getChunkStoreEngineForTarget(targetId)) {
        runChunkOperation(targetId, async (engine) => {
          const [stroke] = await editableChunkStrokes(engine, [strokeId]);
          if (stroke?.shape?.maskReveal) await engine.mutateStroke(strokeId, { shape: { ...stroke.shape, revealed: !stroke.shape.revealed } });
        });
        return;
      }
      const strokes = get().strokesByTarget[targetId] ?? [];
      const index = strokes.findIndex(({ id }) => id === strokeId);
      const stroke = strokes[index];
      if (!stroke?.shape?.maskReveal) return;
      const entity = { ...stroke, shape: { ...stroke.shape, revealed: !stroke.shape.revealed } };
      commit(targetId, { collection: 'strokesByTarget', removed: [{ entity: stroke, index }], inserted: [{ entity, index }] });
    },
    saveLocalTranscription: (strokes, transcription) => {
      const targetId = strokes[0]?.targetId;
      return targetId ? get().saveLocalTranscriptionsBatch(targetId, [{ strokes, transcription }]) : false;
    },
    saveLocalTranscriptionsBatch: (targetId, updates) => {
      if (!canEditWorkspaceContent()) return false;
      const chunkEngine = getChunkStoreEngineForTarget(targetId);
      if (chunkEngine) {
        const candidates = updates.filter(({ strokes }) => strokes.length &&
          strokes.every(({ id, targetId: target }) => target === targetId && chunkEngine.hasStroke(id)));
        if (!candidates.length) return false;
        runChunkOperation(targetId, async (engine) => {
          const accepted = new Map<string, Partial<Stroke>>();
          const now = Date.now();
          for (const { strokes, transcription } of candidates) {
            const current: Stroke[] = [];
            for (const input of strokes) {
              if (accepted.has(input.id)) break;
              const stroke = await engine.getStroke(input.id);
              if (!stroke || stroke.updatedAt !== input.updatedAt || stroke.layerId !== input.layerId ||
                !compactPointArraysEqual(stroke.points, input.points)) break;
              current.push(stroke);
            }
            if (current.length !== strokes.length) continue;
            const sanitized = sanitizeInkTranscription(transcription);
            if (current.every(({ dirty, cluster_id, transcription: saved }) => !dirty && cluster_id === sanitized.clusterId &&
              saved && sameValue({ ...saved, updatedAt: sanitized.updatedAt }, sanitized))) continue;
            const updatedAt = current.reduce((stamp, stroke) => timestampAfter(stroke, `strokes:${stroke.id}`, stamp),
              Math.max(now, sanitized.updatedAt));
            const next = { ...sanitized, updatedAt };
            for (const { id } of current) accepted.set(id, { transcription: next, cluster_id: next.clusterId, dirty: false, updatedAt });
          }
          if (accepted.size) await engine.mutateStrokes([...accepted].map(([id, patch]) => ({ id, patch })), { recordHistory: false });
        }, false);
        return true;
      }
      const source = get().strokesByTarget[targetId];
      if (!source?.length || !updates.length) return false;
      const requested = new Set(updates.flatMap(({ strokes }) => [...strokes]));
      const positions = new Map<Stroke, number>();
      source.forEach((stroke, index) => {
        if (requested.has(stroke)) positions.set(stroke, index);
      });
      const now = Date.now();
      const accepted = new Map<number, InkTranscription>();
      for (const { strokes, transcription } of updates) {
        const indexes: number[] = [];
        for (const stroke of strokes) {
          const index = positions.get(stroke);
          if (index === undefined || accepted.has(index)) break;
          indexes.push(index);
        }
        // Reject a stale cluster as a unit while allowing unrelated clusters to be saved.
        if (indexes.length !== strokes.length) continue;
        const sanitized = sanitizeInkTranscription(transcription);
        if (strokes.every(({ dirty, cluster_id, transcription: saved }) => dirty === false &&
          cluster_id === sanitized.clusterId && saved?.clusterId === sanitized.clusterId &&
          saved.text === sanitized.text && saved.latex === sanitized.latex && saved.source === sanitized.source &&
          saved.strokeCount === sanitized.strokeCount && saved.strokeHash === sanitized.strokeHash &&
          saved.geometryHash === sanitized.geometryHash && saved.bbox.minX === sanitized.bbox.minX &&
          saved.bbox.minY === sanitized.bbox.minY && saved.bbox.maxX === sanitized.bbox.maxX &&
          saved.bbox.maxY === sanitized.bbox.maxY)) continue;
        let updatedAt = Math.max(now, sanitized.updatedAt);
        for (const index of indexes) {
          const stroke = source[index];
          updatedAt = timestampAfter(stroke, `strokes:${stroke.id}`, updatedAt);
        }
        const next = updatedAt === sanitized.updatedAt ? sanitized : { ...sanitized, updatedAt };
        for (const index of indexes) accepted.set(index, next);
      }
      if (!accepted.size) return false;
      const removed: Positioned<Stroke>[] = [];
      const inserted: Positioned<Stroke>[] = [];
      for (const [index, transcription] of accepted) {
        const entity = source[index];
        removed.push({ entity, index });
        inserted.push({ entity: { ...entity, transcription, cluster_id: transcription.clusterId, dirty: false,
          updatedAt: transcription.updatedAt }, index });
      }
      set(applyBatch(targetId, [{ collection: 'strokesByTarget', removed, inserted }], false, now));
      schedulePersistence();
      return true;
    },
    eraseStrokeIds: (targetId, ids) => {
      const idSet = new Set(ids);
      if (getChunkStoreEngineForTarget(targetId)) {
        runChunkOperation(targetId, async (engine) => {
          const rows = await editableChunkStrokes(engine, idSet);
          await engine.deleteStrokes(rows.map(({ id }) => id));
        });
        return;
      }
      const entries = get().strokesByTarget[targetId] ?? [];
      const editable = editableStrokeLayers(get(), targetId);
      const removed = entries.flatMap((entity, index) => idSet.has(entity.id) && editable(entity) ? [{ entity, index }] : []);
      commit(targetId, { collection: 'strokesByTarget', removed, inserted: [] });
    },
    replaceStrokeWithSlices: (targetId, strokeId, slices) => {
      if (getChunkStoreEngineForTarget(targetId)) {
        runChunkOperation(targetId, async (engine) => {
          const [original] = await editableChunkStrokes(engine, [strokeId]);
          if (!original || (slices.length === 1 && sameValue(slices[0], original))) return;
          const ids = new Set<string>();
          for (const { id, targetId: target } of slices) {
            if (target !== targetId || ids.has(id) || (id !== strokeId && await engine.getStroke(id))) return;
            ids.add(id);
          }
          await engine.editStrokes([strokeId], slices.map((slice) => toPlainStroke({ ...slice, layerId: original.layerId })));
        });
        return;
      }
      const entries = get().strokesByTarget[targetId] ?? [];
      const index = entries.findIndex((stroke) => stroke.id === strokeId);
      const original = entries[index];
      if (!original || !editableStrokeLayers(get(), targetId)(original) || (slices.length === 1 && slices[0] === original)) return;
      const ids = new Set(entries.filter((stroke) => stroke.id !== strokeId).map((stroke) => stroke.id));
      for (const slice of slices) {
        if (slice.targetId !== targetId || ids.has(slice.id)) return;
        ids.add(slice.id);
      }
      commit(targetId, {
        collection: 'strokesByTarget',
        removed: [{ entity: original, index }],
        inserted: slices.map((entity, offset) => ({ entity: entity.layerId === original.layerId ? entity : { ...entity, layerId: original.layerId }, index: index + offset })),
      });
    },
    addNote: (note, explicitId) => insertEntity('notesByTarget', note, note.layerId === 'ai-notes' ? 'ai-notes' : 'tool:text', explicitId),
    updateNote: (targetId, noteId, patch) => changeSingle(
      'notesByTarget', targetId, noteId,
      (note) => note && { ...note, ...patch },
    ),
    deleteNote: (targetId, noteId) => changeSingle('notesByTarget', targetId, noteId, () => undefined),
    addClipCard: (clip) => insertEntity('clipsByTarget', clip, 'tool:images'),
    updateClipCard: (targetId, clipId, patch, options) => {
      if (!canEditWorkspaceContent()) return;
      if (!options?.silentImageUpgrade) {
        changeSingle('clipsByTarget', targetId, clipId, (clip) => clip && { ...clip, ...patch });
        return;
      }
      const state = get();
      const entries = state.clipsByTarget[targetId] ?? [];
      const index = entries.findIndex(({ id }) => id === clipId);
      const previous = entries[index];
      const imageDataUrl = patch.imageDataUrl;
      if (!previous || !imageDataUrl || previous.imageDataUrl === imageDataUrl) return;
      const next = { ...previous, imageDataUrl };
      const updateHistoryImages = (history: Record<string, TargetBatchEdit[][]>) => {
        const upgradeEntries = (items: TargetEdit<'clipsByTarget'>['inserted']) => items.map((entry) =>
          entry.entity.id === clipId && entry.entity.imageDataUrl === previous.imageDataUrl
            ? { ...entry, entity: { ...entry.entity, imageDataUrl } } : entry);
        return mapHistoryBatches(history, (edit) => edit.collection === 'clipsByTarget'
          ? { ...edit, inserted: upgradeEntries(edit.inserted), removed: upgradeEntries(edit.removed) } : edit);
      };
      set({
        ...applyEdit(state, targetId, { collection: 'clipsByTarget',
          removed: [{ entity: previous, index }], inserted: [{ entity: next, index }] }, false),
        undoByTarget: updateHistoryImages(state.undoByTarget), redoByTarget: updateHistoryImages(state.redoByTarget),
        workspaceUndoById: updateHistoryImages(state.workspaceUndoById), workspaceRedoById: updateHistoryImages(state.workspaceRedoById),
      });
      invalidateAnchorPreviewCache(targetId);
      schedulePersistence();
    },
    deleteClipCard: (targetId, clipId) => changeSingle('clipsByTarget', targetId, clipId, () => undefined),
    addDocRefCard: (card) => insertEntity('docRefsByTarget', normalizeDocRefCard(card), 'tool:images', card.layerId),
    createDocRefCard: (targetId, docId, position) => {
      const { documents, docRefsByTarget, addDocRefCard } = get();
      const document = documents.find((doc) => doc.id === docId && doc.trashedAt === null);
      if (!document || targetId.startsWith('doc:')) return false;
      const offset = (docRefsByTarget[targetId]?.length ?? 0) * 24;
      const now = Date.now();
      return addDocRefCard({
        id: crypto.randomUUID(), targetId, docId, titleSnapshot: document.title,
        ...(position ?? { x: 36 + offset, y: 36 + offset }), ...DOC_REF_SIZES.M,
        preset: 'M', createdAt: now, updatedAt: now,
      });
    },
    updateDocRefCard: (targetId, id, patch) => changeSingle('docRefsByTarget', targetId, id, (card) => {
      if (!card) return undefined;
      const next = normalizeDocRefCard({ ...card, ...(patch.preset && DOC_REF_SIZES[patch.preset]), ...patch });
      return sameValue(card, next) ? card : next;
    }),
    deleteDocRefCard: (targetId, id) => changeSingle('docRefsByTarget', targetId, id, () => undefined),
    addPageFrame: (frame) => insertEntity('pageFramesByTarget', normalizePageFrame(frame), 'tool:images', frame.layerId),
    addPageFramesBatch: (targetId, frames) => {
      if (!frames.length || !canEditWorkspaceContent()) return false;
      const entries = get().pageFramesByTarget[targetId] ?? [];
      const ids = new Set(frames.map(({ id }) => id));
      if (ids.size !== frames.length || entries.some(({ id }) => ids.has(id)) || frames.some((frame) => frame.targetId !== targetId)) return false;

      const inserted: Positioned<CanvasPageFrame>[] = [];
      for (const frame of frames) {
        const entity = routeEntityInsertion(normalizePageFrame(frame), 'tool:images', frame.layerId);
        if (!entity || !layerWritable(targetId, entity)) return false;
        inserted.push({ entity, index: entries.length + inserted.length });
      }
      commit(targetId, { collection: 'pageFramesByTarget', removed: [], inserted });
      return true;
    },
    importPageFramesToCanvas: (targetId, docId, frames) => {
      if (!frames.length || !canEditWorkspaceContent()) return false;
      const state = get();
      const source = state.documents.find((doc) => doc.id === docId && doc.kind === 'pdf' && doc.trashedAt === null);
      const entries = state.pageFramesByTarget[targetId] ?? [];
      const ids = new Set(frames.map(({ id }) => id));
      if (!source || ids.size !== frames.length || entries.some(({ id }) => ids.has(id)) || frames.some((frame) => frame.targetId !== targetId)) return false;

      const ownerDocId = documentIdForTarget(targetId);
      const prevLayers = selectDocumentLayers(state, ownerDocId);
      const { layerMode, activeLayerId } = layerSnapshot(state, ownerDocId);
      const base = source.title.replace(/\.pdf$/i, '').trim() || 'PDF 图层';
      const names = new Set(prevLayers.map(({ name }) => name));
      let name = base;
      for (let suffix = 2; names.has(name); suffix++) name = `${base} (${suffix})`;

      const activeLayer = (layerMode ?? 'auto') === 'manual' ? resolveManualLayer(prevLayers, activeLayerId)
        : prevLayers.find(({ id }) => id === autoLayerIdForBrush(state.activeBrushPreset.kind)) ?? prevLayers.find(({ id }) => id === 'tool:gel');
      const strokeLayers = new Set(state.strokesByTarget[targetId]?.map((stroke) => resolveStrokeLayerId(stroke, prevLayers)));
      const firstInkLayer = prevLayers.findIndex((layer) => layer === activeLayer || brushLayerKeys.has(layer.autoKey) || strokeLayers.has(layer.id));
      const insertIndex = firstInkLayer >= 0 ? firstInkLayer : prevLayers.some(({ id }) => id === 'base') ? 1 : 0;
      const newLayer: LayerMeta = { id: `pdf:${crypto.randomUUID()}`, name, visible: true, locked: false, opacity: 1, isPdfImportLayer: true };
      const layers = [...prevLayers];
      layers.splice(insertIndex, 0, newLayer);
      const inserted = frames.map((frame, index) => ({ entity: normalizePageFrame({ ...frame, layerId: newLayer.id }), index: entries.length + index }));
      const beforeTool = toolSnapshot(state);
      const tool = isSelectionTool(state.activeTool) ? undefined : activeToolPatch(state, 'select-lasso');
      const afterTool = tool ? toolSnapshot({ ...state, ...wheelStateFields(buildToolWheelFromStore({ ...state, ...tool })) }) : beforeTool;
      commit(targetId,
        layerEdit(ownerDocId, { layers }),
        { collection: 'pageFramesByTarget', removed: [], inserted },
        { collection: 'selection', targetId, beforeIds: state.selectionByTarget[targetId] ?? [], afterIds: [...ids], beforeTool, afterTool },
      );
      return true;
    },
    updatePageFrame: (targetId, id, patch) => changeSingle('pageFramesByTarget', targetId, id, (frame) => {
      if (!frame) return undefined;
      const next = normalizePageFrame({ ...frame, ...patch });
      return sameValue(frame, next) ? frame : next;
    }),
    deletePageFrame: (targetId, id) => changeSingle('pageFramesByTarget', targetId, id, () => undefined),
    addImage: (image) => insertEntity('imagesByTarget', image, 'tool:images'),
    addImagesBatch: (targetId, images) => {
      if (!images.length || !canEditWorkspaceContent()) return false;
      const entries = get().imagesByTarget[targetId] ?? [];
      const ids = new Set(images.map(({ id }) => id));
      if (ids.size !== images.length || entries.some(({ id }) => ids.has(id)) || images.some((image) => image.targetId !== targetId)) return false;
      const layerId = creationLayer(targetId, 'tool:images');
      if (!layerId) return false;
      commit(targetId, { collection: 'imagesByTarget', removed: [], inserted: images.map((image, index) => ({
        entity: image.layerId === layerId ? image : { ...image, layerId }, index: entries.length + index,
      })) });
      return true;
    },
    updateImage: (targetId, id, patch) => changeSingle(
      'imagesByTarget', targetId, id, (image) => image && { ...image, ...patch },
    ),
    transformSelection: (targetId, selection, linkTransforms = [], chunkTransform) => {
      const pageFrames = selection.pageFrames;
      const zById = pageFrames.length ? new Map(get().pageFramesByTarget[targetId]?.map(({ id, z }) => [id, z])) : undefined;
      const transformed = zById ? { ...selection, pageFrames: pageFrames.map((frame) => ({ ...frame, z: zById.get(frame.id) ?? frame.z })) } : selection;
      if (getChunkStoreEngineForTarget(targetId)) {
        const ids = chunkTransform?.ids ?? transformed.strokes.map(({ id }) => id);
        if (ids.length) runChunkOperation(targetId, async (engine) => {
          const rows = await editableChunkStrokes(engine, ids);
          const editable = new Set(rows.map(({ id }) => id));
          if (chunkTransform) {
            const { matrix, scaleStrokeWidth } = chunkTransform;
            await engine.chunkTransform([...editable], { matrix, scaleStrokeWidth });
          } else {
            await engine.editStrokes([], transformed.strokes.filter((stroke) => editable.has(stroke.id) && layerWritable(targetId, stroke)).map(toPlainStroke));
          }
        }, true, chunkTransform?.onCommit);
        commit(targetId, ...selectionBatch(targetId, { ...transformed, strokes: [] }, false), anchorEdits(targetId, linkTransforms));
        return;
      }
      commit(targetId, ...selectionBatch(targetId, transformed, false), anchorEdits(targetId, linkTransforms));
    },
    updateSelectedStrokesBrush: (targetId, strokeIds, patch) => {
      const selected = new Set(strokeIds);
      const properties = Object.keys(patch) as (keyof BrushPreset)[];
      if (!selected.size || !properties.length) return;
      if (properties.length === 1 && 'kind' in patch && (!patch.kind || patch.kind === 'eraser')) return;

      const { color, size, opacity } = patch;
      const shapePatch = { color, size, opacity };
      if (getChunkStoreEngineForTarget(targetId)) {
        runChunkOperation(targetId, async (engine) => {
          const rows = await editableChunkStrokes(engine, selected);
          const next = rows.flatMap((stroke) => {
            const patched = applyStrokeBrushPatch(stroke, stroke.shape ? shapePatch : patch, get().magneticSnapEnabled);
            return patched === stroke || properties.every((key) => Object.is(stroke.brush[key], patched.brush[key])) ? [] : [{ ...patched, dirty: true }];
          });
          await engine.editStrokes([], next);
        });
        if (typeof patch.color === 'string') get().addRecentColor(patch.color);
        return;
      }
      const removed: Positioned<Stroke>[] = [];
      const inserted: Positioned<Stroke>[] = [];
      const state = get();
      const editable = editableStrokeLayers(state, targetId);
      (state.strokesByTarget[targetId] ?? []).forEach((stroke, index) => {
        if (!selected.has(stroke.id) || !editable(stroke)) return;
        const { shape } = stroke;
        if (!shape && properties.every((key) => Object.is(stroke.brush[key], patch[key]))) return;

        const patched = applyStrokeBrushPatch(stroke, shape ? shapePatch : patch, state.magneticSnapEnabled);
        if (patched === stroke || (shape && patched.shape &&
          shape.strokeColor === patched.shape.strokeColor && shape.fillColor === patched.shape.fillColor &&
          shape.strokeWidth === patched.shape.strokeWidth && shape.opacity === patched.shape.opacity)) return;

        const next = { ...patched, dirty: true };
        next.layerId = resolveStrokeLayerId(stroke, selectDocumentLayers(state, documentIdForTarget(targetId)));
        removed.push({ entity: stroke, index });
        inserted.push({ entity: { ...next, bbox: strokeBounds(next) }, index });
      });
      commit(targetId, { collection: 'strokesByTarget', removed, inserted });
      if (typeof patch.color === 'string') get().addRecentColor(patch.color);
    },
    recolorStrokes: (targetId, ids, color) => get().updateSelectedStrokesBrush(targetId, ids, { color }),
    duplicateSelection: (targetId, selection, routeToActiveLayer) => {
      if (!canEditWorkspaceContent()) return [];
      const contents = routeToActiveLayer ? resolvePlacement(targetId, selection) : selection;
      const edits = selectionBatch(targetId, copySelectionToTarget(targetId, contents), true);
      commit(targetId, ...edits);
      return edits.flatMap((edit) => edit.inserted.map(({ entity }) => entity.id));
    },
    transferSelectionToDocument: (sourceTargetId, ids, destinationDocId, mode) => {
      if (!canEditWorkspaceContent()) return 0;
      if (destinationDocId === documentIdForTarget(sourceTargetId)) return 0;
      const destination = get().documents.find((doc) => doc.id === destinationDocId && doc.trashedAt === null);
      if (!destination) return 0;
      const page = destination.kind === 'pdf' ? listPdfPages(destination.pageCount, destination.virtualPages, destination.hiddenPages)[0]?.id ?? 1 : 1;
      const destinationTargetId: CanvasTargetId = destination.kind === 'board'
        ? `board:${destination.id}` : `${destination.kind}-page:${destination.id}:${page}`;
      const source = selectedContent(sourceTargetId, ids);
      const selection = resolvePlacement(destinationTargetId, {
        strokes: source.strokes.filter((item) => layerWritable(sourceTargetId, item)),
        notes: source.notes.filter((item) => layerWritable(sourceTargetId, item)),
        images: source.images.filter((item) => layerWritable(sourceTargetId, item)),
        clips: source.clips.filter((item) => layerWritable(sourceTargetId, item)),
        docRefs: source.docRefs?.filter((item) => layerWritable(sourceTargetId, item)),
        pageFrames: source.pageFrames.filter((item) => layerWritable(sourceTargetId, item)),
      });
      const cloneableSelection = { ...selection, strokes: selection.strokes.map(toPlainStroke) };
      const copied = copySelectionToTarget(destinationTargetId, structuredClone(cloneableSelection));
      const inserts = selectionBatch(destinationTargetId, copied, true)
        .map((edit) => ({ ...edit, targetId: destinationTargetId }));
      const placedIds = [...selection.strokes, ...selection.notes, ...selection.images, ...selection.clips,
        ...(selection.docRefs ?? []), ...selection.pageFrames].map(({ id }) => id);
      const removals = mode === 'move' ? selectionBatch(sourceTargetId, selectedContent(sourceTargetId, placedIds), false)
        .map((edit) => ({ ...edit, inserted: [] })) : [];
      commit(sourceTargetId, ...removals, ...inserts);
      return inserts.reduce((count, edit) => count + edit.inserted.length, 0);
    },
    deleteSelection: (targetId, ids, linkIds = []) => {
      if (getChunkStoreEngineForTarget(targetId)) {
        ids = [...ids];
        get().eraseStrokeIds(targetId, ids);
      }
      const selectedLinks = new Set(linkIds);
      const edits = selectionBatch(targetId, selectedContent(targetId, ids), false);
      const removed = selectedLinks.size ? get().spatialLinks.flatMap((entity, index) =>
        entity.kind !== 'clip' && selectedLinks.has(entity.id) && (entity.from.targetId === targetId || entity.to.targetId === targetId)
          ? [{ entity, index }] : []) : [];
      commit(targetId, ...edits.map((edit) => ({ ...edit, inserted: [] })), { collection: 'spatialLinks', removed, inserted: [] });
    },
    eraseStrokes: (targetId, replacements) => {
      if (getChunkStoreEngineForTarget(targetId)) {
        runChunkOperation(targetId, async (engine) => {
          const rows = await editableChunkStrokes(engine, replacements.keys());
          await engine.editStrokes(rows.map(({ id }) => id), rows.flatMap((stroke) =>
            (replacements.get(stroke.id) ?? []).map((slice) => toPlainStroke({ ...slice, layerId: stroke.layerId }))));
        });
        return;
      }
      const editable = editableStrokeLayers(get(), targetId);
      commit(targetId, strokeEraseEdit(get().strokesByTarget[targetId] ?? [], (stroke) => editable(stroke)
        ? replacements.get(stroke.id)?.map((slice) => slice.layerId === stroke.layerId ? slice : { ...slice, layerId: stroke.layerId }) : undefined));
    },
    beginEraseSession: (targetId) => {
      clearErasePreview(targetId, true, true);
      const chunk = getChunkStoreEngineForTarget(targetId);
      if (chunk) {
        eraseSessions.set(targetId, { source: undefined, index: new StrokeSpatialIndex(), owners: new WeakMap(),
          chunk, chunkEditedIds: new Set(), replacements: new Map(), pending: new Map() });
        return;
      }
      const source = get().strokesByTarget[targetId];
      const { index } = syncTargetStrokeIndex(targetId, source);
      eraseSessions.set(targetId, {
        source, index, owners: new WeakMap(),
        replacements: new Map(), pending: new Map(),
      });
    },
    applyLiveErase: (targetId, points, radius, mode) => {
      const session = eraseSessions.get(targetId);
      if (!session || !points.length || !Number.isFinite(radius) || radius < 0) return;
      if (session.chunk) {
        void enqueueChunkTargetOperation(targetId, async (engine) => {
          if (engine !== session.chunk || session.cancelled || !canEditWorkspaceContent()) return;
          const layerIds = selectDocumentLayers(get(), documentIdForTarget(targetId)).filter(isWritableLayer).map(({ id }) => id);
          const candidates = new Map<string, Stroke>();
          for (let i = 0; i < Math.max(1, points.length - 1); i++) {
            const a = points[i];
            const b = points[i + 1] ?? a;
            const hits = await engine.hitTestSegment(a.x, a.y, b.x, b.y, radius, layerIds);
            for (const stroke of hits) if (!session.chunkEditedIds?.has(stroke.id)) candidates.set(stroke.id, stroke);
          }
          if (session.cancelled) return;
          for (const fragment of session.index.queryViewport(computePointsBBox(points, radius))) candidates.set(fragment.id, fragment);
          applyEraseCandidates(targetId, session, candidates.values(), points, radius, mode);
        }, false).catch((error: unknown) => console.error('Chunk eraser query failed', error));
        return;
      }
      const state = get();
      const source = state.strokesByTarget[targetId];
      if (session.source !== source) {
        const { removed, inserted } = getIncrementalStrokeChanges(session.source, source ?? []);
        for (const stroke of removed) {
          if (session.replacements.has(stroke)) {
            session.removedOriginals ??= new Set();
            session.removedOriginals.add(stroke);
          }
          for (const part of session.replacements.get(stroke) ?? [stroke]) session.index.remove(part.id);
        }
        for (const stroke of inserted) {
          session.removedOriginals?.delete(stroke);
          for (const part of session.replacements.get(stroke) ?? [stroke]) session.index.insert(part);
        }
        session.source = source;
        const cached = targetStrokeIndexes.get(targetId);
        if (cached && cached.index === session.index) cached.source = source;
      }
      applyEraseCandidates(targetId, session, session.index.queryViewport(computePointsBBox(points, radius)), points, radius, mode);
    },
    getPublishedErasePreview,
    subscribeErasePreview: (targetId, listener) => {
      let listeners = erasePreviewListeners.get(targetId);
      if (!listeners) erasePreviewListeners.set(targetId, listeners = new Set());
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) erasePreviewListeners.delete(targetId);
      };
    },
    commitEraseSession: (targetId) => {
      const session = eraseSessions.get(targetId);
      if (!session) return;
      if (session.chunk) {
        if (session.finishing) return;
        session.finishing = true;
        runChunkOperation(targetId, async (engine) => {
          if (engine !== session.chunk || session.cancelled) return;
          let committed = false;
          try {
            const editable = editableStrokeLayers(get(), targetId);
            const rows = [...session.replacements].filter(([stroke]) => editable(stroke));
            await engine.editStrokes(rows.map(([stroke]) => stroke.id), rows.flatMap(([, fragments]) => fragments));
            committed = rows.length === session.replacements.size;
          } finally {
            // Keep the erased fragments painted until the committed viewport arrives.
            if (eraseSessions.get(targetId) === session) clearErasePreview(targetId, false, false, !committed);
          }
        });
        return;
      }
      let committedCleanly = false;
      if (session.replacements.size) {
        const state = get();
        const beforeSource = state.strokesByTarget[targetId];
        const layers = editableStrokeLayers(state, targetId);
        const edit = strokeEraseEdit(beforeSource ?? [], (stroke) =>
          layers(stroke) ? session.replacements.get(stroke) : undefined);
        commit(targetId, edit);
        const afterSource = get().strokesByTarget[targetId];
        const activeReplacementCount = session.replacements.size - (session.removedOriginals?.size ?? 0);
        if (afterSource !== beforeSource && session.source === beforeSource && edit.removed.length === activeReplacementCount) {
          committedCleanly = true;
          const cached = targetStrokeIndexes.get(targetId);
          if (cached && cached.index === session.index) cached.source = afterSource;
        }
      } else {
        committedCleanly = true;
      }
      clearErasePreview(targetId, !committedCleanly);
    },
    cancelEraseSession: (targetId) => clearErasePreview(targetId),
    setTargetSelection: (targetId, ids, options) => {
      const state = get();
      const current = state.selectionByTarget[targetId] ?? [];
      const beforeIds = options?.previousIds ? [...new Set(options.previousIds)] : current;
      const afterIds = [...new Set(ids)];
      const selection = sameSelection(current, afterIds) ? {} : { selectionByTarget: selectionByTargetWith(state, targetId, afterIds) };
      if (options?.recordHistory !== false && beforeIds.length && !sameSelection(beforeIds, afterIds) && canEditWorkspaceContent()) {
        set({ ...selection, ...targetHistoryPatch(targetId, [{ collection: 'selection', targetId, beforeIds, afterIds }]) });
      } else if ('selectionByTarget' in selection) set(selection);
    },
    recordWorkspaceStructureEdit: (workspaceId, before, after, childTrash) => {
      if (!canEditWorkspaceContent() || (sameValue(before, after) && childTrash?.before === childTrash?.after)) return;
      set(workspaceHistoryPatch(workspaceId, [{ collection: 'workspace', workspaceId, before, after, childTrash }]));
    },
    undo: (targetId, workspaceId) => replayHistory(true, targetId, workspaceId),
    redo: (targetId, workspaceId) => replayHistory(false, targetId, workspaceId),
    hydrateFromDb,
    hydrateWorkspace,
    applyRemoteWorkspaceBatch,
    applyRoomStrokes,
    pruneLayerHistory,
    finishRemoteWorkspaceBatches,
    beginRemoteWorkspaceBatches,
    hasUnflushedWorkspaceEdit,
    evictWorkspaceFromMemory: evictWorkspace,
    setActiveWorkspaceId,
    pinWorkspace,
    flushPersistence,
    clearAccountWorkspaceMemory,
    discardPrivatePendingEdits,
    pendingAccountEditCount: () => pendingOps.size || (writingEntities ? 1 : 0),
    hasPendingPersistence: () => hasPendingInkWork() || Boolean(flushInFlight),
    configurePopoutInkCheckpoint: (winId) => {
      if (popoutCheckpoint?.winId !== winId) popoutCheckpoint = { winId, writerId: crypto.randomUUID(), revision: 0 };
    },
    checkpointPopoutInk,
    refreshWindowContent,
    refreshContent: async () => {
      // A caller may have just committed remote rows while a workspace was opening.
      contentRevision++;
      const db = inkDb;
      const cache = workspaceCache(db);
      const isCurrent = () => inkDb === db && workspaceCaches.get(db) === cache;
      await get().flushPersistence();
      if (!isCurrent()) return;
      await readAfterConcurrentWrites(() => db.toolSets.toArray(), isCurrent, (toolSets) => {
        set({ toolSets: [...BUILT_IN_TOOL_SETS, ...mergePendingRows(toolSets, pendingEntities.toolSets)
          .filter((row) => !BUILT_IN_TOOL_SETS.some(({ id }) => id === row.id))] });
      });
      if (!isCurrent()) return;
      await Promise.all(get().hydratedWorkspaceIds.map((id) => loadWorkspace(id, cache, workspaceEntry(cache, id), false)));
    },
  };
});

canvasMemoryGovernor.register({
  id: 'ink-store-strokes',
  tier: 3,
  getBytes: () => trackedStrokeHeapBytes,
  evict: () => 0,
});

useInkStore.subscribe((state, previous) => {
  if (!skipTrackedStrokeHeapUpdate && state.strokesByTarget !== previous.strokesByTarget) {
    const targets = new Set([...Object.keys(previous.strokesByTarget), ...Object.keys(state.strokesByTarget)] as CanvasTargetId[]);
    for (const targetId of targets) {
      const prevStrokes = previous.strokesByTarget[targetId];
      const nextStrokes = state.strokesByTarget[targetId];
      if (prevStrokes === nextStrokes) continue;
      const changes = getIncrementalStrokeChanges(prevStrokes, nextStrokes ?? []);
      for (const stroke of changes.removed) removeTrackedStrokeHeapEntry(targetId, stroke.id);
      for (const stroke of changes.inserted) addTrackedStrokeHeapEntry(targetId, stroke);
    }
  }
  if (state.spatialLinks !== previous.spatialLinks) indexSpatialLinks(state.spatialLinks);
});

setActiveSyncAccountResolver(() => useInkStore.getState().workspaceSettings);

export function configurePopoutInkCheckpoint(winId: string): void {
  useInkStore.getState().configurePopoutInkCheckpoint(winId);
}

export function checkpointPopoutInk(): void {
  useInkStore.getState().checkpointPopoutInk();
}

export async function recoverPopoutInk(winId: string): Promise<void> {
  const { targets, workspaceIds } = await readPopoutInkCheckpoint(winId);
  if (!targets.size && !workspaceIds.size) return;
  const state = useInkStore.getState();
  if (enqueueRecoveredInk) enqueueRecoveredInk(targets.keys(), workspaceIds);
  else await state.refreshWindowContent([...targets.keys()], [...workspaceIds], () => true);
  for (const [targetId, docId] of targets) {
    const workspaceId = state.documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
    multiWindowSync.publish({ type: 'ink-target-updated', workspaceId, targetId, docId, updatedAt: Date.now() });
  }
  for (const workspaceId of workspaceIds) multiWindowSync.publish({ type: 'spatial-links-updated', workspaceId });
}

export function subscribeMultiWindowPersistence(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const pointers = new Set<number>();
  const targets = new Set<CanvasTargetId>();
  const linkWorkspaces = new Set<string>();
  let refreshWorkspace = false;
  let stopped = false;
  let running = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const canApply = () => !stopped && pointers.size === 0;

  async function refresh() {
    if (running || !canApply() || (!refreshWorkspace && !targets.size && !linkWorkspaces.size)) return;
    running = true;
    const currentTargets = [...targets];
    const currentWorkspaces = [...linkWorkspaces];
    const reloadLibrary = refreshWorkspace;
    targets.clear();
    linkWorkspaces.clear();
    refreshWorkspace = false;
    try {
      if (reloadLibrary && !await refreshLibraryFromMultiWindow(canApply)) refreshWorkspace = true;
      if ((currentTargets.length || currentWorkspaces.length) &&
        !await useInkStore.getState().refreshWindowContent(currentTargets, currentWorkspaces, canApply)) {
        currentTargets.forEach((id) => targets.add(id));
        currentWorkspaces.forEach((id) => linkWorkspaces.add(id));
      }
    } catch (error) {
      useInkStore.setState({ persistenceError: errorMessage(error) });
    } finally {
      running = false;
      if (canApply() && (refreshWorkspace || targets.size || linkWorkspaces.size)) schedule();
    }
  }

  function schedule() {
    if (retry !== undefined || running || !canApply()) return;
    retry = setTimeout(() => {
      retry = undefined;
      void refresh();
    }, 16);
  }

  const enqueueLocal = (requestedTargets: Iterable<CanvasTargetId>, requestedWorkspaces: Iterable<string>) => {
    for (const target of requestedTargets) targets.add(target);
    for (const id of requestedWorkspaces) linkWorkspaces.add(id);
    schedule();
  };
  enqueueRecoveredInk = enqueueLocal;
  const unsubscribe = multiWindowSync.subscribe((message) => {
    switch (message.type) {
      case 'ink-target-updated':
      case 'pdf-clip-created':
        targets.add(message.targetId);
        break;
      case 'spatial-links-updated':
        linkWorkspaces.add(message.workspaceId);
        break;
      case 'workspace-state-updated':
        refreshWorkspace = true;
        break;
      default:
        return;
    }
    schedule();
  });
  const press = (event: PointerEvent) => { pointers.add(event.pointerId); };
  const release = (event: PointerEvent) => { pointers.delete(event.pointerId); schedule(); };
  const blur = () => { pointers.clear(); schedule(); };
  window.addEventListener('pointerdown', press, true);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', blur);
  return () => {
    stopped = true;
    if (enqueueRecoveredInk === enqueueLocal) enqueueRecoveredInk = undefined;
    unsubscribe();
    clearTimeout(retry);
    window.removeEventListener('pointerdown', press, true);
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
    window.removeEventListener('blur', blur);
  };
}
