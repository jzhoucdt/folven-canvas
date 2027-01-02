import type { DragEvent, PointerEvent as ReactPointerEvent } from "react";
import {
	memo,
	useCallback,
	useContext,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { enqueueChunkTargetOperation, getChunkStoreEngineForTarget, getChunkTargetRevision } from "../boardStore/chunkClientBridge";
import { type ChunkTileAcknowledgement, ChunkViewportRenderer } from "../boardStore/chunkViewportRenderer";
import { useChunkViewport } from "./useChunkViewport";
import {
	BlockQuoteLayer,
	embedCanvasSelection,
} from "../blocknote/blockWorkspace";
import { MarkdownNoteLayer } from "../components/MarkdownNoteLayer";
import { SpatialLinkLayer } from "../components/SpatialLinkLayer";
import {
	regionAroundPoint,
	useSpatialLinkContext,
} from "../components/spatialLinkContext";
import {
	collectLeftExpressionStrokes,
	detectTrailingEquals,
	type HandwrittenStrokeQuery,
	handwrittenStrokeBounds,
	isHandwrittenStrokeInBounds,
	isPotentialEqualsStroke,
	resolveHandwrittenMathPipeline,
} from "../engine/handwrittenMath";
import {
	appendStrokeContactPoint,
	isValidCoalescedPoint,
	type PointerMotionSample,
	readPointerMotion,
} from "../engine/inkFilter";
import { buildPredictedStrokePoints } from "../engine/inkPrediction";
import { getWorkspaceOcrBackend } from "../engine/localOcr";
import {
	type BoundsSnapGuides,
	type MagneticSnapGuide,
	type MagneticSnapOptions,
	snapBoundsTranslation,
	snapLine,
} from "../engine/magneticSnap";
import type { MathNoteResult } from "../engine/mathNotes";
import { learnHandwritingFromAcceptedMath } from "../engine/personalGlyphBank";
import {
	maximumStrokeRadius,
	rulerSmoothingThreshold,
} from "../engine/pressure";
import {
	adjustSnappedShape,
	recognizeShapeWithGuide,
	snapRecognizedShape,
} from "../engine/shapeSnap";
import {
	pointInShapeFill,
	rotateShapePoint,
	shapeDragPreview,
	shapeMaskBadge,
	shapeStrokePoints,
} from "../engine/shapeStroke";
import { computePointsBBox } from "../engine/spatialIndex";
import { shouldUseInkEngineV2 } from "../engine/v2";
import { canonicalizeStrokePoint } from "../engine/v2/profiles";
import { useI18n } from "../i18n";
import {
	insertImportedPageFrames,
	PDF_PAGE_FRAME_MIME,
	takePageFrameDrag,
} from "../pdf/canvasPageFrameImport";
import { PageFrameCard } from "../pdf/PageFrameCard";
import { listPdfPages } from "../pdf/pdfPageOrder";
import { PdfRasterPriority } from "../pdf/pdfRasterPool";
import { detectStylusHardware } from "../runtime/adapter";
import {
	recordInkDiagnosticFrame,
	recordInkDiagnosticInput,
} from "../runtime/desktopDiagnostics";
import { markCameraActivity } from "../runtime/interactionActivity";
import { createSlowInteractionDetector } from "../runtime/slowInteraction";
import { isTauriRuntime } from "../runtime/tauriIpc";
import { capturePointerSafely, releasePointerSafely } from "../utils/pointerCapture";
import {
	getCollabRoomClient,
	registerLiveViewportCapturer,
	useCollabStore,
} from "../store/collabStore";
import { DOC_REF_MIME } from "../store/docRefCards";
import { reportImportResult, reportSkippedImport } from "../store/importActivity";
import {
	autoLayerIdForBrush,
	autoLayerIdForStroke,
	isWritableLayer,
	resolveManualLayer,
} from "../store/layers";
import { resolveMathAutoMode } from "../store/libraryState";
import { openDocumentReference } from "../store/spatialLinkNavigation";
import {
	createDocRefSpatialLink,
	formatSpatialAnchorLabel,
	getSpatialLinksForTarget,
	isDocRefSpatialLink,
	linksForTarget,
	type SpatialAnchorTransform,
} from "../store/spatialLinks";
import { computeTargetStrokeDiff, createTimeMachineChunkViewport } from "../store/timeMachine";
import {
	AI_AUTHOR_KEY,
	authorFilterHelper,
	getIncrementalStrokeChanges,
	getRecordedStrokeChanges,
	sanitizeBrushPreset,
	selectDocumentLayers,
	strokesWithErasePreview,
	useInkStore,
} from "../store/useInkStore";
import {
	collectWorkspaceDocIds,
	targetBelongsToWorkspace,
} from "../store/workspaceModel";
import { documentIdForTarget } from "../sync/syncClient";
import {
	strokeFadeOpacity,
	WorkspaceSyncContext,
} from "../sync/workspaceSyncUiState";
import type {
	ArtboardConfig,
	BBox,
	BrushPreset,
	CanvasImage,
	CanvasPageFrame,
	CanvasTargetId,
	DocRefCard,
	InkDocument,
	InkSelection,
	InkTool,
	LayerId,
	LayerMeta,
	MarkdownNote,
	PaperConfig,
	PdfClipCard,
	ShapeStrokeData,
	ShapeToolConfig,
	SnappedShape,
	Stroke,
	StrokePoint,
	WorkspaceSettings,
} from "../types/ink";
import { pulseGlassMotion } from "../ui/glass/glassEngine";
import { LiquidSurface } from "../ui/glass/LiquidSurface";
import { useInkWritingLock } from "../ui/glass/useInkWritingLock";
import { classifyDropFiles } from "../utils/importFileClassifier";
import {
	geometryZoomBucket,
	prepareStrokeGeometry,
	strokeGeometryZoomBucket,
} from "../workers/inkGeometry";
import {
	acquireActiveLasso,
	getActiveLassoOwner,
	isOtherLassoActive,
	releaseActiveLasso,
} from "./activeLassoLock";
import { CollabOverlay, moveCollabOverlay } from "./CollabOverlay";
import {
	type CameraMotionController,
	createCameraMotionController,
	createVelocitySampler,
} from "./cameraMotion";
import {
	canvasBackingDpr,
	subscribeCanvasBackingDprPressure,
} from "./canvasBackingDpr";
import { CanvasEntitySpatialIndex } from "./canvasEntitySpatialIndex";
import {
	type CanvasCommands,
	isEditing,
	useCanvasTargetInteraction,
} from "./canvasInteraction";
import { CanvasPaneOffscreenContext } from "./canvasPaneVisibility";
import { CanvasStrokeIndex } from "./canvasStrokeIndex";
import {
	copySelection,
	createCanvasImage,
	getSelectionRenderBounds,
	readClipboard,
	renderRegionCopyPng,
	renderSelectionCopyPng,
	SELECTION_COPY_PADDING,
	type SelectionSubstrate,
	validateSelectionPng,
} from "./clipboard";
import {
	canvasViewport,
	fitCanvasViewport,
	isPresentationLocked,
	pauseFollowingViewport,
	publishRoomViewport,
	useFollowCamera,
} from "./collabViewport";
import type { Camera, Matrix, Point } from "./geometry";
import {
	applyMatrix,
	applyStrokeBrushPatch,
	boxCorners,
	center,
	emptySelection,
	flipMatrix,
	getSelectionBounds,
	invertMatrix,
	multiplyMatrix,
	objectCorners,
	pointInPolygon,
	rotateAround,
	scaleAround,
	screen,
	snapRotationRadians,
	strokeBounds,
	strokeDisplayBounds,
	transformSelection,
	transformSelectionStroke,
	translate,
	world,
} from "./geometry";
import {
	hitInkStrokeColor,
	inkHitRadius,
	registerInkColorSampler,
} from "./inkEyedropper";
import {
	appendLaserPoint,
	type LaserTrail,
	paintLaserTrails,
} from "./laserTrail";
import { ChunkLiveInkHandoff, LiveInkLayer } from "./liveInk";
import { handwrittenMathOptions, MathAnswerEditor } from "./MathAnswerEditor";
import type {
	MathAnswer,
	MathAnswerContext,
	ResolvedMathAnswer,
} from "./mathAnswerBubble";
import {
	computeMathBubblePosition,
	createComplexMathFallback,
	createMathAnswer,
	DismissMathAnswerButton,
	MathAnswerConfirmation,
	toggleMathAnswerPreview,
} from "./mathAnswerBubble";
import {
	createNibLocateState,
	resetNibLocate,
	shouldLocateNib,
} from "./nibLocate";
import { notePlacementOnPaper } from "./notePaper";
import { cullCanvasObjects } from "./objectCulling";
import { isPalmRejectionActive, TouchNavigation } from "./palmRejection";
import {
	createPaperSnapResolver,
	getArtboardBounds,
	isDarkPaper,
	renderArtboard,
	renderPaper,
	resolvePaperForTheme,
} from "./paperRenderer";
import type { Handle } from "./SelectionBox";
import { handlePoint, SelectionBox } from "./SelectionBox";
import {
	applyModifierSelection,
	areaSelectionIds,
	chunkAreaStrokeIds,
	areaSpatialAnchorIds,
	backgroundCardsInPaintOrder,
	foregroundSelectionIds,
	getSpatialSelectionBounds,
	selectedElementIds,
	spatialAnchorSelectionId,
	transformSpatialSelection,
} from "./selection";
import {
	hasSelectionLiftCoordinates,
	isTrustedSelectionLiftPointer,
	isWithinStationarySlop,
	type SelectionLiftPointerType,
	selectionLiftTiming,
} from "./selectionLift";
import {
	beginPointerDragPreview,
	cancelNativeSelectionDrag,
	copyDragPngToClipboard,
	copyVerifiedDragPngToClipboard,
	dropPngIntoAnyWebPaneAtCursor,
	endPointerDragPreview,
	isNativeSelectionDragActive,
	movePointerDragPreview,
	type StagedSelectionDrag,
	stageSelectionNativeDrag,
	startSelectionNativeDrag,
} from "./selectionNativeDrag";
import {
	computeSelectionProxySpec,
	drawSelectionProxy,
	LARGE_SELECTION_PROXY_THRESHOLD,
	LONG_SELECTION_STROKE_POINTS,
	rasterizeSelectionProxy,
	releaseSelectionProxy,
	SelectionTranslationRaster,
	shouldUseSelectionProxy,
} from "./selectionProxy";
import { clampCropActionBarTop } from "./selectionToolbarPlacement";
import { clearMaskShapePeek, setMaskShapePeek } from "./shapePaint";
import { strokeGeometryCache } from "./strokeGeometryCache";
import { isLongCapsuleGeometry, retainCommittedCapsulePixels } from "./capsuleRaster";
import { drawStroke } from "./strokeRenderer";
import { rasterizeInkTileIncrementally } from "../workers/inkRasterClient";
import type { HeldStylusButton } from "./stylusButtons";
import {
	detectStylusButton,
	isPenContact,
	resolveStylusButtonAction,
	shouldFinishButtonLasso,
	shouldStartButtonLasso,
	updateHeldStylusButton,
} from "./stylusButtons";
import {
	canShowStylusHint,
	coolDownStylusHint,
	permanentlyDismissStylusHint,
	readStylusHintPreference,
	STYLUS_ALLOW_HINT_STORAGE_KEY,
	StylusHintTracker,
	shouldOfferWindowsInkHint,
	WINDOWS_INK_HINT,
} from "./stylusHint";
import {
	InkTileCache,
	registerTileCache,
	setTileCacheVisibility,
} from "./tileCache";
import {
	beginSelectionWheelEdit,
	computeWheelZoomScale,
	endSelectionWheelEdit,
	getLastPointerState,
	normalizeWheelDelta,
	type PointerPosition,
	ROUTED_WHEEL_EVENT,
	resolveZoomAnchor,
	type WheelInput,
} from "./wheelRouter";
import "./inkCanvas.css";

function zeroDomCanvas(canvas: HTMLCanvasElement | null | undefined): void {
	if (!canvas) return;
	canvas.width = 0;
	canvas.height = 0;
}

function ensureOverlayCanvasSize(
	canvas: HTMLCanvasElement | null | undefined,
	width: number,
	height: number,
): void {
	if (!canvas || width <= 0 || height <= 0) return;
	if (canvas.width !== width) canvas.width = width;
	if (canvas.height !== height) canvas.height = height;
	canvas.getContext("2d")?.resetTransform?.();
}

function shrinkIdleOverlayCanvas(
	canvas: HTMLCanvasElement | null | undefined,
): void {
	if (!canvas) return;
	if (canvas.width !== 1) canvas.width = 1;
	if (canvas.height !== 1) canvas.height = 1;
}

export { LARGE_SELECTION_PROXY_THRESHOLD } from "./selectionProxy";

type SelectionProxy = NonNullable<
	ReturnType<typeof rasterizeSelectionProxy>
> & {
	key: string;
	source: readonly Stroke[];
	layerOpacity: ReadonlyMap<LayerId, number>;
	authorOpacity: (stroke: Stroke) => number;
	fade: { ids: ReadonlySet<string>; startedAt: number } | undefined;
};
export function cachedPreparedGeometry(
	stroke: Stroke,
	zoom: number,
	previewLegacyWithV2: boolean,
) {
	const bucket = shouldUseInkEngineV2(stroke, previewLegacyWithV2)
		? strokeGeometryZoomBucket(stroke, zoom, previewLegacyWithV2)
		: geometryZoomBucket(zoom);
	let geometry = strokeGeometryCache.getGeometry(
		stroke,
		bucket,
		previewLegacyWithV2,
	);
	if (!geometry) {
		geometry = strokeGeometryCache.setGeometry(
			stroke,
			bucket,
			prepareStrokeGeometry(stroke, bucket, { previewLegacyWithV2 }),
			previewLegacyWithV2,
		);
	}
	return geometry;
}

export function cachedPreparedGeometryVariantCount(stroke: Stroke): number {
	return strokeGeometryCache.variantCountForStroke(stroke);
}

interface Props {
	targetId: CanvasTargetId;
	paper?: PaperConfig;
	artboard?: ArtboardConfig;
	initialOrigin?: Point;
	onOriginChange?: (origin: Point) => void;
	onCameraChange?: (camera: Camera) => void;
	onUserInteract?: (camera: Camera) => void;
	zoom: number;
	onZoomChange?: (zoom: number) => void;
	finite?: boolean;
	finiteOrigin?: Point;
	finiteSize?: { width: number; height: number };
	finiteWindow?: { left: number; top: number; width: number; height: number };
	finitePageBounds?: BBox;
	onFiniteCanvasCountChange?: (count: number) => void;
	onPan?: (dx: number, dy: number) => void;
	disabled?: boolean;
	offscreen?: boolean;
	readOnly?: boolean;
	paneId?: string;
	collabFocused?: boolean;
	collabPage?: number;
	darkPaper?: boolean;
	onClipSource?: (docId: string, page: number) => void;
	onPaperSettings?: () => void;
	onSpatialAnchorPreview?: (
		transforms?: readonly SpatialAnchorTransform[],
	) => void;
	onCaptureSubstrateRegion?: (
		region: BBox,
		signal: AbortSignal,
	) => Promise<SelectionSubstrate | null>;
}

type Gesture =
	| {
			kind: "draw";
			stroke: Stroke;
			hold: StrokePoint;
			shift: boolean;
			magnetic?: SnapFeedback;
			snapped?: {
				shape: SnappedShape;
				anchor: Point;
				handle: Point;
				start: Point;
				label: Point;
			};
	  }
	| {
			kind: "shape";
			stroke: Stroke;
			config: ShapeToolConfig;
			start: Point;
			distance: number;
			lastPublishedAt: number;
			magnetic?: SnapFeedback;
	  }
	| {
			kind: "laser";
			trail: LaserTrail;
			trailId: string;
			lastPublishedAt: number;
			lastPublishedPoint?: LaserTrail["points"][number];
	  }
	| { kind: "erase"; last: Point; brush: BrushPreset }
	| { kind: "pan"; startClient: Point; lastClient: Point; startOrigin: Point }
	| {
			kind: "select";
			points: Point[];
			zoom: number;
			rect: boolean;
			buttonLasso: boolean;
	  }
	| {
			kind: "transform";
			handle: Handle;
			start: Point;
			box: BBox;
			moved: boolean;
			preview: SelectionTransform;
			startClient?: Point;
	  }
	| {
			kind: "selection-outside";
			startClient: Point;
			startWorld: Point;
			moved: boolean;
			preview: SelectionTransform;
	  };

interface SelectionLiftAttempt {
	controller: AbortController;
	anchor: Point;
	stageTimer: ReturnType<typeof setTimeout>;
	liftTimer: ReturnType<typeof setTimeout>;
	lifting: boolean;
}

interface SelectionLiftSession {
	pointerId: number;
	pointerType: SelectionLiftPointerType;
	gesture: Extract<Gesture, { kind: "select" | "transform" }>;
	capture: Element;
	start: Point;
	point: Point;
	selectionIds: readonly string[];
	tool: ReturnType<typeof useInkStore.getState>["activeTool"];
	observer?: MutationObserver;
	attempt?: SelectionLiftAttempt;
	mouseHandoff?: boolean;
	preview?: { blob: Blob; stagedId?: string; native: boolean; ready: boolean };
}

interface SelectionTransform {
	matrix: Matrix;
	angle: number | null;
	scale: number | null;
	snapGuides?: BoundsSnapGuides;
}
interface SnapFeedback {
	guide: MagneticSnapGuide;
	point: Point;
	expiresAt?: number;
}
interface WheelTransform {
	selectionIds: string[];
	pivot: Point;
	scale: number;
	radians: number;
	preview: SelectionTransform;
	timer?: ReturnType<typeof setTimeout>;
}
type Crop = NonNullable<CanvasImage["crop"]>;
type StylusOverride = ReturnType<typeof resolveStylusButtonAction>;
type SelectionOptions = NonNullable<
	Parameters<ReturnType<typeof useInkStore.getState>["setTargetSelection"]>[2]
> & { additive?: boolean };
const identity = translate(0, 0);
const initialTransform: SelectionTransform = {
	matrix: identity,
	angle: null,
	scale: null,
};
const isOutsideViewport = ({ x, y }: Point) =>
	x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight;
const selectionWheelExclusions =
	"textarea, [contenteditable], .ink-note-content, .ink-selection-actions, .ink-math-answer, [data-wheel-zone]";
const fullCrop: Crop = { x: 0, y: 0, width: 1, height: 1 };
const shapeNames = {
	line: "直线",
	arrow: "箭头",
	circle: "圆",
	ellipse: "椭圆",
	rectangle: "矩形",
	square: "正方形",
	triangle: "三角形",
};
const holdGuideDuration = 450;
const holdGuideFade = 150;
const noStrokes: Stroke[] = [];
const noSelectionIds: string[] = [];
const noDocRefs: DocRefCard[] = [];
const noPageFrames: CanvasPageFrame[] = [];
const pageFrameOverscan = 160;
const isObjectOnlyLayer = (layer: LayerMeta) =>
	layer.autoKey === "base" ||
	layer.autoKey === "images" ||
	layer.autoKey === "text" ||
	layer.autoKey === "ai-notes" ||
	Boolean(layer.isPdfImportLayer);

function useStableLayerSet(ids: ReadonlySet<LayerId>) {
	const stable = useShallow((next: ReadonlySet<LayerId>) => next);
	return stable(ids);
}

/** Time-machine diff tints: strokes only in the snapshot (removed since) vs. strokes added since. */
export const DIFF_REMOVED_COLOR = "#DC2626";
export const DIFF_ADDED_COLOR = "#059669";
/** Default region (target units) when a link target is picked with a single click on a canvas. */
const LINK_CLICK_SIZE = { width: 160, height: 80 };
const noHiddenStrokes: ReadonlySet<string> = new Set();
const isSelect = (tool: InkTool) =>
	tool === "select-lasso" || tool === "lasso" || tool === "select-rect";
const clampZoom = (zoom: number, minimum = 0.1) =>
	Number.isFinite(zoom) ? Math.min(5, Math.max(minimum, zoom)) : 1;
const clampCameraCoordinate = (value: number) =>
	Number.isFinite(value) ? Math.max(-1e7, Math.min(1e7, value)) : 0;
const sanitizeCamera = (camera: Camera, minimumZoom = 0.1): Camera => ({
	x: clampCameraCoordinate(camera.x),
	y: clampCameraCoordinate(camera.y),
	zoom: clampZoom(camera.zoom, minimumZoom),
});

export { sanitizeCamera };

const brushKinds = new Set<InkTool>([
	"gel",
	"fountain",
	"ballpoint",
	"pencil",
	"highlighter",
	"engineering",
	"neon",
	"eraser",
]);
const maskTapDistance = 5;
const maskTapDuration = 350;
const maskPeekMinOpacity = 0.14;
type MaskPeek = {
	stroke: Stroke;
	layer: LayerId;
	opacity: number;
	target: number;
	from: number;
	startedAt: number;
	invalidateTiles: boolean;
};
const buttonLabels = {
	eraser: "橡皮",
	lasso: "套索",
	pan: "平移",
	highlighter: "荧光笔",
	undo: "撤销",
};
const boxesIntersect = (a: BBox, b: BBox) =>
	a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;

function inlineMathEnabled(
	settings: WorkspaceSettings & { mathNotesEnabled?: boolean },
): boolean {
	return settings.mathNotesEnabled ?? settings.mathAutoEval ?? true;
}

function getTransform(
	g: Extract<Gesture, { kind: "transform" }>,
	p: Point,
	shift: boolean,
): SelectionTransform {
	const dx = p.x - g.start.x,
		dy = p.y - g.start.y;
	if (g.handle === "move")
		return { matrix: translate(dx, dy), angle: null, scale: null };
	if (g.handle === "rotate") {
		const c = center(g.box);
		const rotation =
			Math.atan2(p.y - c.y, p.x - c.x) -
			Math.atan2(g.start.y - c.y, g.start.x - c.x);
		const normalized = Math.atan2(Math.sin(rotation), Math.cos(rotation));
		const snapped = snapRotationRadians(normalized, shift);
		return {
			matrix: rotateAround(c, snapped.radians),
			angle: Math.round(snapped.degrees),
			scale: null,
		};
	}
	const edge = handlePoint(g.box, g.handle);
	const anchor = {
		x: g.box.minX + g.box.maxX - edge.x,
		y: g.box.minY + g.box.maxY - edge.y,
	};
	const vx = edge.x - anchor.x,
		vy = edge.y - anchor.y;
	let a = vx ? Math.max(0.05, 1 + dx / vx) : 1;
	let d = vy ? Math.max(0.05, 1 + dy / vy) : 1;
	if (vx && vy && !shift)
		a = d = Math.max(0.05, 1 + (dx * vx + dy * vy) / (vx * vx + vy * vy));
	return {
		matrix: scaleAround(anchor, a, d),
		angle: null,
		scale: Math.sqrt(a * d),
	};
}

function readSelection(
	targetId: CanvasTargetId,
	ids: readonly string[],
): InkSelection {
	const state = useInkStore.getState();
	const selected = new Set(ids);
	const filter = <T extends { id: string }>(items: T[] | undefined) =>
		items?.filter(({ id }) => selected.has(id)) ?? [];
	const docRefs = filter(state.docRefsByTarget[targetId]);
	return {
		strokes: getChunkStoreEngineForTarget(targetId) ? noStrokes : filter(state.strokesByTarget[targetId]),
		notes: filter(state.notesByTarget[targetId]),
		images: filter(state.imagesByTarget[targetId]),
		clips: filter(state.clipsByTarget[targetId]),
		pageFrames: filter(state.pageFramesByTarget[targetId]),
		...(docRefs.length ? { docRefs } : {}),
	};
}

async function readChunkSelection(targetId: CanvasTargetId, ids: readonly string[], visible: (stroke: Stroke) => boolean): Promise<InkSelection> {
	const content = readSelection(targetId, ids);
	const rows = await enqueueChunkTargetOperation(targetId, (engine) =>
		Promise.all(ids.filter((id) => engine.hasStroke(id)).map((id) => engine.getStroke(id))), false);
	return { ...content, strokes: rows?.filter((stroke): stroke is Stroke => Boolean(stroke && visible(stroke))) ?? [] };
}

function readSelectedAnchors(targetId: CanvasTargetId, ids: readonly string[]) {
	const selected = new Set(ids);
	return getSpatialLinksForTarget(
		useInkStore.getState().spatialLinks,
		targetId,
	).filter(
		(anchor) =>
			!isDocRefSpatialLink(anchor.link) &&
			selected.has(spatialAnchorSelectionId(anchor)),
	);
}

function cropPoint(image: CanvasImage, p: Point): Point {
	const rotation = image.rotation ?? 0;
	const x = p.x - image.x,
		y = p.y - image.y;
	const v = -x * Math.sin(rotation) + y * Math.cos(rotation);
	const u =
		x * Math.cos(rotation) +
		y * Math.sin(rotation) -
		v * Math.tan(image.skew ?? 0);
	const unit = (n: number) => Math.max(0, Math.min(1, n));
	return { x: unit(u / image.width), y: unit(v / image.height) };
}

export { getLowLatency2DContext } from "./liveInk";

export const InkCanvas = memo(function InkCanvas(props: Props) {
	return <InkCanvasTarget key={props.targetId} {...props} />;
});

export function clampFiniteStrokeBBox(
	bbox: BBox,
	pageBounds: BBox,
	pad: number,
): BBox {
	const clamp = (value: number, min: number, max: number) =>
		Math.max(min - pad, Math.min(max + pad, value));
	return {
		minX: clamp(bbox.minX, pageBounds.minX, pageBounds.maxX),
		minY: clamp(bbox.minY, pageBounds.minY, pageBounds.maxY),
		maxX: clamp(bbox.maxX, pageBounds.minX, pageBounds.maxX),
		maxY: clamp(bbox.maxY, pageBounds.minY, pageBounds.maxY),
	};
}

function InkCanvasTarget({
	targetId,
	paper: configuredPaper,
	artboard,
	initialOrigin,
	onOriginChange,
	onCameraChange,
	onUserInteract,
	zoom: zoomProp,
	onZoomChange,
	finite = false,
	finiteOrigin,
	finiteSize,
	finiteWindow,
	finitePageBounds,
	onFiniteCanvasCountChange,
	onPan,
	disabled = false,
	offscreen: offscreenProp = false,
	readOnly: readOnlyProp = false,
	paneId,
	collabFocused,
	collabPage,
	darkPaper: darkPaperOverride,
	onClipSource,
	onSpatialAnchorPreview,
	onCaptureSubstrateRegion,
}: Props) {
	const paneOffscreen = useContext(CanvasPaneOffscreenContext);
	const sync = useContext(WorkspaceSyncContext);
	const releasePen = useRef<(() => void) | undefined>(undefined);
	const offscreen = offscreenProp || paneOffscreen;
	const {
		active,
		register,
		setActiveTarget,
		setWriting,
		spaceHeld,
		onOpenPdf,
		notify,
		searchFocus,
		clearSearchFocus,
		reportSelection,
		selectionBrushDraft,
		palm,
		palmHint,
	} = useCanvasTargetInteraction(targetId);
	const { t } = useI18n();
	const palmRejectionEnabled = useInkStore(
		(s) => s.stylusSettings.palmRejection,
	);
	const [palmRejectionHintVisible, setPalmRejectionHintVisible] =
		useState(false);
	const palmRejectionHintTimer = useRef(0);
	const showPalmRejectionHint = useCallback(() => {
		if (!palmHint.tryShow()) return;
		setPalmRejectionHintVisible(true);
		window.clearTimeout(palmRejectionHintTimer.current);
		palmRejectionHintTimer.current = window.setTimeout(
			() => setPalmRejectionHintVisible(false),
			7000,
		);
	}, [palmHint]);
	const hidePalmRejectionHint = useCallback(() => {
		window.clearTimeout(palmRejectionHintTimer.current);
		setPalmRejectionHintVisible(false);
	}, []);
	useEffect(
		() => () => window.clearTimeout(palmRejectionHintTimer.current),
		[],
	);
	const timeMachinePreview = useInkStore((s) => {
		const preview = s.timeMachinePreview;
		return preview &&
			targetBelongsToWorkspace(
				targetId,
				preview.workspaceId,
				collectWorkspaceDocIds(preview.workspaceId, s.documents),
			)
			? preview
			: null;
	});
	const previewing = Boolean(timeMachinePreview);
	const readOnly = readOnlyProp || previewing;
	const selectedTool = useInkStore((s) => s.activeTool);
	const tool = readOnly ? "pan" : selectedTool;
	const themeMode = useInkStore((s) => s.themeSettings.mode);
	const themeAccentColor = useInkStore((s) => s.themeSettings.accentColor);
	const themeUiScale = useInkStore((s) => s.themeSettings.uiScale);
	const darkTheme = themeMode === "dark";
	const paper = useMemo(
		() => configuredPaper && resolvePaperForTheme(configuredPaper, darkTheme),
		[configuredPaper, darkTheme],
	);
	const darkPaper =
		darkPaperOverride ?? (paper ? isDarkPaper(paper) : !finite && darkTheme);
	const wheelZoomSensitivity = useInkStore(
		(s) => s.workspaceSettings.wheelZoomSensitivity,
	);
	const includePaperBackground = useInkStore(
		(s) => s.workspaceSettings.copyWithPaperBackground !== false,
	);
	const selectionLockStrokeWidth = useInkStore(
		(s) => s.selectionLockStrokeWidth,
	);
	const brush = useInkStore((s) => s.activeBrushPreset);
	const previewLegacyWithV2 = useInkStore(
		(s) => s.stylusSettings.previewLegacyWithV2 ?? false,
	);
	const magneticSnapEnabled = useInkStore((s) => s.magneticSnapEnabled);
	const personalMathEnabled = useInkStore((s) =>
		inlineMathEnabled(s.workspaceSettings),
	);
	const guest = useCollabStore((state) => state.mode === "guest");
	const roomMathEnabled = useCollabStore(
		(state) => state.mode !== "guest" || state.allowMathOcr,
	);
	const mathEnabled = personalMathEnabled && roomMathEnabled && !readOnly;
	const docId = documentIdForTarget(targetId);
	const layers = useInkStore((state) => selectDocumentLayers(state, docId));
	const manualLayer = useInkStore((state) => {
		const doc = state.documents.find(({ id }) => id === docId);
		if ((doc ? doc.layerMode : state.layerMode) !== "manual") return undefined;
		const activeId = doc ? doc.activeLayerId : state.activeLayerId;
		const layers = selectDocumentLayers(state, docId);
		return resolveManualLayer(layers, activeId)?.id;
	});
	const layerNotice = useInkStore((state) =>
		state.layerNotice?.targetId === targetId ? state.layerNotice : null,
	);
	const [blockedLayerNotice, setBlockedLayerNotice] = useState<{
		docId: string | null;
		layerId: LayerId;
		layerName: string;
		locked: boolean;
		visible: boolean;
	} | null>(null);
	const [stylusHardware, setStylusHardware] = useState({
		tabletHardwareDetected: false,
		wintabInstalled: false,
		platform: "web",
	});
	const [stylusHint, setStylusHint] = useState<
		"ink-hint" | "allow-hint" | null
	>(null);
	const stylusHintTracker = useRef(new StylusHintTracker());
	const stylusHintPreference = useRef(readStylusHintPreference(localStorage));
	const allowHintPreference = useRef(
		readStylusHintPreference(localStorage, STYLUS_ALLOW_HINT_STORAGE_KEY),
	);
	const showStylusHint = useCallback(
		(kind: "ink-hint" | "allow-hint") => {
			const preference =
				kind === "allow-hint"
					? allowHintPreference.current
					: stylusHintPreference.current;
			if (
				!canShowStylusHint(preference) ||
				(kind === "ink-hint" && stylusHintTracker.current.penSeen) ||
				(kind === "ink-hint" &&
					!shouldOfferWindowsInkHint(
						stylusHardware.platform,
						stylusHardware.tabletHardwareDetected,
						stylusHardware.wintabInstalled,
						stylusHintTracker.current.penSeen,
					))
			)
				return;
			setStylusHint(kind);
		},
		[stylusHardware],
	);
	useEffect(() => {
		if (!isTauriRuntime()) return;
		let active = true;
		void detectStylusHardware().then((status) => {
			if (!active) return;
			setStylusHardware((current) =>
				current.platform === status.platform &&
				current.tabletHardwareDetected === status.tabletHardwareDetected &&
				current.wintabInstalled === status.wintabInstalled
					? current
					: status,
			);
		});
		return () => {
			active = false;
		};
	}, []);
	const observeStylusStroke = useCallback(
		(pointerType: string) => {
			const settings = useInkStore.getState().stylusSettings;
			const triggered = stylusHintTracker.current.observedStroke(
				pointerType,
				settings.allowMouseAndTouchDraw,
			);
			if (pointerType === "pen") setStylusHint(null);
			else if (triggered) showStylusHint(triggered);
		},
		[showStylusHint, stylusHardware],
	);
	useEffect(() => {
		if (stylusHintTracker.current.mouseStrokes >= 5) showStylusHint("ink-hint");
	}, [showStylusHint, stylusHardware]);
	useEffect(() => {
		if (!layerNotice || useInkStore.getState().layerNotice !== layerNotice)
			return;
		if (layerNotice.recoverable && layerNotice.layerId) {
			const layerName = layerNotice.layerName || "当前图层";
			const locked = Boolean(layerNotice.locked);
			const visible = layerNotice.visible !== false;
			const reason =
				!visible && locked ? "已隐藏并锁定" : locked ? "已锁定" : "已隐藏";
			notify(`「${layerName}」图层${reason}`);
			setBlockedLayerNotice({
				docId: layerNotice.docId ?? null,
				layerId: layerNotice.layerId,
				layerName,
				locked,
				visible,
			});
		} else {
			notify(layerNotice.text);
		}
		useInkStore.setState({ layerNotice: null });
	}, [layerNotice, notify]);
	useEffect(() => {
		if (!blockedLayerNotice) return;
		const currentLayer = layers.find(
			(item) => item.id === blockedLayerNotice.layerId,
		);
		if (currentLayer && isWritableLayer(currentLayer)) {
			setBlockedLayerNotice(null);
			return;
		}
		const timer = window.setTimeout(() => setBlockedLayerNotice(null), 8000);
		return () => window.clearTimeout(timer);
	}, [blockedLayerNotice, layers]);
	const legacyStrokes =
		useInkStore((s) => s.strokesByTarget[targetId]) ?? noStrokes;
	const liveNotes =
		useInkStore((s) => s.notesByTarget[targetId]) ?? emptySelection.notes;
	const liveClips =
		useInkStore((s) => s.clipsByTarget[targetId]) ?? emptySelection.clips;
	const liveDocRefs =
		useInkStore((s) => s.docRefsByTarget[targetId]) ?? noDocRefs;
	const livePageFrames =
		useInkStore((s) => s.pageFramesByTarget[targetId]) ?? noPageFrames;
	const liveImages =
		useInkStore((s) => s.imagesByTarget[targetId]) ?? emptySelection.images;
	const editsBlocked = disabled || readOnly;
	const editsBlockedRef = useRef(editsBlocked);
	editsBlockedRef.current = editsBlocked;
	const snapshotErasePreview = useInkStore((state) =>
		timeMachinePreview?.showDiff
			? state.erasePreviewByTarget[targetId]
			: undefined,
	);
	const hiddenAuthorIds = useInkStore((state) => state.hiddenAuthorIds);
	const highlightedAuthorId = useInkStore((state) => state.highlightedAuthorId);
	const authorVisible = useMemo(
		() => authorFilterHelper(hiddenAuthorIds, layers),
		[hiddenAuthorIds, layers],
	);
	const previewPayload =
		timeMachinePreview && !timeMachinePreview.showDiff
			? timeMachinePreview.snapshot.payload
			: null;
	const snapshotSources = useMemo(
		() => new Map(previewPayload?.childDocs.map((doc) => [doc.id, doc])),
		[previewPayload],
	);
	const notes = previewPayload
		? (previewPayload.notesByTarget[targetId] ?? emptySelection.notes)
		: liveNotes;
	const clips = previewPayload
		? (previewPayload.clipsByTarget[targetId] ?? emptySelection.clips)
		: liveClips;
	const docRefs = previewPayload
		? (previewPayload.docRefsByTarget?.[targetId] ?? noDocRefs)
		: liveDocRefs;
	const pageFrames = previewPayload
		? (previewPayload.pageFramesByTarget?.[targetId] ?? noPageFrames)
		: livePageFrames;
	const images = previewPayload
		? (previewPayload.imagesByTarget[targetId] ?? emptySelection.images)
		: liveImages;
	const linkContext = useSpatialLinkContext();
	const workspaceId = linkContext?.workspaceId;
	const liveRoom = useCallback(() => {
		const room = useCollabStore.getState();
		return workspaceId &&
			room.workspaceId === workspaceId &&
			room.connectionStatus === "connected"
			? getCollabRoomClient()
			: null;
	}, [workspaceId]);
	const cursorRoom = useRef<ReturnType<typeof liveRoom>>(null);
	const sendCursorLeave = useCallback(() => {
		const client = cursorRoom.current;
		cursorRoom.current = null;
		if (client && liveRoom() === client)
			client.sendCursorLeave(
				targetId,
				useInkStore.getState().activeTool || "pen",
				collabPage,
			);
	}, [collabPage, liveRoom, targetId]);
	useEffect(() => {
		if (offscreen) return;
		const onVisibilityChange = () => {
			if (document.visibilityState === "hidden") sendCursorLeave();
		};
		window.addEventListener("blur", sendCursorLeave);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			window.removeEventListener("blur", sendCursorLeave);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			sendCursorLeave();
		};
	}, [offscreen, sendCursorLeave]);
	function sendCursor(point: Point, tool: string, active: boolean): void {
		const client = liveRoom();
		if (!client) return;
		cursorRoom.current = client;
		client.sendCursor({ targetId, ...point, tool, active, page: collabPage });
	}
	const sendLiveInk = useCallback(
		(
			stroke: Stroke,
			phase: "start" | "move" | "end" | "cancel",
			points: readonly StrokePoint[] = [],
		) => {
			const client = liveRoom();
			if (!client) return;
			if (points.length) cursorRoom.current = client;
			const { kind, color, size, opacity } = stroke.brush;
			client.sendStrokeLive({
				strokeId: stroke.id,
				targetId,
				layerId: stroke.layerId,
				phase,
				tool: stroke.shape ? "shape" : kind,
				strokeColor: color,
				size,
				opacity,
				points: points.map(({ x, y, pressure, timestamp }) => ({
					x,
					y,
					p: pressure,
					t: timestamp,
				})),
			});
		},
		[liveRoom, targetId],
	);
	const linkingDraft = useInkStore((s) =>
		!finite && s.linkingDraft?.workspaceId === workspaceId
			? s.linkingDraft
			: null,
	);
	const reboxMode = useInkStore(
		(s) => !finite && s.reboxingLink?.targetId === targetId,
	);
	const pickingLinkTarget = !editsBlocked && Boolean(linkingDraft || reboxMode);
	const targetLinks = useInkStore((s) =>
		linksForTarget(s.spatialLinks, targetId),
	);
	const targetAnchors = useMemo(
		() =>
			getSpatialLinksForTarget(targetLinks, targetId).filter(
				({ link }) => !isDocRefSpatialLink(link),
			),
		[targetLinks, targetId],
	);
	const [linkPick, setLinkPick] = useState<{
		start: Point;
		end: Point;
		pointerId: number;
	} | null>(null);
	useEffect(() => {
		if (!pickingLinkTarget) setLinkPick(null);
	}, [pickingLinkTarget]);
	useEffect(() => {
		if (!reboxMode) return;
		function cancel(event: KeyboardEvent) {
			if (event.key !== "Escape") return;
			event.stopPropagation();
			useInkStore.getState().cancelSpatialLinkRebox();
		}
		window.addEventListener("keydown", cancel, true);
		return () => window.removeEventListener("keydown", cancel, true);
	}, [reboxMode]);
	const root = useRef<HTMLDivElement>(null);
	const objectWorldElements = useRef<NodeListOf<HTMLElement> | null>(null);
	const objectWorldChildCount = useRef(0);
	const refreshObjectWorldElements = useCallback(() => {
		const element = root.current;
		objectWorldChildCount.current = element?.childElementCount ?? 0;
		objectWorldElements.current =
			element?.querySelectorAll<HTMLElement>(".ink-object-world") ?? null;
		return objectWorldElements.current;
	}, []);
	const roomConnectedRef = useRef(false);
	const rootRect = useRef<DOMRect | null>(null);
	const lastPenPointRef = useRef<PointerPosition | null>(null);
	const lastMousePointRef = useRef<PointerPosition | null>(null);
	const paperCanvas = useRef<HTMLCanvasElement>(null);
	const staticCanvases = useRef(new Map<string, HTMLCanvasElement>());
	const tileCachePool = useRef(new Map<string, InkTileCache>());
	const tileCacheCleanups = useRef(new Map<string, () => void>());
	const liveCanvas = useRef<HTMLCanvasElement>(null);
	const committedPixels = useRef(new Map<string, () => void>());
	const [liveLayer] = useState(() => new LiveInkLayer());
	const predicted = useRef<StrokePoint[]>([]);
	const overlayVisible = useRef(false);
	const activeCanvas = useRef<HTMLCanvasElement>(null);
	const selectionCanvas = useRef<HTMLCanvasElement>(null);
	const overlayBackingSizeRef = useRef({ width: 1, height: 1 });
	const selectionProxy = useRef<SelectionProxy | null>(null);
	const [selectionTranslation] = useState(() => new SelectionTranslationRaster());
	const selectionInBase = useRef<string | null>(null);
	const [selectionRasterRevision, setSelectionRasterRevision] = useState(0);
	const nib = useRef<HTMLDivElement>(null);
	const nibLocate = useRef(createNibLocateState());
	const lastNibRippleAt = useRef(Number.NEGATIVE_INFINITY);
	const lastNibSize = useRef(-1);
	const lastNibInk = useRef("");
	const lastNibFillOpacity = useRef("");
	const lastNibVisibleRef = useRef(false);
	const setNibVisible = useCallback((visible: boolean) => {
		if (lastNibVisibleRef.current === visible) return;
		lastNibVisibleRef.current = visible;
		if (nib.current)
			nib.current.style.visibility = visible ? "visible" : "hidden";
		if (root.current) {
			if (visible) root.current.dataset.nibVisible = "true";
			else delete root.current.dataset.nibVisible;
		}
	}, []);
	const sidePill = useRef<HTMLDivElement>(null);
	const snapPill = useRef<HTMLDivElement>(null);
	const snapPillCache = useRef<{
		label: string | undefined;
		message: string;
		hidden: boolean;
		width: number;
		height: number;
		left: string;
		top: string;
		opacity: string;
		uiScale: number;
	}>({
		label: undefined,
		message: "",
		hidden: true,
		width: 0,
		height: 0,
		left: "",
		top: "",
		opacity: "",
		uiScale: themeUiScale,
	});
	const lassoColorsCache = useRef<{
		accent: string;
		accentSoft: string;
	} | null>(null);
	const lastLassoTheme = useRef(`${themeMode}:${themeAccentColor}`);
	useLayoutEffect(() => {
		if (snapPillCache.current.uiScale === themeUiScale) return;
		snapPillCache.current.uiScale = themeUiScale;
		snapPillCache.current.width = 0;
		snapPillCache.current.height = 0;
	}, [themeUiScale]);
	useLayoutEffect(() => {
		const nextTheme = `${themeMode}:${themeAccentColor}`;
		if (lastLassoTheme.current === nextTheme) return;
		lastLassoTheme.current = nextTheme;
		lassoColorsCache.current = null;
	}, [themeMode, themeAccentColor]);
	useLayoutEffect(() => {
		const target = document.documentElement;
		if (!target || typeof MutationObserver === "undefined") return;
		const observer = new MutationObserver((mutations) => {
			lassoColorsCache.current = null;
			if (
				mutations.some(
					(m) =>
						m.attributeName === "style" || m.attributeName === "data-ui-scale",
				)
			) {
				snapPillCache.current.width = 0;
				snapPillCache.current.height = 0;
			}
		});
		observer.observe(target, {
			attributes: true,
			attributeFilter: ["class", "data-theme", "style", "data-ui-scale"],
		});
		return () => observer.disconnect();
	}, []);
	const writingLock = useInkWritingLock();
	const writingStroke = useRef(false);
	const exitWritingLock = useCallback(() => {
		if (!writingStroke.current) return;
		writingStroke.current = false;
		writingLock.exitWritingLock();
	}, [writingLock]);
	const gesture = useRef<Gesture | null>(null);
	const copyAbortRef = useRef<AbortController | null>(null);
	const selectionLift = useRef<SelectionLiftSession | null>(null);
	const selectionLiftRelease = useRef<{ cancel: () => void } | null>(null);
	const cancelSelectionLiftRef = useRef<() => void>(() => {});
	const selectionLiftPointerRef = useRef<(event: PointerEvent) => boolean>(
		() => false,
	);
	const liftGhost = useRef<HTMLDivElement>(null);
	const [liftGhostUrl, setLiftGhostUrl] = useState<string | null>(null);
	const liftGhostUrlRef = useRef<string | null>(null);
	const [selectionLifted, setSelectionLifted] = useState(false);
	useLayoutEffect(() => {
		const session = selectionLift.current;
		if (liftGhostUrl && session && isSelectionLiftCurrent(session)) {
			positionLiftGhost(session.point.x, session.point.y);
		}
	});
	const pointerId = useRef<number | null>(null);
	const activePointerDownButtons = useRef(0);
	const recoverOrphanedPointerRef = useRef<
		(cancel?: boolean, hideNib?: boolean) => void
	>(() => {});
	const activeTouchPoint = useRef<{
		pointerId: number;
		clientX: number;
		clientY: number;
	} | null>(null);
	const lassoOwner = useRef(Symbol(targetId)).current;
	const selectionTracking = useRef<AbortController | null>(null);
	const buttonLassoPreviousIds = useRef<readonly string[] | undefined>(
		undefined,
	);
	const selectionEvent = useRef<(event: Event) => void>(() => {});
	const stopSelectionTracking = useCallback(() => {
		selectionTracking.current?.abort();
		selectionTracking.current = null;
		buttonLassoPreviousIds.current = undefined;
		releaseActiveLasso(lassoOwner);
	}, [lassoOwner]);
	useEffect(() => {
		const onBlur = () => {
			cancelSelectionLiftRef.current();
			if (pointerId.current !== null && gesture.current?.kind !== "select") {
				recoverOrphanedPointerRef.current(false, true);
			}
		};
		const onVisibilityChange = () => {
			if (document.visibilityState !== "visible") onBlur();
		};
		const onWindowPointer = (event: PointerEvent) => {
			if (selectionLiftPointerRef.current(event)) return;
			if (event.type === "pointermove" || event.type === "lostpointercapture")
				return;
			if (
				pointerId.current === null ||
				pointerId.current !== event.pointerId ||
				gesture.current?.kind === "select"
			)
				return;
			if (event.target instanceof Node && root.current?.contains(event.target))
				return;
			recoverOrphanedPointerRef.current(
				event.type === "pointercancel",
				event.type === "pointercancel",
			);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") cancelSelectionLiftRef.current();
		};
		const onPointerDown = (event: PointerEvent) => {
			selectionLiftRelease.current?.cancel();
			selectionLiftRelease.current = null;
			if (
				selectionLift.current?.pointerId === event.pointerId &&
				event.button === 0 &&
				isTrustedSelectionLiftPointer(event)
			)
				cancelSelectionLiftRef.current();
		};
		const pointerEvents = [
			"pointermove",
			"pointerup",
			"pointercancel",
			"lostpointercapture",
		] as const;
		window.addEventListener("blur", onBlur);
		document.addEventListener("visibilitychange", onVisibilityChange);
		window.addEventListener("pointerdown", onPointerDown, true);
		for (const type of pointerEvents)
			window.addEventListener(type, onWindowPointer, true);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("blur", onBlur);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("pointerdown", onPointerDown, true);
			for (const type of pointerEvents)
				window.removeEventListener(type, onWindowPointer, true);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, []);
	useLayoutEffect(
		() => () => {
			copyAbortRef.current?.abort();
			cancelSelectionLiftRef.current();
		},
		[],
	);
	const lastPointer = useRef<Point | null>(null);
	const lastCanvasPointer = useRef<{
		id: number;
		type: string;
		x: number;
		y: number;
		time: number;
		moved: boolean;
		maskId?: string;
	} | null>(null);
	const motion = useRef<PointerMotionSample<PointerEvent> | null>(null);
	const pendingStrokes = useRef<Stroke[]>([]);
	const [chunkLiveInk] = useState(() => new ChunkLiveInkHandoff());
	const chunkRenderer = useRef<ChunkViewportRenderer | null>(null);
	const chunkPresentedBands = useRef(new Set<string>());
	const chunkTransientBands = useRef(new Set<string>());
	const chunkSelectionHandoffs = useRef(new Set<{
		coverage: Array<{ bounds: BBox; layerId: LayerId }>;
		lsn?: number;
		release: () => void;
	}>());
	const selectionRequest = useRef(0);
	useEffect(() => () => { selectionRequest.current++; }, [targetId]);
	const laserTrails = useRef<LaserTrail[]>([]);
	const paintedLive = useRef(false);
	const paintedFeedback = useRef(false);
	const [touches] = useState(() => new TouchNavigation());
	const activeSideButtonRef = useRef<{
		pointerId: number;
		held: HeldStylusButton;
	} | null>(null);
	const holdTimer = useRef(0);
	const activeFrame = useRef(0);
	const staticFrame = useRef(0);
	const repaintStatic = useRef<((camera?: Camera) => void) | undefined>(
		undefined,
	);
	const maskHover = useRef<{ stroke: Stroke; pointerId: number } | null>(null);
	const maskPeeks = useRef(new Map<string, MaskPeek>());
	const maskPeekFrame = useRef(0);
	const repaintMaskPeeks = useRef<(() => void) | undefined>(undefined);
	const animateMaskPeeks = useCallback(() => {
		if (maskPeekFrame.current) return;
		const frame = (now: number) => {
			maskPeekFrame.current = 0;
			let moving = false;
			for (const peek of maskPeeks.current.values()) {
				const progress = Math.min(1, Math.max(0, (now - peek.startedAt) / 150));
				peek.opacity =
					progress === 1
						? peek.target
						: peek.target + (peek.from - peek.target) * (1 - progress) ** 3;
				moving ||= progress < 1;
			}
			repaintMaskPeeks.current?.();
			for (const [id, peek] of maskPeeks.current)
				if (peek.opacity === 1 && peek.target === 1) {
					maskPeeks.current.delete(id);
				}
			if (moving) maskPeekFrame.current = requestAnimationFrame(frame);
		};
		maskPeekFrame.current = requestAnimationFrame(frame);
	}, []);
	const resetMaskHover = useCallback(() => {
		const id = maskHover.current?.stroke.id;
		maskHover.current = null;
		if (root.current) delete root.current.dataset.wheelZone;
		const peek = id && maskPeeks.current.get(id);
		if (!peek || peek.target === 1) return;
		peek.from = peek.opacity;
		peek.startedAt = performance.now();
		peek.target = 1;
		animateMaskPeeks();
	}, [animateMaskPeeks]);
	const cameraFrame = useRef(0);
	const cameraSettleTimer = useRef<number | null>(null);
	const lastZoomReport = useRef(Number.NEGATIVE_INFINITY);
	const reportedZoom = useRef<number | undefined>(undefined);
	const pendingCamera = useRef<{
		camera: Camera;
		originChanged: boolean;
		zoomChanged: boolean;
		userInitiated: boolean;
	} | null>(null);
	const transformFrame = useRef(0);
	const pendingTransform = useRef<SelectionTransform | null>(null);
	const offscreenRef = useRef(offscreen);
	const [origin, setOrigin] = useState<Point>(() => ({
		x: clampCameraCoordinate(initialOrigin?.x ?? 0),
		y: clampCameraCoordinate(initialOrigin?.y ?? 0),
	}));
	const [localZoom, setLocalZoom] = useState(() => clampZoom(zoomProp));
	const zoom = finite ? clampZoom(zoomProp) : localZoom;
	useLayoutEffect(() => {
		if (!finite) setLocalZoom(clampZoom(zoomProp));
	}, [finite, zoomProp]);
	const camera = finite
		? sanitizeCamera({ ...(finiteOrigin ?? { x: 0, y: 0 }), zoom })
		: { ...origin, zoom };
	const liveCamera = useRef<Camera>(camera);
	const pendingOverlayCamera = useCallback(
		() => (pendingCamera.current ? liveCamera.current : undefined),
		[],
	);
	const committedCamera = useRef<Camera>(camera);
	const cancelCameraFrame = useCallback((resetLive = false) => {
		if (cameraFrame.current) {
			cancelAnimationFrame(cameraFrame.current);
			cameraFrame.current = 0;
		}
		if (pendingCamera.current) {
			pendingCamera.current = null;
			if (resetLive) liveCamera.current = committedCamera.current;
		}
		if (cameraSettleTimer.current !== null) {
			clearTimeout(cameraSettleTimer.current);
			cameraSettleTimer.current = null;
		}
	}, []);
	const cancelTransformFrame = useCallback(() => {
		if (transformFrame.current) {
			cancelAnimationFrame(transformFrame.current);
			transformFrame.current = 0;
		}
		pendingTransform.current = null;
	}, []);
	useLayoutEffect(() => {
		offscreenRef.current = offscreen;
		if (!offscreen) return;
		cancelAnimationFrame(staticFrame.current);
		cancelAnimationFrame(activeFrame.current);
		staticFrame.current = 0;
		activeFrame.current = 0;
		cancelCameraFrame(true);
		cancelTransformFrame();
	}, [cancelCameraFrame, cancelTransformFrame, offscreen]);
	const activeDirty = useRef(false);
	const mathRequest = useRef<{
		timer: number;
		controller: AbortController;
		context: MathAnswerContext;
	} | null>(null);
	const [pendingEquals, setPendingEquals] = useState<BBox | null>(null);
	const mathAnswerRef = useRef<MathAnswer | null>(null);
	const [mathAnswer, setMathAnswer] = useState<MathAnswer | null>(null);
	const [editingMath, setEditingMath] = useState(false);
	useLayoutEffect(() => {
		const previous = committedCamera.current;
		const next = { x: camera.x, y: camera.y, zoom };
		committedCamera.current = next;
		if (finite) {
			liveCamera.current = next;
			return;
		}
		const live = liveCamera.current;
		const pending = pendingCamera.current;
		// Controlled zoom and local origin can commit separately from one gesture.
		liveCamera.current = {
			x: pending?.originChanged || camera.x === previous.x ? live.x : camera.x,
			y: pending?.originChanged || camera.y === previous.y ? live.y : camera.y,
			zoom: pending?.zoomChanged || zoom === previous.zoom ? live.zoom : zoom,
		};
	}, [camera.x, camera.y, zoom, finite]);
	const paperRef = useRef(paper);
	paperRef.current = paper;
	const artboardRef = useRef(artboard);
	artboardRef.current = artboard;
	const onZoomChangeRef = useRef(onZoomChange);
	onZoomChangeRef.current = onZoomChange;
	const proxyBlocked = useRef(true);
	const rasterZoom = useRef(zoom);
	const selectionIds = useInkStore(
		(s) => s.selectionByTarget[targetId] ?? noSelectionIds,
	);
	const setSelectionIds = useCallback(
		(
			next: string[] | ((previous: string[]) => string[]),
			options?: SelectionOptions,
		) => {
			selectionRequest.current++;
			const state = useInkStore.getState();
			const ids =
				typeof next === "function"
					? next(state.selectionByTarget[targetId] ?? noSelectionIds)
					: next;
			state.setTargetSelection(targetId, ids, options);
		},
		[targetId],
	);
	const [brushDraft, setBrushDraft] = useState<Partial<BrushPreset> | null>(
		null,
	);
	const [transform, setTransform] = useState<SelectionTransform | null>(null);
	const flushTransformFrame = useCallback(() => {
		if (transformFrame.current) {
			cancelAnimationFrame(transformFrame.current);
			transformFrame.current = 0;
		}
		const pending = pendingTransform.current;
		if (pending) {
			pendingTransform.current = null;
			setTransform(pending);
		}
	}, []);
	const scheduleTransform = useCallback((next: SelectionTransform) => {
		pendingTransform.current = next;
		if (offscreenRef.current || transformFrame.current) return;
		transformFrame.current = requestAnimationFrame(() => {
			transformFrame.current = 0;
			const pending = pendingTransform.current;
			pendingTransform.current = null;
			if (pending && !offscreenRef.current) setTransform(pending);
		});
	}, []);
	const wheelTransform = useRef<WheelTransform | null>(null);
	const [crop, setCrop] = useState<{ image: CanvasImage; region: Crop } | null>(
		null,
	);
	const cropStart = useRef<Point | null>(null);
	const [noteId, setNoteId] = useState<string | null>(null);
	const layerById = useMemo(
		() => new Map(layers.map((layer) => [layer.id, layer])),
		[layers],
	);
	const layerOrderRef = useRef<Map<LayerId, number> | null>(null);
	const layerOrder = useMemo(() => {
		const current = layerOrderRef.current;
		if (
			current?.size === layers.length &&
			layers.every((layer, index) => current.get(layer.id) === index)
		)
			return current;
		const next = new Map(layers.map((layer, index) => [layer.id, index]));
		layerOrderRef.current = next;
		return next;
	}, [layers]);
	const layerOpacityRef = useRef<Map<LayerId, number> | null>(null);
	const layerOpacity = useMemo(() => {
		const current = layerOpacityRef.current;
		if (
			current?.size === layers.length &&
			layers.every((layer) => current.get(layer.id) === layer.opacity)
		)
			return current;
		const next = new Map(layers.map((layer) => [layer.id, layer.opacity]));
		layerOpacityRef.current = next;
		return next;
	}, [layers]);
	const authorOpacity = useCallback(
		(stroke: Stroke) => {
			if (!highlightedAuthorId) return 1;
			const authorId =
				stroke.authorUserId ??
				(stroke.via === "mcp" || stroke.layerId.startsWith("ai-")
					? AI_AUTHOR_KEY
					: null);
			return authorId === highlightedAuthorId ? 1 : 0.14;
		},
		[highlightedAuthorId],
	);
	const fallbackStrokeLayerId = layerOrder.has("tool:gel")
		? "tool:gel"
		: (resolveManualLayer(layers)?.id ?? "tool:gel");
	const resolveLayer = useCallback(
		(stroke: Stroke): LayerId => {
			if (layerOrder.has(stroke.layerId)) return stroke.layerId;
			if (stroke.layerId === "main" || stroke.layerId === "annotation")
				return autoLayerIdForStroke(stroke);
			return fallbackStrokeLayerId;
		},
		[layerOrder, fallbackStrokeLayerId],
	);
	const imageLayer = useCallback(
		(image: { layerId?: LayerId }): LayerId =>
			image.layerId && layerOrder.has(image.layerId)
				? image.layerId
				: "tool:images",
		[layerOrder],
	);
	const noteLayer = useCallback(
		(note: InkSelection["notes"][number]): LayerId =>
			note.layerId && layerOrder.has(note.layerId) ? note.layerId : "tool:text",
		[layerOrder],
	);
	const canEdit = useCallback(
		(id: LayerId) => isWritableLayer(layerById.get(id)),
		[layerById],
	);
	const visibleLayersRef = useRef<Set<LayerId> | null>(null);
	const visibleLayers = useMemo(() => {
		const ids = layers
			.filter((layer) => layer.visible)
			.map((layer) => layer.id);
		const current = visibleLayersRef.current;
		if (current?.size === ids.length && ids.every((id) => current.has(id)))
			return current;
		const next = new Set(ids);
		visibleLayersRef.current = next;
		return next;
	}, [layers]);
	const finiteViewport = finite ? (finiteWindow ?? finiteSize) : undefined;
	const [measuredSize, setMeasuredSize] = useState({ width: 0, height: 0 });
	const { width: viewportWidth, height: viewportHeight } = finiteViewport ?? measuredSize;
	const chunkSnapshot = timeMachinePreview?.snapshot.payload.chunkManifestsByTarget?.[targetId];
	const showChunkSnapshotDiff = timeMachinePreview?.showDiff;
	const snapshotWorkspaceId = timeMachinePreview?.workspaceId;
	const { engine: chunkEngine, strokes: chunkStrokes, previewTransform: previewChunkTransform } = useChunkViewport(
		targetId, camera, viewportWidth, viewportHeight, offscreen || Boolean(chunkSnapshot),
	);
	const chunkSnapshotSource = useMemo(() => chunkSnapshot && snapshotWorkspaceId ? createTimeMachineChunkViewport(chunkSnapshot, {
		workspaceId: snapshotWorkspaceId,
		live: showChunkSnapshotDiff ? chunkEngine : undefined,
		knownLayers: new Set(layerOrder.keys()),
		resolveLayer,
		strokeVisible: authorVisible,
		strokeOpacity: authorOpacity,
		addedColor: DIFF_ADDED_COLOR,
		removedColor: DIFF_REMOVED_COLOR,
	}) : undefined, [authorOpacity, authorVisible, chunkEngine, chunkSnapshot, layerOrder, resolveLayer, showChunkSnapshotDiff, snapshotWorkspaceId]);
	const storedStrokes = chunkEngine ? chunkStrokes : legacyStrokes;
	const sourceStrokes = useMemo(() => {
		if (chunkSnapshot) return noStrokes;
		if (!timeMachinePreview && sync?.state.phase === "CATCHING_UP") {
			const { previousIds } = sync.state;
			return storedStrokes.filter(({ id }) => previousIds.has(id));
		}
		if (!timeMachinePreview) return storedStrokes;
		const saved =
			timeMachinePreview.snapshot.payload.strokesByTarget[targetId] ??
			noStrokes;
		if (!timeMachinePreview.showDiff) return saved;
		// A read-only snapshot can open while an eraser gesture is still ending.
		const live = strokesWithErasePreview(storedStrokes, snapshotErasePreview);
		const { addedIds, removedStrokes } = computeTargetStrokeDiff(live, saved);
		const tint = (stroke: Stroke, color: string, opacity: number): Stroke => ({
			...stroke,
			brush: { ...stroke.brush, color, opacity },
		});
		return [
			...removedStrokes.map((stroke) => tint(stroke, DIFF_REMOVED_COLOR, 0.72)),
			...live.map((stroke) =>
				addedIds.has(stroke.id) ? tint(stroke, DIFF_ADDED_COLOR, 0.45) : stroke,
			),
		];
	}, [chunkSnapshot, snapshotErasePreview, storedStrokes, targetId, timeMachinePreview, sync]);
	const strokes = useMemo(
		() => hiddenAuthorIds.length ? sourceStrokes.filter(authorVisible) : sourceStrokes,
		[sourceStrokes, hiddenAuthorIds, authorVisible],
	);
	const [canvasStrokes] = useState(() => new CanvasStrokeIndex());
	const { index, order } = canvasStrokes;
	useMemo(
		() =>
			canvasStrokes.setSource(
				strokes,
				previewing
					? undefined
					: useInkStore.getState().getPublishedErasePreview(targetId),
				previewLegacyWithV2,
				Boolean(chunkEngine),
			),
		[canvasStrokes, chunkEngine, previewing, previewLegacyWithV2, strokes, targetId],
	);
	const { objects, noteLayers, cardLayers, pdfLayers } = useMemo(() => {
		const noteLayers = new Set<LayerId>();
		const cardLayers = new Set<LayerId>();
		const pdfLayers = new Set<LayerId>();
		const include = (id: LayerId, ids: Set<LayerId>, pdf = false) => {
			if (!visibleLayers.has(id)) return false;
			ids.add(id);
			if (pdf) pdfLayers.add(id);
			return true;
		};
		const objects = {
			strokes: noStrokes,
			notes: notes.filter((note) => include(noteLayer(note), noteLayers)),
			clips: clips.filter((clip) =>
				include(imageLayer(clip), cardLayers, true),
			),
			docRefs: docRefs.filter((card) => include(imageLayer(card), cardLayers)),
			images: images.filter((image) => include(imageLayer(image), cardLayers)),
			pageFrames: pageFrames
				.filter((frame) => {
					const id = imageLayer(frame);
					return (
						(layerOpacity.get(id) ?? 1) > 0 && include(id, cardLayers, true)
					);
				})
				.sort((a, b) => a.z - b.z),
		};
		return { objects, noteLayers, cardLayers, pdfLayers };
	}, [
		visibleLayers,
		imageLayer,
		noteLayer,
		notes,
		clips,
		docRefs,
		images,
		pageFrames,
		layerOpacity,
	]);
	const editableObjects = useMemo(
		() => ({
			notes: objects.notes.filter((note) => canEdit(noteLayer(note))),
			clips: objects.clips.filter((clip) => canEdit(imageLayer(clip))),
			docRefs: objects.docRefs.filter((card) => canEdit(imageLayer(card))),
			images: objects.images.filter((image) => canEdit(imageLayer(image))),
			pageFrames: objects.pageFrames.filter((frame) =>
				canEdit(imageLayer(frame)),
			),
		}),
		[objects, canEdit, imageLayer, noteLayer],
	);
	const [entityIndex] = useState(() => new CanvasEntitySpatialIndex());
	useMemo(() => {
		entityIndex.sync({
			notes: objects.notes,
			images: objects.images,
			clips: objects.clips,
			docRefs: objects.docRefs,
			pageFrames: objects.pageFrames,
			targetAnchors,
		});
	}, [entityIndex, objects, targetAnchors]);
	const noteIds = useStableLayerSet(noteLayers);
	const cardIds = useStableLayerSet(cardLayers);
	const pdfIds = useStableLayerSet(pdfLayers);
	const inkLayerCounts = useRef<{
		strokes: readonly Stroke[];
		resolveLayer: (stroke: Stroke) => LayerId;
		counts: Map<LayerId, number>;
	} | null>(null);
	const objectOnlyLayerIdsRef = useRef<Set<LayerId> | null>(null);
	const objectOnlyLayerIds = useMemo(() => {
		const ids = layers.filter(isObjectOnlyLayer).map((layer) => layer.id);
		const current = objectOnlyLayerIdsRef.current;
		if (current?.size === ids.length && ids.every((id) => current.has(id)))
			return current;
		const next = new Set(ids);
		objectOnlyLayerIdsRef.current = next;
		return next;
	}, [layers]);
	const inkIds = useStableLayerSet(
		useMemo(() => {
			const previous = inkLayerCounts.current;
			const counts =
				previous?.resolveLayer === resolveLayer
					? previous.counts
					: new Map<LayerId, number>();
			const adjust = (stroke: Stroke, amount: number) => {
				const id = resolveLayer(stroke);
				counts.set(id, (counts.get(id) ?? 0) + amount);
			};
			if (previous?.resolveLayer === resolveLayer) {
				const { inserted, removed } = getIncrementalStrokeChanges(
					previous.strokes,
					strokes,
				);
				for (const stroke of removed) adjust(stroke, -1);
				for (const stroke of inserted) adjust(stroke, 1);
			} else {
				for (const stroke of strokes) adjust(stroke, 1);
			}
			inkLayerCounts.current = { strokes, resolveLayer, counts };
			return new Set(
				[...objectOnlyLayerIds].filter((id) => (counts.get(id) ?? 0) > 0),
			);
		}, [strokes, resolveLayer, objectOnlyLayerIds]),
	);
	const stack = useMemo(() => {
		const getTileCache = (id: string) => {
			let cache = tileCachePool.current.get(id);
			if (!cache) {
				cache = new InkTileCache();
				tileCachePool.current.set(id, cache);
			}
			return cache;
		};
		type StackEntry =
			| { id: LayerId; kind: "pdf" | "cards" | "notes" }
			| {
					id: string;
					kind: "ink";
					ids: Set<LayerId>;
					cache: InkTileCache;
					highlighter?: boolean;
					singleLayerId?: LayerId;
			  };
		const raw: StackEntry[] = [];
		let current: Set<LayerId> | undefined;
		for (const id of layerOrder.keys()) {
			const visible = visibleLayers.has(id);
			if (visible && cardIds.has(id)) {
				current = undefined;
				if (pdfIds.has(id)) raw.push({ id, kind: "pdf" });
				raw.push({ id, kind: "cards" });
			}
			if (id === "tool:highlighter") {
				current = undefined;
				raw.push({
					id: `ink:${id}`,
					kind: "ink",
					ids: new Set([id]),
					cache: getTileCache(`ink:${id}`),
					highlighter: true,
				});
			} else if (
				!objectOnlyLayerIds.has(id) ||
				inkIds.has(id) ||
				id === manualLayer
			) {
				if (!current) {
					current = new Set();
					raw.push({
						id: `ink:${id}`,
						kind: "ink",
						ids: current,
						cache: getTileCache(`ink:${id}`),
					});
				}
				current.add(id);
			}
			if (visible && noteIds.has(id)) {
				current = undefined;
				raw.push({ id, kind: "notes" });
			}
		}
		const result: StackEntry[] = [];
		for (const entry of raw) {
			if (entry.kind !== "ink") {
				result.push(entry);
				continue;
			}
			if (entry.ids.size === 1) {
				const singleLayerId = entry.ids.values().next().value!;
				result.push({ ...entry, singleLayerId });
				continue;
			}
			const visibleIds = new Set<LayerId>();
			for (const id of entry.ids) if (visibleLayers.has(id)) visibleIds.add(id);
			if (!visibleIds.size) continue;
			result.push({
				...entry,
				ids: visibleIds,
				singleLayerId:
					visibleIds.size === 1 ? visibleIds.values().next().value : undefined,
			});
		}
		if (!result.some(({ kind }) => kind === "ink")) {
			result.unshift({
				id: "ink:empty",
				kind: "ink",
				ids: new Set(),
				cache: getTileCache("ink:empty"),
			});
		}
		const forcedCards = result.filter(
			({ id, kind }) => pdfIds.has(id) && (kind === "pdf" || kind === "cards"),
		);
		const withoutForcedCards = result.filter(
			({ id, kind }) =>
				!(pdfIds.has(id) && (kind === "pdf" || kind === "cards")),
		);
		const firstInk = withoutForcedCards.findIndex(({ kind }) => kind === "ink");
		withoutForcedCards.splice(firstInk < 0 ? 0 : firstInk, 0, ...forcedCards);
		return withoutForcedCards;
	}, [
		layerOrder,
		visibleLayers,
		cardIds,
		pdfIds,
		noteIds,
		inkIds,
		manualLayer,
		objectOnlyLayerIds,
	]);
	const [eraseSelectionRevision, refreshEraseSelection] = useState(0);
	const selectedIds = useMemo(() => new Set(selectionIds), [selectionIds]);
	const selectedStrokes = useMemo(
		() =>
			selectedIds.size
				? [...selectedIds]
						.flatMap((id) => {
							const stroke = index.get(id);
							return stroke && canEdit(resolveLayer(stroke)) ? [stroke] : [];
						})
						.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
				: noStrokes,
		[
			strokes,
			index,
			order,
			canEdit,
			resolveLayer,
			selectedIds,
			eraseSelectionRevision,
		],
	);
	const selection = useMemo(() => {
		if (!selectionIds.length) return emptySelection;
		const docRefs = editableObjects.docRefs.filter((card) =>
			selectedIds.has(card.id),
		);
		return {
			strokes: selectedStrokes,
			notes: editableObjects.notes.filter((e) => selectedIds.has(e.id)),
			images: editableObjects.images.filter((e) => selectedIds.has(e.id)),
			clips: editableObjects.clips.filter((e) => selectedIds.has(e.id)),
			pageFrames: editableObjects.pageFrames.filter((frame) =>
				selectedIds.has(frame.id),
			),
			...(docRefs.length ? { docRefs } : {}),
		};
	}, [selectedStrokes, editableObjects, selectedIds, selectionIds.length]);
	const movingFrameBounds = useMemo(
		() =>
			selection.pageFrames.map((frame) =>
				computePointsBBox(objectCorners(frame)),
			),
		[selection.pageFrames],
	);
	const snapTargetBounds = useMemo(
		() =>
			movingFrameBounds.length && magneticSnapEnabled
				? [
						...objects.notes,
						...objects.images,
						...objects.clips,
						...objects.docRefs,
						...objects.pageFrames,
					]
						.filter((item) => !selectedIds.has(item.id))
						.map((item) => computePointsBBox(objectCorners(item)))
				: [],
		[magneticSnapEnabled, movingFrameBounds.length, objects, selectedIds],
	);
	const selectedAnchors = useMemo(() => {
		const ids = new Set(selectionIds);
		return targetAnchors.filter((anchor) =>
			ids.has(spatialAnchorSelectionId(anchor)),
		);
	}, [selectionIds, targetAnchors]);
	const box = useMemo(
		() => getSpatialSelectionBounds(selection, selectedAnchors),
		[selection, selectedAnchors],
	);
	const anchorPreview = useMemo(
		() =>
			transform && selectedAnchors.length
				? transformSpatialSelection(selectedAnchors, transform.matrix)
				: undefined,
		[selectedAnchors, transform],
	);
	useLayoutEffect(() => {
		onSpatialAnchorPreview?.(anchorPreview);
	}, [onSpatialAnchorPreview, anchorPreview]);
	const hasSelection = active && Boolean(box) && !editsBlocked && !crop;
	const finiteCanvasCount =
		stack.filter((entry) => entry.kind === "ink").length +
		Number(!!paper) +
		Number(hasSelection) +
		1;
	const [deviceDpr, setDeviceDpr] = useState(
		() => window.devicePixelRatio || 1,
	);
	// InkCanvasTarget is keyed by targetId, so each target starts with a fresh DPR latch.
	const [reduceBackingDpr, setReduceBackingDpr] = useState(false);
	useEffect(() => subscribeCanvasBackingDprPressure(setReduceBackingDpr), []);
	const viewport = useMemo(
		() => ({
			width: viewportWidth,
			height: viewportHeight,
			dpr: canvasBackingDpr(
				viewportWidth,
				viewportHeight,
				deviceDpr,
				finite,
				finiteCanvasCount,
				reduceBackingDpr ? "critical" : "normal",
			),
		}),
		[
			viewportWidth,
			viewportHeight,
			deviceDpr,
			finite,
			finiteCanvasCount,
			reduceBackingDpr,
		],
	);
	const viewportRef = useRef(viewport);
	viewportRef.current = viewport;
	const roundBackingSize = finiteViewport ? Math.ceil : Math.round;
	const backingWidth = roundBackingSize(viewport.width * viewport.dpr);
	const backingHeight = roundBackingSize(viewport.height * viewport.dpr);
	const measureViewport = finiteViewport === undefined;
	const restoreOverlayCanvas = useCallback(
		(canvas: HTMLCanvasElement | null) => {
			const { width, height } = overlayBackingSizeRef.current;
			ensureOverlayCanvasSize(canvas, width, height);
		},
		[],
	);
	overlayBackingSizeRef.current = {
		width: backingWidth,
		height: backingHeight,
	};
	useLayoutEffect(() => {
		if (offscreen) {
			zeroDomCanvas(liveCanvas.current);
			zeroDomCanvas(activeCanvas.current);
			zeroDomCanvas(selectionCanvas.current);
			return;
		}
		if (!gesture.current && !paintedFeedback.current) {
			shrinkIdleOverlayCanvas(liveCanvas.current);
			shrinkIdleOverlayCanvas(activeCanvas.current);
		}
	}, [offscreen]);
	useLayoutEffect(() => {
		onFiniteCanvasCountChange?.(finiteCanvasCount);
	}, [finiteCanvasCount, onFiniteCanvasCountChange]);
	const externalBrushDraft = selectionBrushDraft?.patch ?? null;
	const effectiveBrushDraft = useMemo(
		() =>
			externalBrushDraft || brushDraft
				? { ...externalBrushDraft, ...brushDraft }
				: null,
		[externalBrushDraft, brushDraft],
	);
	const draftedStrokes = useMemo(
		() =>
			effectiveBrushDraft
				? selection.strokes.map((stroke) =>
						applyStrokeBrushPatch(
							stroke,
							effectiveBrushDraft,
							magneticSnapEnabled,
						),
					)
				: selection.strokes,
		[effectiveBrushDraft, magneticSnapEnabled, selection.strokes],
	);
	const rebuildLockedScaleStrokes = Boolean(
		selectionLockStrokeWidth &&
			transform &&
			transform.scale !== null &&
			transform.scale !== 1 &&
			draftedStrokes.length,
	);
	const selectedPreview = useMemo(() => {
		if (!transform) return selection;
		const hasDomObjects = Boolean(
			selection.notes.length ||
				selection.clips.length ||
				selection.docRefs?.length ||
				selection.images.length ||
				selection.pageFrames.length,
		);
		if (!hasDomObjects) return emptySelection;
		return transformSelection(
			{ ...selection, strokes: noStrokes },
			transform.matrix,
		);
	}, [selection, transform]);
	const geometryZoom = zoom >= 0.75 ? 1 : zoom;
	const baseSelectedGeometry = useMemo(() => {
		if (offscreen || !hasSelection || !draftedStrokes.length) return [];
		return draftedStrokes
			.map((stroke) => ({
				stroke,
				bounds: strokeDisplayBounds(stroke, previewLegacyWithV2),
				...(draftedStrokes.length <= LARGE_SELECTION_PROXY_THRESHOLD &&
					(draftedStrokes.length > 1 || stroke.points.length < LONG_SELECTION_STROKE_POINTS)
					? {
							geometry: cachedPreparedGeometry(
								stroke,
								geometryZoom,
								previewLegacyWithV2,
							),
						}
					: {}),
			}))
			.sort(
				(a, b) =>
					(layerOrder.get(resolveLayer(a.stroke)) ?? 0) -
					(layerOrder.get(resolveLayer(b.stroke)) ?? 0),
			);
	}, [
		draftedStrokes,
		geometryZoom,
		hasSelection,
		layerOrder,
		offscreen,
		previewLegacyWithV2,
		resolveLayer,
	]);
	const selectedGeometry = useMemo(() => {
		if (
			!rebuildLockedScaleStrokes ||
			!transform ||
			draftedStrokes.length > LARGE_SELECTION_PROXY_THRESHOLD
		)
			return baseSelectedGeometry;
		const rebuilt = transformSelection(
			{ ...emptySelection, strokes: draftedStrokes },
			transform.matrix,
			{ scaleStrokeWidth: false },
		).strokes;
		return rebuilt
			.map((stroke) => ({
				stroke,
				bounds: strokeBounds(stroke, previewLegacyWithV2),
				geometry: cachedPreparedGeometry(
					stroke,
					geometryZoom,
					previewLegacyWithV2,
				),
			}))
			.sort(
				(a, b) =>
					(layerOrder.get(resolveLayer(a.stroke)) ?? 0) -
					(layerOrder.get(resolveLayer(b.stroke)) ?? 0),
			);
	}, [
		baseSelectedGeometry,
		draftedStrokes,
		geometryZoom,
		layerOrder,
		previewLegacyWithV2,
		rebuildLockedScaleStrokes,
		resolveLayer,
		transform,
	]);
	const selectedStrokeBounds = useMemo(
		() =>
			selectedGeometry.reduce<BBox | null>(
				(acc, item) =>
					acc
						? {
								minX: Math.min(acc.minX, item.bounds.minX),
								minY: Math.min(acc.minY, item.bounds.minY),
								maxX: Math.max(acc.maxX, item.bounds.maxX),
								maxY: Math.max(acc.maxY, item.bounds.maxY),
							}
						: item.bounds,
				null,
			),
		[selectedGeometry],
	);
	const selectionPaintSource = useMemo(() => ({
		selectedGeometry, darkPaper, layerOpacity, authorOpacity, resolveLayer,
	}), [selectedGeometry, darkPaper, layerOpacity, authorOpacity, resolveLayer]);
	useLayoutEffect(() => {
		const surface = root.current;
		if (offscreen || !surface) return;
		const selectionMatrix =
			hasSelection &&
			transform &&
			(!rebuildLockedScaleStrokes ||
				draftedStrokes.length > LARGE_SELECTION_PROXY_THRESHOLD)
				? transform.matrix
				: null;
		const inverse = selectionMatrix && invertMatrix(selectionMatrix);
		const pick = (stroke: Stroke, point: Point, zoom: number) => {
			const layer = resolveLayer(stroke);
			return visibleLayers.has(layer) && (layerOpacity.get(layer) ?? 1) > 0
				? hitInkStrokeColor(stroke, point, zoom)
				: null;
		};
		return registerInkColorSampler(surface, (localPoint) => {
			const camera = committedCamera.current;
			const point = world(localPoint, camera);
			const selectedPoint = inverse ? applyMatrix(point, inverse) : point;
			for (let i = selectedGeometry.length - 1; i >= 0; i--) {
				const color = pick(
					selectedGeometry[i].stroke,
					selectedPoint,
					camera.zoom,
				);
				if (color) return color;
			}

			// The render index already replaces or removes erased strokes, even during a gesture.
			const candidates = index.queryViewport(
				computePointsBBox([point], inkHitRadius(camera.zoom)),
			);
			candidates.sort(
				(a, b) =>
					(layerOrder.get(resolveLayer(b)) ?? -1) -
						(layerOrder.get(resolveLayer(a)) ?? -1) ||
					(order.get(b.id) ?? 0) - (order.get(a.id) ?? 0),
			);
			for (const stroke of candidates) {
				if (hasSelection && selectedIds.has(stroke.id)) continue;
				const color = pick(stroke, point, camera.zoom);
				if (color) return color;
			}
			return null;
		});
	}, [
		draftedStrokes.length,
		hasSelection,
		index,
		layerOpacity,
		layerOrder,
		offscreen,
		order,
		rebuildLockedScaleStrokes,
		resolveLayer,
		selectedGeometry,
		selectedIds,
		transform,
		visibleLayers,
	]);
	const tilesReady = useCallback(() => {
		if (offscreenRef.current || staticFrame.current || !repaintStatic.current)
			return;
		// Worker 回填合并到一次命令式重绘，笔迹与帧通知都不触发 React reconciliation。
		staticFrame.current = requestAnimationFrame(() => {
			staticFrame.current = 0;
			if (!offscreenRef.current) repaintStatic.current?.(liveCamera.current);
		});
	}, []);
	useLayoutEffect(() => {
		const source = chunkSnapshotSource ?? chunkEngine;
		if (!source || offscreen) return;
		const renderer = new ChunkViewportRenderer(source, { onChange: tilesReady });
		chunkRenderer.current = renderer;
		const presented = chunkPresentedBands.current;
		const transient = chunkTransientBands.current;
		for (const id of staticCanvases.current.keys()) transient.add(id);
		return () => {
			chunkRenderer.current = null;
			renderer.dispose();
			presented.clear();
			transient.clear();
		};
	}, [chunkEngine, chunkSnapshotSource, offscreen, tilesReady]);
	useLayoutEffect(() => {
		if (!chunkEngine) return;
		const handoffs = chunkSelectionHandoffs.current;
		return () => {
			for (const handoff of handoffs) handoff.release();
			handoffs.clear();
			chunkLiveInk.clear();
		};
	}, [chunkEngine, chunkLiveInk]);
	useLayoutEffect(() => {
		const activeIds = new Set<string>();
		for (const entry of stack) {
			if (entry.kind !== "ink") continue;
			activeIds.add(entry.id);
			if (!tileCachePool.current.has(entry.id))
				tileCachePool.current.set(entry.id, entry.cache);
			if (!tileCacheCleanups.current.has(entry.id)) {
				tileCacheCleanups.current.set(
					entry.id,
					registerTileCache(entry.cache, tilesReady, offscreenRef.current),
				);
			}
		}
		for (const [id, cleanup] of tileCacheCleanups.current) {
			if (activeIds.has(id)) continue;
			cleanup();
			tileCacheCleanups.current.delete(id);
			tileCachePool.current.delete(id);
		}
		for (const [id, cache] of tileCachePool.current) {
			if (activeIds.has(id)) continue;
			cache.clear();
			tileCachePool.current.delete(id);
		}
	}, [stack, tilesReady]);
	useLayoutEffect(() => {
		for (const entry of stack)
			if (entry.kind === "ink") {
				setTileCacheVisibility(
					entry.cache,
					offscreen ||
						(entry.singleLayerId !== undefined &&
							!visibleLayers.has(entry.singleLayerId)),
				);
			}
	}, [stack, offscreen, visibleLayers]);
	useLayoutEffect(
		() => () => {
			for (const [id, cleanup] of tileCacheCleanups.current) {
				cleanup();
				tileCachePool.current.delete(id);
			}
			tileCacheCleanups.current.clear();
			for (const cache of tileCachePool.current.values()) cache.clear();
			tileCachePool.current.clear();
			zeroDomCanvas(paperCanvas.current);
			for (const canvas of staticCanvases.current.values())
				zeroDomCanvas(canvas);
			zeroDomCanvas(liveCanvas.current);
			liveLayer.clear(liveCanvas.current);
			for (const release of committedPixels.current.values()) release();
			committedPixels.current.clear();
			zeroDomCanvas(activeCanvas.current);
			zeroDomCanvas(selectionCanvas.current);
			selectionTranslation.clear();
			selectionProxy.current = releaseSelectionProxy(selectionProxy.current);
		},
		[selectionTranslation],
	);

	const local = useCallback(
		(e: { clientX: number; clientY: number }): Point => {
			const rect = rootRect.current ?? root.current!.getBoundingClientRect();
			rootRect.current = rect;
			return { x: e.clientX - rect.left, y: e.clientY - rect.top };
		},
		[],
	);

	function trackZoomPointer(
		event: ReactPointerEvent<HTMLDivElement>,
		isHovering = true,
	): void {
		const ref =
			event.pointerType === "pen"
				? lastPenPointRef
				: event.pointerType === "mouse"
					? lastMousePointRef
					: null;
		if (!ref) return;
		if (!isHovering) {
			if (ref.current) ref.current.isHovering = false;
			return;
		}
		if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY))
			return;
		const rect =
			rootRect.current ?? event.currentTarget.getBoundingClientRect();
		const point =
			ref.current ?? (ref.current = { x: 0, y: 0, time: 0, isHovering: false });
		point.x = event.clientX - rect.left;
		point.y = event.clientY - rect.top;
		point.time = event.timeStamp;
		point.isHovering = true;
	}

	const penZoomPoint = useCallback((): PointerPosition | null => {
		const previous = lastPenPointRef.current;
		const global = getLastPointerState()?.lastPenHover;
		if (
			!global ||
			(previous &&
				(previous.time > global.time ||
					(previous.time === global.time && global.isHovering)))
		)
			return previous;
		return {
			...local({ clientX: global.x, clientY: global.y }),
			time: global.time,
			isHovering: global.isHovering,
		};
	}, [local]);

	function getCenter(): Point {
		const rect = rootRect.current ?? root.current!.getBoundingClientRect();
		rootRect.current = rect;
		const left = Math.max(rect.left, 0),
			top = Math.max(rect.top, 0);
		const right = Math.min(rect.right, window.innerWidth),
			bottom = Math.min(rect.bottom, window.innerHeight);
		return world(
			{
				x: right > left ? (left + right) / 2 - rect.left : rect.width / 2,
				y: bottom > top ? (top + bottom) / 2 - rect.top : rect.height / 2,
			},
			liveCamera.current,
		);
	}

	const commitPendingCamera = useCallback(
		(includeLocalState = true) => {
			root.current
				?.querySelector(".collab-overlay[data-panning]")
				?.removeAttribute("data-panning");
			const pending = pendingCamera.current;
			if (!pending) return;
			pendingCamera.current = null;
			const {
				camera: next,
				originChanged,
				zoomChanged,
				userInitiated,
			} = pending;
			if (!finite) {
				if (originChanged) {
					const nextOrigin = { x: next.x, y: next.y };
					if (includeLocalState) setOrigin(nextOrigin);
					onOriginChange?.(nextOrigin);
				}
				if (zoomChanged && includeLocalState) setLocalZoom(next.zoom);
				if (userInitiated) onCameraChange?.(next);
			}
			if (zoomChanged && reportedZoom.current !== next.zoom)
				onZoomChange?.(next.zoom);
			reportedZoom.current = undefined;
		},
		[finite, onCameraChange, onOriginChange, onZoomChange],
	);
	const commitPendingCameraRef = useRef(commitPendingCamera);
	commitPendingCameraRef.current = commitPendingCamera;

	const flushCameraFrame = useCallback((includeLocalState = true) => {
		if (cameraFrame.current) {
			cancelAnimationFrame(cameraFrame.current);
			cameraFrame.current = 0;
		}
		if (cameraSettleTimer.current !== null) {
			clearTimeout(cameraSettleTimer.current);
			cameraSettleTimer.current = null;
		}
		commitPendingCameraRef.current(includeLocalState);
	}, []);

	const [recordInteractionFrame] = useState(() =>
		createSlowInteractionDetector(),
	);
	const updateCamera = useCallback(
		(
			next: Camera,
			userInitiated: boolean,
			minimumZoom = 0.1,
			immediate = false,
		): void => {
			if (userInitiated) {
				if (isPresentationLocked()) return;
				pauseFollowingViewport();
			}
			next = sanitizeCamera(next, minimumZoom);
			if (finite) {
				if (next.zoom !== liveCamera.current.zoom) {
					markCameraActivity();
					onZoomChangeRef.current?.(next.zoom);
				}
				return;
			}
			const previous = liveCamera.current;
			const originChanged = previous.x !== next.x || previous.y !== next.y;
			const zoomChanged = previous.zoom !== next.zoom;
			if (!originChanged && !zoomChanged) return;
			if (!offscreenRef.current) markCameraActivity();
			liveCamera.current = next;
			const pending = pendingCamera.current;
			pendingCamera.current = {
				camera: next,
				originChanged: (pending?.originChanged ?? false) || originChanged,
				zoomChanged: (pending?.zoomChanged ?? false) || zoomChanged,
				userInitiated: (pending?.userInitiated ?? false) || userInitiated,
			};
			if (immediate) {
				flushCameraFrame();
				return;
			}
			if (offscreenRef.current || cameraFrame.current) return;
			const queuedAt = performance.now();
			cameraFrame.current = requestAnimationFrame(() => {
				cameraFrame.current = 0;
				if (offscreenRef.current) return;
				const interactive = pendingCamera.current?.userInitiated;
				const continuous = !proxyBlocked.current;
				if (!continuous) {
					commitPendingCameraRef.current();
					if (interactive)
						recordInteractionFrame("pan", queuedAt, performance.now());
					return;
				}
				const live = liveCamera.current;
				const dpr = viewportRef.current.dpr;
				const paperContext = paperCanvas.current?.getContext("2d");
				if (paperContext) {
					const currentArtboard = artboardRef.current;
					const currentPaper = paperRef.current;
					if (currentArtboard && getArtboardBounds(currentArtboard))
						renderArtboard(
							paperContext,
							currentArtboard,
							live,
							currentPaper,
							dpr,
						);
					else if (currentPaper)
						renderPaper(paperContext, currentPaper, live, dpr);
				}
				let worldElements =
					root.current?.childElementCount === objectWorldChildCount.current
						? objectWorldElements.current
						: refreshObjectWorldElements();
				const worldTransform = `translate(${live.x}px, ${live.y}px) scale(${live.zoom})`;
				for (let i = 0; worldElements && i < worldElements.length; i++) {
					const element = worldElements[i];
					if (!element.isConnected && !root.current?.contains(element)) {
						worldElements = refreshObjectWorldElements();
						i = -1;
						continue;
					}
					element.style.transform = worldTransform;
				}
				if (roomConnectedRef.current) {
					const collab =
						root.current?.querySelector<HTMLElement>(".collab-overlay");
					if (collab) moveCollabOverlay(collab, live, viewportRef.current);
				}
				repaintStatic.current?.(live);
				const now = performance.now();
				if (interactive) recordInteractionFrame("pan", queuedAt, now);
				if (
					pendingCamera.current?.zoomChanged &&
					now - lastZoomReport.current >= 100
				) {
					lastZoomReport.current = now;
					reportedZoom.current = live.zoom;
					onZoomChangeRef.current?.(live.zoom);
				}
				if (cameraSettleTimer.current !== null)
					clearTimeout(cameraSettleTimer.current);
				cameraSettleTimer.current = window.setTimeout(() => {
					cameraSettleTimer.current = null;
					const rasterChanged = rasterZoom.current !== liveCamera.current.zoom;
					rasterZoom.current = liveCamera.current.zoom;
					commitPendingCameraRef.current();
					if (rasterChanged) tilesReady();
				}, 120);
			});
		},
		[
			finite,
			flushCameraFrame,
			recordInteractionFrame,
			refreshObjectWorldElements,
			tilesReady,
		],
	);

	const settleCameraFrame = useCallback(() => {
		const rasterChanged = rasterZoom.current !== liveCamera.current.zoom;
		rasterZoom.current = liveCamera.current.zoom;
		flushCameraFrame();
		if (rasterChanged) tilesReady();
	}, [flushCameraFrame, tilesReady]);

	const cameraMotionUserInitiatedRef = useRef(true);
	const cameraMotionRef = useRef<CameraMotionController | null>(null);
	const panVelocityRef = useRef(createVelocitySampler());
	const updateCameraRef = useRef(updateCamera);
	updateCameraRef.current = updateCamera;
	if (!cameraMotionRef.current) {
		cameraMotionRef.current = createCameraMotionController({
			read: () => liveCamera.current,
			apply: (next) => {
				const previous = liveCamera.current;
				const dpr = viewportRef.current.dpr;
				if (next.zoom === previous.zoom && dpr > 0) {
					const snapped: Camera = {
						x: Math.round(next.x * dpr) / dpr,
						y: Math.round(next.y * dpr) / dpr,
						zoom: next.zoom,
					};
					if (snapped.x !== previous.x || snapped.y !== previous.y) {
						updateCameraRef.current(
							snapped,
							cameraMotionUserInitiatedRef.current,
							0.1,
							false,
						);
					}
					const applied = liveCamera.current;
					const clampedX = Math.abs(applied.x - snapped.x) > 0.5 / dpr;
					const clampedY = Math.abs(applied.y - snapped.y) > 0.5 / dpr;
					return {
						x: clampedX ? applied.x : next.x,
						y: clampedY ? applied.y : next.y,
						zoom: applied.zoom,
					};
				}
				updateCameraRef.current(
					next,
					cameraMotionUserInitiatedRef.current,
					0.1,
					false,
				);
				return liveCamera.current;
			},
		});
	}
	useEffect(() => () => cameraMotionRef.current?.dispose(), []);

	const animateCameraTo = useCallback(
		(next: Camera, userInitiated: boolean): void => {
			if (userInitiated) {
				if (isPresentationLocked()) return;
				pauseFollowingViewport();
			}
			const sanitized = sanitizeCamera(next, 0.1);
			if (finite) {
				if (sanitized.zoom !== liveCamera.current.zoom)
					onZoomChangeRef.current?.(sanitized.zoom);
				return;
			}
			cameraMotionUserInitiatedRef.current = userInitiated;
			cameraMotionRef.current?.animateTo(sanitized, {
				onSettle: settleCameraFrame,
				onCancel: settleCameraFrame,
			});
		},
		[finite, settleCameraFrame],
	);

	const startPanCoast = useCallback((): boolean => {
		if (finite || isPresentationLocked()) return false;
		const { vx, vy } = panVelocityRef.current.velocity(performance.now());
		cameraMotionUserInitiatedRef.current = true;
		return (
			cameraMotionRef.current?.coast(vx, vy, {
				onSettle: settleCameraFrame,
				onCancel: settleCameraFrame,
			}) ?? false
		);
	}, [finite, settleCameraFrame]);

	const roomConnected = useCollabStore(
		(state) =>
			state.workspaceId === workspaceId &&
			state.connectionStatus === "connected",
	);
	useLayoutEffect(() => {
		roomConnectedRef.current = roomConnected;
	}, [roomConnected]);
	proxyBlocked.current =
		finite ||
		hasSelection ||
		Boolean(
			noteId ||
				crop ||
				pickingLinkTarget ||
				gesture.current?.kind === "transform" ||
				gesture.current?.kind === "selection-outside",
		);
	const followCamera = useCollabStore((state) =>
		!finite &&
		state.workspaceId === workspaceId &&
		state.followedViewport?.activeTargetId === targetId
			? state.followedViewport
			: null,
	);
	const measuredViewport = viewport.width > 0 && viewport.height > 0;
	const needsMeasurement = Boolean(
		followCamera?.viewport.visibleWidth &&
			followCamera?.viewport.visibleHeight &&
			!measuredViewport,
	);
	const followTarget =
		followCamera && !offscreen && !needsMeasurement
			? fitCanvasViewport(followCamera.viewport, viewport)
			: null;
	useFollowCamera(
		followTarget ? followCamera?.clientId : undefined,
		followTarget,
		() => liveCamera.current,
		(next) => {
			cameraMotionRef.current?.cancel();
			updateCamera(next, false, Math.min(0.1, followTarget?.zoom ?? 0.1), true);
		},
		() => Boolean(gesture.current),
		false,
		targetId,
	);

	useEffect(() => {
		if (
			!finite &&
			collabFocused &&
			roomConnected &&
			viewport.width > 0 &&
			viewport.height > 0
		) {
			publishRoomViewport(workspaceId, targetId, {
				...canvasViewport(liveCamera.current, viewport),
				paneId,
			});
		}
	}, [
		camera.x,
		camera.y,
		zoom,
		viewport.width,
		viewport.height,
		finite,
		collabFocused,
		roomConnected,
		workspaceId,
		targetId,
		paneId,
	]);

	useEffect(() => {
		if (finite || !workspaceId || !collabFocused) return;
		return registerLiveViewportCapturer(() => {
			const room = useCollabStore.getState();
			if (
				room.workspaceId !== workspaceId ||
				viewport.width <= 0 ||
				viewport.height <= 0
			)
				return null;
			return {
				activeTargetId: targetId,
				viewport: { ...canvasViewport(liveCamera.current, viewport), paneId },
			};
		});
	}, [collabFocused, finite, paneId, targetId, viewport, workspaceId]);

	const focus = searchFocus?.bbox ? searchFocus : undefined;
	const appliedFocus = useRef<number | undefined>(undefined);
	useLayoutEffect(() => {
		const bbox = focus?.bbox;
		if (
			!bbox ||
			!viewport.width ||
			!viewport.height ||
			appliedFocus.current === focus.nonce
		)
			return;
		appliedFocus.current = focus.nonce;
		if (!finite) {
			const { x, y } = center(bbox);
			const z = Math.min(
				liveCamera.current.zoom,
				clampZoom(
					Math.min(
						(viewport.width - 28) / Math.max(1, bbox.maxX - bbox.minX),
						(viewport.height - 28) / Math.max(1, bbox.maxY - bbox.minY),
					),
				),
			);
			animateCameraTo(
				{
					x: viewport.width / 2 - x * z,
					y: viewport.height / 2 - y * z,
					zoom: z,
				},
				false,
			);
		}
	}, [animateCameraTo, finite, focus, viewport.height, viewport.width]);

	const zoomAt = useCallback(
		(p: Point, value: number, dx = 0, dy = 0, immediate = false): void => {
			const old = liveCamera.current;
			const next = clampZoom(value);
			const anchor = world(p, old);
			updateCamera(
				{
					zoom: next,
					x: p.x + dx - anchor.x * next,
					y: p.y + dy - anchor.y * next,
				},
				true,
				0.1,
				immediate,
			);
		},
		[updateCamera],
	);

	function pan(dx: number, dy: number): void {
		if (isPresentationLocked()) return;
		pauseFollowingViewport();
		if (finite) {
			markCameraActivity();
			onPan?.(dx, dy);
		} else {
			const old = liveCamera.current;
			updateCamera({ ...old, x: old.x + dx, y: old.y + dy }, true);
		}
	}

	const fadeRef = useRef<
		| {
				strokes: readonly Stroke[];
				ids: ReadonlySet<string>;
				startedAt: number;
				fade?: { ids: ReadonlySet<string>; bounds: BBox[]; startedAt: number };
		  }
		| undefined
	>(undefined);
	const fade = useMemo(() => {
		if (previewing || sync?.state.phase !== "FADE_IN_NEW") {
			fadeRef.current = undefined;
			return;
		}
		const { newStrokeIds, startedAt } = sync.state;
		const previous = fadeRef.current;
		if (previous?.ids === newStrokeIds && previous.startedAt === startedAt) {
			const change = getRecordedStrokeChanges(previous.strokes, strokes);
			if (
				change &&
				!change.inserted.some(({ id }) => newStrokeIds.has(id)) &&
				!change.removed.some(({ id }) => newStrokeIds.has(id))
			) {
				fadeRef.current = { ...previous, strokes };
				return previous.fade;
			}
		}
		const bounds: BBox[] = [];
		for (const id of newStrokeIds) {
			const stroke = canvasStrokes.getCommitted(id);
			if (stroke) bounds.push(stroke.bbox);
		}
		const next = bounds.length
			? { ids: newStrokeIds, bounds, startedAt }
			: undefined;
		fadeRef.current = { strokes, ids: newStrokeIds, startedAt, fade: next };
		return next;
	}, [canvasStrokes, previewing, strokes, sync]);
	const tileContent = useMemo(
		() => ({
			strokes,
			index,
			order,
			hidden: noHiddenStrokes,
			darkPaper,
			layerOrder,
			layerOpacity,
			strokeOpacity: authorOpacity,
			resolveLayer,
			fade,
			previewLegacyWithV2,
		}),
		[
			strokes,
			index,
			order,
			darkPaper,
			layerOrder,
			layerOpacity,
			authorOpacity,
			resolveLayer,
			fade,
			previewLegacyWithV2,
		],
	);
	const bandContent = useCallback(
		(entry: { ids: Set<LayerId>; singleLayerId?: LayerId }) => ({
			...tileContent,
			layers: entry.ids,
			layerOpacity:
				entry.singleLayerId !== undefined
					? undefined
					: tileContent.layerOpacity,
		}),
		[tileContent],
	);
	const chunkNeedsLayerRouting = useMemo(() => chunkStrokes.some((stroke) =>
		resolveLayer(stroke) !== stroke.layerId), [chunkStrokes, resolveLayer]);
	const canonicalChunkView = Boolean(chunkSnapshotSource) || Boolean(chunkEngine) && !previewing &&
		!chunkNeedsLayerRouting && !hiddenAuthorIds.length && !highlightedAuthorId &&
		sync?.state.phase !== "CATCHING_UP" && !fade;
	const paintWithMaskPeeks = useCallback(
		(ids: ReadonlySet<LayerId>, paint: (peeking: boolean) => void) => {
			const active: ShapeStrokeData[] = [];
			// Scope transient opacity to this pane's main-thread paint, even when panes share stroke objects.
			for (const peek of maskPeeks.current.values()) {
				const shape = peek.stroke.shape;
				if (
					!shape ||
					(peek.opacity === 1 && peek.target === 1) ||
					!ids.has(peek.layer)
				)
					continue;
				setMaskShapePeek(shape, peek.opacity);
				active.push(shape);
			}
			try {
				paint(active.length > 0);
			} finally {
				for (const shape of active) clearMaskShapePeek(shape);
			}
		},
		[],
	);
	const paintForeground = useCallback(
		(live: readonly Stroke[], cameraOverride = liveCamera.current) => {
			const canvas = liveCanvas.current;
			const current = gesture.current;
			if (canvas && live.length) {
				restoreOverlayCanvas(canvas);
			}
			if (canvas && live.length === 1 && !live[0].shape) {
				const stroke = live[0];
				const layer = resolveLayer(stroke);
				const rank = layerOrder.get(layer) ?? -1;
				const isAbove = (id: LayerId) =>
					(layerOrder.get(id) ?? -1) > rank &&
					visibleLayers.has(id) &&
					(layerOpacity.get(id) ?? 1) > 0;
				const final = current?.kind !== "draw" || current.stroke !== stroke;
				const tail = final || stroke.snappedShape ? [] : predicted.current;
				const higherInk = layers.some(
					({ id }) =>
						isAbove(id) && (inkLayerCounts.current?.counts.get(id) ?? 0) > 0,
				);
				const occluded =
					higherInk &&
					index
						.queryViewport(liveLayer.contactBounds(stroke, tail))
						.some((other) => isAbove(resolveLayer(other)));
				if (
					!occluded &&
					liveLayer.paint(
						canvas,
						stroke,
						tail,
						cameraOverride,
						viewport.dpr,
						darkPaper,
						(layerOpacity.get(layer) ?? 1) * authorOpacity(stroke),
						final,
						previewLegacyWithV2,
						final && Boolean(chunkRenderer.current),
					)
				)
					return noStrokes;
			}
			if (current?.kind === "draw" && live.includes(current.stroke))
				liveLayer.clearPixels(canvas);
			else liveLayer.clear(canvas);
			if (!live.length) shrinkIdleOverlayCanvas(canvas);
			return live;
		},
		[
			authorOpacity,
			darkPaper,
			index,
			layerOpacity,
			layerOrder,
			layers,
			liveLayer,
			previewLegacyWithV2,
			resolveLayer,
			restoreOverlayCanvas,
			viewport.dpr,
			visibleLayers,
		],
	);

	const paintChunkCoverage = useCallback(
		(live: readonly Stroke[], camera: Camera) => {
			const chunkBands = new Set<string>();
			const renderer = canonicalChunkView ? chunkRenderer.current : null;
			renderer?.setVisibleLayers(visibleLayers);
			const handoffs = chunkSelectionHandoffs.current;
			const pending = chunkSnapshotSource ? noStrokes : chunkLiveInk.strokes;
			const guard: ChunkTileAcknowledgement[] = [];
			for (const stroke of pending) {
				const lsn = chunkLiveInk.getCommitLsn(stroke);
				guard.push({
					layerId: resolveLayer(stroke), bounds: stroke.bbox,
					lsn: live.length > 1 && !canvasStrokes.getCommitted(stroke.id) ? Infinity : (lsn ?? Infinity),
				});
			}
			for (const handoff of handoffs) {
				for (const item of handoff.coverage) guard.push({ ...item, lsn: handoff.lsn ?? Infinity });
			}
			const erasePreview = renderer && !chunkSnapshotSource && useInkStore.getState().getPublishedErasePreview(targetId);
			if (renderer && !erasePreview) {
				for (const entry of stack) {
					if (entry.kind !== "ink") continue;
					if ([...maskPeeks.current.values()].some(({ layer }) => entry.ids.has(layer))) continue;
					const ctx = staticCanvases.current.get(entry.id)?.getContext("2d");
					if (!ctx) continue;
					if (hasSelection && !handoffs.size && !chunkSnapshotSource) continue;
					const transient = chunkTransientBands.current.has(entry.id);
					const presentWhen = chunkSnapshotSource ? [] : guard.filter(({ layerId }) => entry.ids.has(layerId));
					if (transient && !chunkSnapshotSource) {
						// A transient frame can contain dimmed or edited pixels across the whole band.
						const { width, height } = ctx.canvas;
						const bounds = computePointsBBox([
							world({ x: 0, y: 0 }, camera),
							world({ x: width / viewport.dpr, y: height / viewport.dpr }, camera),
						]);
						for (const layerId of entry.ids) presentWhen.push({ bounds, layerId, lsn: chunkEngine?.currentLsn ?? 0 });
					}
					const presented = renderer.render(ctx, {
						camera,
						dpr: viewport.dpr,
						darkPaper,
						previewLegacyWithV2,
						replaceSurface: transient,
						layers: [...entry.ids].map((id) => ({
							id,
							visible: visibleLayers.has(id) && (layerOpacity.get(id) ?? 1) > 0,
							// Single-layer canvases composite against the DOM paper and object stack.
							opacity: entry.singleLayerId !== undefined ? 1 : (layerOpacity.get(id) ?? 1),
							...(id === "tool:highlighter" && entry.singleLayerId === undefined
								? { blendMode: darkPaper ? "screen" as const : "multiply" as const }
								: {}),
						})),
						presentWhen,
					});
					if (presented) {
						chunkPresentedBands.current.add(entry.id);
						chunkTransientBands.current.delete(entry.id);
					}
					if ((chunkSnapshotSource || !hasSelection) && (presented || (!transient && !handoffs.size))) chunkBands.add(entry.id);
				}
			}
			const acknowledges = (bounds: BBox, layer: LayerId, lsn: number) =>
				!visibleLayers.has(layer) || (layerOpacity.get(layer) ?? 1) === 0 ||
				(Boolean(renderer?.acknowledges(bounds, layer, lsn)) &&
					stack.some((entry) => entry.kind === "ink" && entry.ids.has(layer) && chunkPresentedBands.current.has(entry.id)));
			const cleared = chunkLiveInk.acknowledge((stroke, lsn) => canonicalChunkView
				? (live.length <= 1 || Boolean(canvasStrokes.getCommitted(stroke.id))) &&
					acknowledges(stroke.bbox, resolveLayer(stroke), lsn)
				: Boolean(canvasStrokes.getCommitted(stroke.id)));
			if (cleared) {
				const retained = new Set(chunkLiveInk.strokes);
				live = live.filter((stroke) => !pending.includes(stroke) || retained.has(stroke));
			}
			for (const handoff of handoffs) {
				const { lsn } = handoff;
				if (lsn === undefined || !handoff.coverage.every(({ bounds, layerId }) =>
					canonicalChunkView ? acknowledges(bounds, layerId, lsn) : (chunkEngine?.currentLsn ?? 0) >= lsn)) continue;
				handoff.release();
				handoffs.delete(handoff);
			}
			return { chunkBands, live };
		}, [canonicalChunkView, canvasStrokes, chunkEngine, chunkLiveInk, chunkSnapshotSource, darkPaper,
			hasSelection, layerOpacity, previewLegacyWithV2, resolveLayer, stack, targetId, viewport.dpr, visibleLayers],
	);

	const paintStatic = useCallback(
		(
			live: readonly Stroke[],
			maskOnly = false,
			cameraOverride = liveCamera.current,
		) => {
			if (offscreenRef.current) return;
			const chunk = (chunkEngine || chunkSnapshotSource) && !maskOnly ? paintChunkCoverage(live, cameraOverride) : undefined;
			live = chunk?.live ?? live;
			const overlay = paintForeground(live, cameraOverride);
			const hiddenPending = chunkEngine ? new Set(chunkLiveInk.strokes.map(({ id }) => id)) : noHiddenStrokes;
			const current = gesture.current;
			const liveStroke = current?.kind === "draw" ? current.stroke : undefined;
			for (const entry of stack) {
				if (entry.kind !== "ink") continue;
				if (
					entry.singleLayerId !== undefined &&
					!visibleLayers.has(entry.singleLayerId)
				)
					continue;
				const ctx = staticCanvases.current.get(entry.id)?.getContext("2d");
				if (!ctx) continue;
				const affected = [...maskPeeks.current.values()].filter(({ layer }) =>
					entry.ids.has(layer),
				);
				if (maskOnly && !affected.length) continue;
				const bandOverlay = overlay.filter((stroke) => entry.ids.has(resolveLayer(stroke)));
				if (chunk?.chunkBands.has(entry.id) && !bandOverlay.length) continue;
				if (chunkEngine) {
					if (chunkPresentedBands.current.delete(entry.id)) entry.cache.adoptExternalPresentation();
					chunkTransientBands.current.add(entry.id);
				}
				const content = chunkEngine ? { ...bandContent(entry), hidden: hiddenPending.size ? hiddenPending : noHiddenStrokes } : undefined;
				if (content) entry.cache.setContent(content);
				const invalidate = affected.filter(
					({ invalidateTiles }) => invalidateTiles,
				);
				if (invalidate.length) {
					// Worker bitmaps cannot represent ephemeral mask opacity. Evict just the affected tiles.
					entry.cache.setContent(content ?? bandContent(entry), {
						removed: [],
						inserted: invalidate.map(({ stroke }) => stroke),
					});
					for (const peek of invalidate) peek.invalidateTiles = false;
				}
				paintWithMaskPeeks(entry.ids, (peeking) => {
					entry.cache.paint(
						ctx,
						cameraOverride,
						viewport.dpr,
						peeking ? -1 : rasterZoom.current,
						tilesReady,
						bandOverlay,
						hasSelection && !selectionInBase.current ? selectedIds : undefined,
						liveStroke,
						[
							...affected.map(({ stroke }) => stroke.bbox),
							...(tileContent.fade?.bounds ?? []),
						],
						chunkEngine ? noHiddenStrokes : undefined,
						liveLayer,
					);
				});
			}
			if (!maskOnly) {
				for (const [id, release] of committedPixels.current) {
					if (hiddenPending.has(id)) continue;
					release();
					committedPixels.current.delete(id);
				}
				paintedLive.current = live.length > 0;
				overlayVisible.current = overlay.length > 0;
			}
		},
		[
			chunkEngine,
			chunkLiveInk,
			chunkSnapshotSource,
			paintChunkCoverage,
			viewport.dpr,
			stack,
			tilesReady,
			hasSelection,
			selectedIds,
			resolveLayer,
			tileContent,
			bandContent,
			visibleLayers,
			paintWithMaskPeeks,
			paintForeground,
			liveLayer,
		],
	);

	const paintLive = useCallback(
		(live: readonly Stroke[]) => {
			if (offscreenRef.current) return;
			const overlay = paintForeground(live);
			paintedLive.current = live.length > 0;
			if (!overlay.length && !overlayVisible.current) return;
			if (chunkRenderer.current) {
				paintStatic(live);
				return;
			}
			overlayVisible.current = overlay.length > 0;
			const current = gesture.current;
			const liveStroke = current?.kind === "draw" ? current.stroke : undefined;
			for (const entry of stack) {
				if (entry.kind !== "ink") continue;
				if (
					entry.singleLayerId !== undefined &&
					!visibleLayers.has(entry.singleLayerId)
				)
					continue;
				const ctx = staticCanvases.current.get(entry.id)?.getContext("2d");
				if (!ctx) continue;
				if (maskPeeks.current.size)
					paintWithMaskPeeks(entry.ids, () =>
						entry.cache.paintOverlay(ctx, overlay, liveStroke, liveLayer),
					);
				else entry.cache.paintOverlay(ctx, overlay, liveStroke, liveLayer);
			}
		},
		[stack, visibleLayers, paintWithMaskPeeks, paintForeground, paintStatic, liveLayer],
	);

	const paintSelection = useCallback(() => {
		const hasSelectedInk = hasSelection && selectedGeometry.length > 0;
		const wasInBase = selectionInBase.current;
		selectionInBase.current = null;
		if (!hasSelectedInk || offscreen) {
			selectionTranslation.clear();
			selectionProxy.current = releaseSelectionProxy(selectionProxy.current);
		}
		if (offscreen) {
			zeroDomCanvas(selectionCanvas.current);
			return;
		}
		if (!hasSelectedInk) {
			shrinkIdleOverlayCanvas(selectionCanvas.current);
			return;
		}
		const ctx = selectionCanvas.current?.getContext("2d");
		if (!ctx) return;
		const live = liveCamera.current;
		const { x, y, zoom: z } = live;
		const { width, height, dpr } = viewport;
		const worldVisible: BBox = {
			minX: -x / z,
			minY: -y / z,
			maxX: (width - x) / z,
			maxY: (height - y) / z,
		};
		const drawSelectedInk = (target: CanvasRenderingContext2D, cull: BBox | null) => {
			for (const { stroke, bounds, geometry } of selectedGeometry) {
				if (cull && !boxesIntersect(bounds, cull)) continue;
				const shape = stroke.shape;
				const peek = shape && maskPeeks.current.get(stroke.id);
				if (shape && peek) setMaskShapePeek(shape, peek.opacity);
				try {
					const alpha = fade?.ids.has(stroke.id)
						? strokeFadeOpacity(fade.startedAt, performance.now())
						: 1;
					drawStroke(
						target,
						stroke,
						darkPaper,
						true,
						geometry ?? cachedPreparedGeometry(stroke, geometryZoom, previewLegacyWithV2),
						alpha * (layerOpacity.get(resolveLayer(stroke)) ?? 1) * authorOpacity(stroke),
					);
				} finally {
					if (shape && peek) clearMaskShapePeek(shape);
				}
			}
		};
		const stroke = draftedStrokes.length === 1 ? draftedStrokes[0] : undefined;
		if (stroke && stroke.points.length >= LONG_SELECTION_STROKE_POINTS && !stroke.shape &&
			!stroke.snappedShape && !stroke.rulerSnap && stroke.brush.kind !== "neon" && selectedStrokeBounds && !fade) {
			const backing = overlayBackingSizeRef.current;
			selectionProxy.current = releaseSelectionProxy(selectionProxy.current);
			const result = selectionTranslation.paint(ctx, selectionPaintSource, stroke.id, selectedStrokeBounds,
				{ camera: live, dpr, ...backing, matrix: transform?.matrix }, drawSelectedInk,
				!effectiveBrushDraft && geometryZoom >= 0.25 && shouldUseInkEngineV2(stroke, previewLegacyWithV2)
					? {
						request: (spec) => rasterizeInkTileIncrementally({
							strokes: [stroke],
							tile: { ...spec, darkPaper, zoom: geometryZoom, previewLegacyWithV2,
								opacities: [(layerOpacity.get(resolveLayer(stroke)) ?? 1) * authorOpacity(stroke)] },
						}),
						ready: () => setSelectionRasterRevision((revision) => revision + 1),
					}
					: undefined);
			if (result === "pending-in-base") selectionInBase.current = stroke.id;
			if (result !== "unsupported") {
				if (wasInBase && !selectionInBase.current) repaintStatic.current?.();
				return;
			}
		} else selectionTranslation.clear();
		restoreOverlayCanvas(ctx.canvas);
		ctx.resetTransform();
		ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
		ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
		let cullBounds: BBox | null = worldVisible;
		const largeTransform = shouldUseSelectionProxy(
			draftedStrokes.length,
			Boolean(transform),
		);
		if (largeTransform) {
			const spec = computeSelectionProxySpec(
				selectedStrokeBounds,
				worldVisible,
				z,
				dpr,
			);
			const bounds = spec?.bounds;
			const hasDynamicOverlay = Boolean(fade || maskPeeks.current.size);
			const key = `${draftedStrokes.length}:${darkPaper}:${previewLegacyWithV2}:${viewport.dpr}:${width}:${height}:${z}:${bounds?.minX}:${bounds?.minY}:${bounds?.maxX}:${bounds?.maxY}`;
			const cached = selectionProxy.current;
			const cacheHit =
				!hasDynamicOverlay &&
				cached &&
				cached.key === key &&
				cached.source === draftedStrokes &&
				cached.layerOpacity === layerOpacity &&
				cached.authorOpacity === authorOpacity &&
				cached.fade === fade;
			if (spec && !cacheHit) {
				const proxy = rasterizeSelectionProxy(
					spec,
					selectedGeometry,
					(proxyCtx, item) => {
						const stroke = item.stroke;
						const shape = stroke.shape;
						const peek = shape && maskPeeks.current.get(stroke.id);
						if (shape && peek) setMaskShapePeek(shape, peek.opacity);
						try {
							const alpha = fade?.ids.has(stroke.id)
								? strokeFadeOpacity(fade.startedAt, performance.now())
								: 1;
							drawStroke(
								proxyCtx,
								stroke,
								darkPaper,
								true,
								cachedPreparedGeometry(
									stroke,
									geometryZoom,
									previewLegacyWithV2,
								),
								(layerOpacity.get(resolveLayer(stroke)) ?? 1) *
									authorOpacity(stroke) *
									alpha,
							);
						} finally {
							if (shape && peek) clearMaskShapePeek(shape);
						}
					},
				);
				if (proxy) {
					releaseSelectionProxy(selectionProxy.current);
					selectionProxy.current = {
						...proxy,
						key,
						source: draftedStrokes,
						layerOpacity,
						authorOpacity,
						fade,
					};
				}
			}
		} else if (selectionProxy.current) {
			selectionProxy.current = releaseSelectionProxy(selectionProxy.current);
		}
		if (
			transform &&
			(!rebuildLockedScaleStrokes ||
				draftedStrokes.length > LARGE_SELECTION_PROXY_THRESHOLD)
		) {
			const m = transform.matrix;
			ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
			const inv = invertMatrix(m);
			cullBounds = inv
				? computePointsBBox(
						boxCorners(worldVisible).map((p) => applyMatrix(p, inv)),
					)
				: null;
		}
		if (largeTransform && selectionProxy.current) {
			drawSelectionProxy(ctx, selectionProxy.current);
			if (wasInBase) repaintStatic.current?.();
			return;
		}
		drawSelectedInk(ctx, cullBounds);
		if (wasInBase) repaintStatic.current?.();
	}, [
		hasSelection,
		camera.x,
		camera.y,
		zoom,
		viewport,
		selectedGeometry,
		selectedStrokeBounds,
		selectionPaintSource,
		selectionTranslation,
		effectiveBrushDraft,
		draftedStrokes,
		transform,
		rebuildLockedScaleStrokes,
		darkPaper,
		layerOpacity,
		authorOpacity,
		offscreen,
		resolveLayer,
		fade,
		geometryZoom,
		previewLegacyWithV2,
		restoreOverlayCanvas,
	]);
	useLayoutEffect(paintSelection, [paintSelection, selectionRasterRevision]);
	useLayoutEffect(() => {
		if (!fade || offscreen) return;
		let frame = requestAnimationFrame(repaint);
		function repaint() {
			repaintStatic.current?.();
			if (hasSelection) paintSelection();
			if (fade && strokeFadeOpacity(fade.startedAt, performance.now()) < 1)
				frame = requestAnimationFrame(repaint);
		}
		return () => cancelAnimationFrame(frame);
	}, [fade, hasSelection, offscreen, paintSelection]);

	const paintActive = useCallback(
		(now = performance.now()) => {
			if (offscreenRef.current) return;
			const canvas = activeCanvas.current;
			const current = gesture.current;
			const highlighting = current
				? current.kind === "draw" && current.stroke.brush.kind === "highlighter"
				: tool === "highlighter";
			if (canvas)
				canvas.style.mixBlendMode =
					highlighting && !laserTrails.current.length
						? darkPaper
							? "screen"
							: "multiply"
						: "";
			const snapped = current?.kind === "draw" ? current.snapped : undefined;
			const magnetic =
				current?.kind === "draw" || current?.kind === "shape"
					? current.magnetic
					: undefined;
			const opacity =
				magnetic?.expiresAt === undefined
					? 1
					: Math.max(
							0,
							Math.min(1, (magnetic.expiresAt - now) / holdGuideFade),
						);
			const feedback =
				magneticSnapEnabled && opacity > 0 ? magnetic : undefined;
			const camera = liveCamera.current;
			const pill = snapPill.current;
			if (pill) {
				const cache = snapPillCache.current;
				const label = feedback?.guide.label;
				const message =
					label ??
					(!magnetic && snapped
						? `已规整 ${shapeNames[snapped.shape.kind]} · 拖动微调`
						: "");
				const hidden = !message;
				if (cache.label !== label) {
					if (label) pill.dataset.snapGuideLabel = label;
					else delete pill.dataset.snapGuideLabel;
					cache.label = label;
				}
				if (cache.hidden !== hidden) {
					pill.hidden = hidden;
					cache.hidden = hidden;
				}
				if (message) {
					const messageChanged = cache.message !== message;
					if (messageChanged) {
						pill.textContent = message;
						cache.message = message;
					}
					const width = viewport.width || canvas?.clientWidth || 0;
					if (messageChanged || cache.width === 0 || cache.height === 0) {
						cache.width = pill.offsetWidth;
						cache.height = pill.offsetHeight;
					}
					const point = screen(feedback?.point ?? snapped!.label, camera);
					const right = point.x + 12;
					const left =
						right + cache.width + 4 <= width
							? right
							: point.x - cache.width - 12;
					const above = point.y - 10;
					const nextLeft = `${Math.max(4, left)}px`;
					const nextTop = `${above >= cache.height + 4 ? above : point.y + cache.height + 10}px`;
					const nextOpacity = String(opacity);
					if (cache.left !== nextLeft) {
						pill.style.left = nextLeft;
						cache.left = nextLeft;
					}
					if (cache.top !== nextTop) {
						pill.style.top = nextTop;
						cache.top = nextTop;
					}
					if (cache.opacity !== nextOpacity) {
						pill.style.opacity = nextOpacity;
						cache.opacity = nextOpacity;
					}
				}
			}
			const answer = mathAnswerRef.current;
			const answerPreview =
				!editingMath && answer?.kind === "resolved"
					? answer.strokes
					: noStrokes;
			const foreground = Boolean(
				current?.kind === "select" ||
					feedback ||
					answerPreview.length ||
					laserTrails.current.length,
			);
			const showShape =
				current?.kind === "shape" &&
				current.distance > 0 &&
				authorVisible(current.stroke);
			const active = foreground || showShape || current?.kind === "draw";
			if (!active) {
				paintedFeedback.current = false;
				shrinkIdleOverlayCanvas(canvas);
				paintLaserTrails(null, laserTrails.current, now, 1);
				return;
			}
			restoreOverlayCanvas(canvas);
			const ctx = canvas?.getContext("2d") ?? null;
			if (!canvas || !ctx) {
				paintLaserTrails(null, laserTrails.current, now, 1);
				return;
			}
			ctx.canvas.style.zIndex = foreground ? "1" : "";
			const hadFeedback = paintedFeedback.current;
			paintedFeedback.current = foreground || showShape;
			if (!hadFeedback && !paintedFeedback.current) return;
			ctx.resetTransform();
			ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
			if (!paintedFeedback.current) return;
			const { x, y, zoom: z } = camera;
			const dpr = viewport.dpr;
			ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
			for (const stroke of answerPreview) {
				if (!authorVisible(stroke)) continue;
				drawStroke(
					ctx,
					stroke,
					darkPaper,
					true,
					undefined,
					0.45 *
						(layerOpacity.get(resolveLayer(stroke)) ?? 1) *
						authorOpacity(stroke),
				);
			}
			if (showShape) {
				drawStroke(
					ctx,
					current.stroke,
					darkPaper,
					false,
					undefined,
					(layerOpacity.get(resolveLayer(current.stroke)) ?? 1) *
						authorOpacity(current.stroke),
				);
			}
			if (feedback) {
				const { start, end, paperAligned } = feedback.guide;
				const length = Math.hypot(end.x - start.x, end.y - start.y);
				if (length > 0) {
					const extend = 14 / (length * z);
					const dx = (end.x - start.x) * extend,
						dy = (end.y - start.y) * extend;
					const pixelNudge = (position: number, origin: number) => {
						const deviceEdge = (position * z + origin - 0.5) * dpr;
						return (Math.round(deviceEdge) - deviceEdge) / (dpr * z);
					};
					const nx =
						!paperAligned && start.x === end.x ? pixelNudge(start.x, x) : 0;
					const ny =
						!paperAligned && start.y === end.y ? pixelNudge(start.y, y) : 0;
					ctx.save();
					ctx.globalAlpha = 0.45 * opacity;
					ctx.lineWidth = 1 / z;
					ctx.strokeStyle = "#2563eb";
					ctx.setLineDash([4 / z, 4 / z]);
					ctx.beginPath();
					ctx.moveTo(start.x - dx + nx, start.y - dy + ny);
					ctx.lineTo(end.x + dx + nx, end.y + dy + ny);
					ctx.stroke();
					ctx.restore();
				}
			}
			paintLaserTrails(ctx, laserTrails.current, now, dpr * z);
			const lift = selectionLift.current;
			if (
				current?.kind === "select" &&
				!(lift?.gesture === current && lift.attempt?.lifting)
			) {
				const points = current.rect
					? boxCorners(
							computePointsBBox([current.points[0], current.points.at(-1)!]),
						)
					: current.points;
				if (!points.length) return;
				let colors = lassoColorsCache.current;
				if (!colors) {
					const style = getComputedStyle(document.documentElement);
					colors = {
						accent: style.getPropertyValue("--accent"),
						accentSoft: style.getPropertyValue("--accent-soft"),
					};
					lassoColorsCache.current = colors;
				}
				ctx.beginPath();
				ctx.moveTo(points[0].x, points[0].y);
				for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
				ctx.closePath();
				ctx.lineWidth = 1 / z;
				ctx.setLineDash([4 / z, 3 / z]);
				ctx.strokeStyle = colors.accent;
				ctx.fillStyle = colors.accentSoft;
				ctx.fill("evenodd");
				ctx.stroke();
				ctx.setLineDash([]);
			}
		},
		[
			authorVisible,
			authorOpacity,
			darkPaper,
			editingMath,
			layerOpacity,
			magneticSnapEnabled,
			resolveLayer,
			restoreOverlayCanvas,
			tool,
			viewport.dpr,
			viewport.width,
		],
	);

	const liveStrokes = useCallback((): Stroke[] => {
		const current = gesture.current;
		const pending = chunkEngine
			? chunkLiveInk.strokes.filter((stroke) => visibleLayers.has(resolveLayer(stroke)) && authorVisible(stroke))
			: hiddenAuthorIds.length ? pendingStrokes.current.filter(authorVisible) : pendingStrokes.current;
		const pointer = lastCanvasPointer.current;
		const pendingMaskTap = pointer?.maskId && !pointer.moved;
		return current?.kind === "draw" &&
			!pendingMaskTap &&
			authorVisible(current.stroke) &&
			canEdit(resolveLayer(current.stroke))
			? [...pending, current.stroke]
			: pending;
	}, [authorVisible, canEdit, chunkEngine, chunkLiveInk, hiddenAuthorIds, resolveLayer, visibleLayers]);

	const renderActive = useCallback(() => {
		if (offscreenRef.current) return;
		activeDirty.current = true;
		if (activeFrame.current) return;
		let queuedAt = performance.now();
		const frame = (now: number) => {
			activeFrame.current = 0;
			if (offscreenRef.current) return;
			const drawStartedAt =
				import.meta.env.VITE_INKOS_DIAGNOSTICS === "1" ? performance.now() : 0;
			if (activeDirty.current) {
				activeDirty.current = false;
				const live = liveStrokes();
				if (live.length || paintedLive.current) paintLive(live);
			}
			paintActive(now);
			const current = gesture.current;
			if (
				current?.kind === "draw" ||
				current?.kind === "shape" ||
				current?.kind === "erase"
			) {
				recordInteractionFrame("write", queuedAt, performance.now());
			}
			if (import.meta.env.VITE_INKOS_DIAGNOSTICS === "1")
				recordInkDiagnosticFrame(root.current, now, drawStartedAt);
			if (predicted.current.length) {
				predicted.current = [];
				activeDirty.current = true;
			}
			if (
				activeDirty.current ||
				laserTrails.current.length ||
				(current?.kind === "draw" && (current.magnetic?.expiresAt ?? 0) > now)
			) {
				queuedAt = performance.now();
				activeFrame.current = requestAnimationFrame(frame);
			}
		};
		activeFrame.current = requestAnimationFrame(frame);
	}, [liveStrokes, paintActive, paintLive, recordInteractionFrame]);

	const abortMathRequest = useCallback((clearIndicator = true) => {
		const request = mathRequest.current;
		if (!request) return;
		mathRequest.current = null;
		clearTimeout(request.timer);
		request.controller.abort();
		if (clearIndicator) setPendingEquals(null);
	}, []);

	const dismissMathAnswer = useCallback(() => {
		abortMathRequest();
		if (!mathAnswerRef.current) return;
		mathAnswerRef.current = null;
		setMathAnswer(null);
		setEditingMath(false);
	}, [abortMathRequest]);

	const mathInputIsCurrent = useCallback(
		(input: readonly Stroke[], layerId: LayerId): boolean => {
			const state = useInkStore.getState();
			if (
				!inlineMathEnabled(state.workspaceSettings) ||
				!isWritableLayer(
					selectDocumentLayers(state, docId).find(
						(layer) => layer.id === layerId,
					),
				)
			)
				return false;
			const latest = state.strokesByTarget[targetId] ?? noStrokes;
			// Saving a transcription replaces the stroke objects without changing the handwriting.
			return (
				latest === input ||
				(latest.length === input.length &&
					latest.every(
						(stroke, i) =>
							stroke.id === input[i].id &&
							stroke.points === input[i].points &&
							stroke.snappedShape === input[i].snappedShape,
					))
			);
		},
		[docId, targetId],
	);

	useLayoutEffect(() => {
		const context = mathAnswer ?? mathRequest.current?.context;
		if (
			!active ||
			disabled ||
			!mathEnabled ||
			(context && !mathInputIsCurrent(context.input, context.layerId))
		)
			dismissMathAnswer();
	}, [
		active,
		disabled,
		mathEnabled,
		targetId,
		strokes,
		layers,
		mathAnswer,
		mathInputIsCurrent,
		dismissMathAnswer,
	]);
	useLayoutEffect(() => () => abortMathRequest(false), [abortMathRequest]);

	useLayoutEffect(() => {
		const element = root.current!;
		const updateDpr = () => setDeviceDpr(window.devicePixelRatio || 1);
		if (!measureViewport) {
			window.addEventListener("resize", updateDpr);
			updateDpr();
			return () => window.removeEventListener("resize", updateDpr);
		}
		const resize = () => {
			const { clientWidth: width, clientHeight: height } = element;
			setMeasuredSize((before) =>
				before.width === width && before.height === height
					? before
					: { width, height },
			);
			updateDpr();
		};
		const observer =
			typeof ResizeObserver === "undefined"
				? undefined
				: new ResizeObserver(resize);
		observer?.observe(element);
		window.addEventListener("resize", resize);
		resize();
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", resize);
		};
	}, [measureViewport]);

	useLayoutEffect(() => {
		const element = root.current;
		if (!finite || !element) return;
		rootRect.current = element.getBoundingClientRect();
	}, [
		finite,
		finiteOrigin?.x,
		finiteOrigin?.y,
		finiteWindow?.left,
		finiteWindow?.top,
		viewportWidth,
		viewportHeight,
		zoom,
	]);

	useLayoutEffect(() => {
		const element = root.current;
		if (!element) return;
		const updateRect = () => {
			rootRect.current = element.getBoundingClientRect();
		};
		const observer =
			typeof ResizeObserver === "undefined"
				? undefined
				: new ResizeObserver(updateRect);
		observer?.observe(element);
		window.addEventListener("resize", updateRect);
		window.addEventListener("scroll", updateRect, true);
		element.addEventListener("pointerenter", updateRect);
		updateRect();
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", updateRect);
			window.removeEventListener("scroll", updateRect, true);
			element.removeEventListener("pointerenter", updateRect);
		};
	}, []);

	useLayoutEffect(() => {
		if (offscreen) return;
		const ctx = paperCanvas.current?.getContext("2d");
		if (!ctx) return;
		if (artboard && getArtboardBounds(artboard))
			renderArtboard(ctx, artboard, liveCamera.current, paper, viewport.dpr);
		else if (paper) renderPaper(ctx, paper, liveCamera.current, viewport.dpr);
		else ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
	}, [paper, artboard, camera.x, camera.y, zoom, viewport, offscreen]);

	useLayoutEffect(() => {
		if (chunkEngine) return;
		for (const entry of stack)
			if (entry.kind === "ink") {
				entry.cache.setContent(bandContent(entry));
			}
	}, [stack, bandContent, chunkEngine]);

	useLayoutEffect(() => {
		if (pendingCamera.current) return;
		if (zoom / rasterZoom.current > 2 || rasterZoom.current / zoom > 4)
			rasterZoom.current = zoom;
		if (zoom === rasterZoom.current) return;
		const timer = window.setTimeout(() => {
			if (pendingCamera.current) return;
			rasterZoom.current = liveCamera.current.zoom;
			tilesReady();
		}, 125);
		return () => clearTimeout(timer);
	}, [zoom, tilesReady]);

	useLayoutEffect(() => {
		repaintStatic.current = (nextCamera = liveCamera.current) =>
			paintStatic(liveStrokes(), false, nextCamera);
		return () => {
			repaintStatic.current = undefined;
			cancelAnimationFrame(staticFrame.current);
			staticFrame.current = 0;
		};
	}, [liveStrokes, paintStatic]);

	useLayoutEffect(() => {
		repaintMaskPeeks.current = () => {
			paintStatic(liveStrokes(), true, liveCamera.current);
			if (
				hasSelection &&
				[...maskPeeks.current.keys()].some((id) => selectedIds.has(id))
			)
				paintSelection();
		};
		return () => {
			repaintMaskPeeks.current = undefined;
		};
	}, [hasSelection, liveStrokes, paintSelection, paintStatic, selectedIds]);

	useLayoutEffect(
		() => () => {
			cancelAnimationFrame(maskPeekFrame.current);
			maskPeekFrame.current = 0;
			maskPeeks.current.clear();
			maskHover.current = null;
			if (root.current) delete root.current.dataset.wheelZone;
		},
		[targetId],
	);

	useLayoutEffect(() => {
		// Both canvases update in this layout pass so a released stroke is painted once.
		if (
			!chunkEngine &&
			pendingStrokes.current.length &&
			storedStrokes ===
				(useInkStore.getState().strokesByTarget[targetId] ?? noStrokes)
		) {
			pendingStrokes.current = [];
		}
		if (offscreen) {
			liveLayer.clear(liveCanvas.current);
			for (const release of committedPixels.current.values()) release();
			committedPixels.current.clear();
			zeroDomCanvas(liveCanvas.current);
			zeroDomCanvas(activeCanvas.current);
			zeroDomCanvas(selectionCanvas.current);
			for (const entry of stack) if (entry.kind === "ink") entry.cache.clear();
			return;
		}
		paintStatic(liveStrokes(), false, liveCamera.current);
		cancelAnimationFrame(activeFrame.current);
		activeFrame.current = 0;
		activeDirty.current = false;
		paintActive();
		const current = gesture.current;
		if (
			laserTrails.current.length ||
			(current?.kind === "draw" &&
				(current.magnetic?.expiresAt ?? 0) > performance.now())
		)
			renderActive();
	}, [
		chunkEngine,
		camera.x,
		camera.y,
		zoom,
		viewport,
		storedStrokes,
		strokes,
		index,
		visibleLayers,
		offscreen,
		liveLayer,
		liveStrokes,
		paintStatic,
		paintActive,
		renderActive,
		stack,
		targetId,
	]);

	useLayoutEffect(() => {
		if (previewing) return;
		const state = useInkStore.getState();
		return state.subscribeErasePreview(targetId, (changes) => {
			const sourceIsCurrent =
				Boolean(chunkEngine) ||
				(useInkStore.getState().strokesByTarget[targetId] ?? noStrokes) ===
				storedStrokes;
			// During a concurrent commit, invalidate these tiles now and let layout install the new index.
			const delta = sourceIsCurrent
				? canvasStrokes.applyErasePreview(changes, Boolean(chunkEngine))
				: {
						removed: changes.flatMap(({ removed }) => removed),
						inserted: changes.flatMap(({ inserted }) => inserted),
					};
			if (!delta.removed.length && !delta.inserted.length) return;
			const camera = liveCamera.current;
			const live = paintForeground(liveStrokes(), camera);
			const current = gesture.current;
			const hidden = chunkEngine ? new Set(chunkLiveInk.strokes.map(({ id }) => id)) : noHiddenStrokes;
			for (const entry of stack) {
				if (entry.kind !== "ink") continue;
				const content = bandContent(entry);
				const dirty = entry.cache.setContent(hidden.size ? { ...content, hidden } : content, delta);
				const ctx =
					sourceIsCurrent &&
					(dirty.length || chunkPresentedBands.current.has(entry.id)) &&
					!offscreenRef.current &&
					(entry.singleLayerId === undefined ||
						visibleLayers.has(entry.singleLayerId))
						? staticCanvases.current.get(entry.id)?.getContext("2d")
						: null;
				if (!ctx) continue;
				if (chunkEngine) {
					if (chunkPresentedBands.current.delete(entry.id)) entry.cache.adoptExternalPresentation();
					chunkTransientBands.current.add(entry.id);
				}
				paintWithMaskPeeks(entry.ids, (peeking) => {
					entry.cache.paint(
						ctx,
						camera,
						viewport.dpr,
						peeking ? -1 : rasterZoom.current,
						tilesReady,
						live.filter((stroke) => entry.ids.has(resolveLayer(stroke))),
						hasSelection && !selectionInBase.current ? selectedIds : undefined,
						current?.kind === "draw" ? current.stroke : undefined,
						dirty,
						chunkEngine ? noHiddenStrokes : undefined,
						liveLayer,
					);
				});
			}
			if (
				sourceIsCurrent &&
				(delta.removed.some(({ id }) => selectedIds.has(id)) ||
					delta.inserted.some(({ id }) => selectedIds.has(id)))
			) {
				refreshEraseSelection((revision) => revision + 1);
			}
		});
	}, [
		bandContent,
		canvasStrokes,
		chunkEngine,
		chunkLiveInk,
		hasSelection,
		liveLayer,
		liveStrokes,
		paintForeground,
		paintWithMaskPeeks,
		previewing,
		resolveLayer,
		selectedIds,
		stack,
		storedStrokes,
		targetId,
		tilesReady,
		viewport.dpr,
		visibleLayers,
	]);

	useEffect(() => {
		setBrushDraft(null);
	}, [targetId, active, selectionIds, disabled]);
	const reportedStrokes = useMemo(
		() => (hasSelection ? selection.strokes : noStrokes),
		[hasSelection, selection.strokes],
	);
	useEffect(() => {
		reportSelection(targetId, reportedStrokes);
	}, [reportSelection, targetId, reportedStrokes]);
	useEffect(
		() => () => reportSelection(targetId, []),
		[reportSelection, targetId],
	);
	useEffect(() => {
		if (crop && !canEdit(imageLayer(crop.image))) setCrop(null);
		if (noteId && !editableObjects.notes.some((note) => note.id === noteId))
			setNoteId(null);
	}, [crop, noteId, canEdit, imageLayer, editableObjects]);

	useLayoutEffect(() => {
		paintActive();
	}, [paintActive, mathAnswer]);
	useLayoutEffect(
		() => () => {
			clearTimeout(holdTimer.current);
			releasePen.current?.();
			releasePen.current = undefined;
			cancelAnimationFrame(activeFrame.current);
			flushCameraFrame(false);
			cancelTransformFrame();
			exitWritingLock();
			if (gesture.current?.kind === "draw" || gesture.current?.kind === "shape")
				setWriting(false);
			if (gesture.current?.kind === "draw" || gesture.current?.kind === "shape")
				sendLiveInk(gesture.current.stroke, "cancel");
			if (gesture.current?.kind === "erase")
				useInkStore.getState().cancelEraseSession(targetId);
			stopSelectionTracking();
		},
		[
			cancelTransformFrame,
			exitWritingLock,
			flushCameraFrame,
			sendLiveInk,
			setWriting,
			stopSelectionTracking,
			targetId,
		],
	);
	useLayoutEffect(() => {
		if (editsBlocked || offscreen) exitWritingLock();
	}, [editsBlocked, exitWritingLock, offscreen]);
	useLayoutEffect(() => {
		if (!readOnly) return;
		const current = gesture.current;
		if (current?.kind === "draw" || current?.kind === "shape")
			sendLiveInk(current.stroke, "cancel");
		if (current?.kind === "erase")
			useInkStore.getState().cancelEraseSession(targetId);
		if (current && current.kind !== "pan") {
			releasePen.current?.();
			releasePen.current = undefined;
			gesture.current = null;
			pointerId.current = null;
			clearTimeout(holdTimer.current);
			setWriting(false);
			stopSelectionTracking();
			renderActive();
		}
		if (selectionIds.length) setSelectionIds([], { recordHistory: false });
		cancelTransformFrame();
		setTransform(null);
		setCrop(null);
		setNoteId(null);
		dismissMathAnswer();
		activeSideButtonRef.current = null;
		setNibVisible(false);
		if (sidePill.current) sidePill.current.hidden = true;
	}, [
		readOnly,
		cancelTransformFrame,
		dismissMathAnswer,
		renderActive,
		selectionIds.length,
		sendLiveInk,
		setSelectionIds,
		setWriting,
		stopSelectionTracking,
		targetId,
		setNibVisible,
	]);
	const protectChunkSelection = useCallback((ids: readonly string[], matrix: Matrix, scaleStrokeWidth: boolean) => {
		const engine = getChunkStoreEngineForTarget(targetId);
		if (!engine) return;
		const old = ids.flatMap((id) => {
			const stroke = index.get(id);
			return stroke ? [stroke] : [];
		});
		const next = old.map((stroke) => transformSelectionStroke(stroke, matrix, { scaleStrokeWidth }));
		const coverage = [...old, ...next].map((stroke) => ({
			bounds: strokeDisplayBounds(stroke, previewLegacyWithV2),
			layerId: resolveLayer(stroke),
		}));
		const unpinChunks = engine.pinSelectionChunks(old, next);
		const unpinTiles = chunkRenderer.current?.pinCoverage(coverage);
		const handoffs = chunkSelectionHandoffs.current;
		const handoff = { coverage, lsn: undefined as number | undefined, release: () => {
			unpinTiles?.();
			unpinChunks();
		} };
		handoffs.add(handoff);
		const finishPreview = previewChunkTransform(ids, matrix, scaleStrokeWidth);
		return (lsn: number | undefined) => {
			finishPreview?.(lsn);
			if (!handoffs.has(handoff)) return;
			if (lsn === undefined) {
				handoff.release();
				handoffs.delete(handoff);
			} else handoff.lsn = lsn;
			tilesReady();
		};
	}, [index, previewChunkTransform, previewLegacyWithV2, resolveLayer, targetId, tilesReady]);

	const commitTransform = useCallback(
		(ids: readonly string[], next: SelectionTransform) => {
			if (editsBlockedRef.current) return;
			selectionProxy.current = releaseSelectionProxy(selectionProxy.current);
			const matrix = next.matrix;
			if (
				matrix.a === 1 &&
				matrix.b === 0 &&
				matrix.c === 0 &&
				matrix.d === 1 &&
				matrix.e === 0 &&
				matrix.f === 0
			)
				return;
			const state = useInkStore.getState();
			const scaleStrokeWidth = !state.selectionLockStrokeWidth && next.scale !== null && next.scale !== 1;
			const chunk = getChunkStoreEngineForTarget(targetId);
			const onCommit = chunk ? protectChunkSelection(ids, matrix, scaleStrokeWidth) : undefined;
			state.transformSelection(
				targetId,
				transformSelection(readSelection(targetId, ids), matrix, { scaleStrokeWidth }),
				transformSpatialSelection(readSelectedAnchors(targetId, ids), matrix),
				chunk ? { ids, matrix, scaleStrokeWidth, onCommit } : undefined,
			);
		},
		[protectChunkSelection, targetId],
	);

	const flushWheelTransform = useCallback(
		function flush(resetPreview = true) {
			endSelectionWheelEdit(flush);
			if (resetPreview) flushTransformFrame();
			else cancelTransformFrame();
			const burst = wheelTransform.current;
			if (!burst) return;
			wheelTransform.current = null;
			clearTimeout(burst.timer);
			commitTransform(burst.selectionIds, burst.preview);
			if (resetPreview) setTransform(null);
		},
		[cancelTransformFrame, commitTransform, flushTransformFrame],
	);

	useLayoutEffect(
		() => () => flushWheelTransform(false),
		[flushWheelTransform],
	);
	useLayoutEffect(() => {
		flushWheelTransform();
	}, [flushWheelTransform, hasSelection, selectionIds, tool]);

	useEffect(() => {
		if (!hasSelection) return;
		const pointerDown = () => flushWheelTransform();
		const keyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.isComposing) {
				if (
					event.target instanceof Element &&
					event.target.closest(
						'.lg-select-trigger[aria-expanded="true"], .lg-select-menu',
					)
				)
					return;
				flushWheelTransform();
				const current = gesture.current;
				if (
					current?.kind === "transform" ||
					current?.kind === "selection-outside"
				) {
					gesture.current = null;
					pointerId.current = null;
					cancelTransformFrame();
					setTransform(null);
				}
				setSelectionIds([]);
			} else if (
				(event.ctrlKey || event.metaKey) &&
				!isEditing(event.target) &&
				["z", "y"].includes(event.key.toLowerCase())
			) {
				flushWheelTransform();
			}
		};
		window.addEventListener("pointerdown", pointerDown, true);
		window.addEventListener("keydown", keyDown, true);
		return () => {
			window.removeEventListener("pointerdown", pointerDown, true);
			window.removeEventListener("keydown", keyDown, true);
		};
	}, [
		hasSelection,
		cancelTransformFrame,
		flushWheelTransform,
		setSelectionIds,
	]);

	useLayoutEffect(() => {
		resetMaskHover();
	}, [
		camera.x,
		camera.y,
		zoom,
		crop,
		editsBlocked,
		layers,
		offscreen,
		pickingLinkTarget,
		resetMaskHover,
		strokes,
		tool,
	]);
	useLayoutEffect(() => {
		flushCameraFrame();
	}, [finite, flushCameraFrame, tool]);

	useLayoutEffect(() => {
		if (disabled) return;
		const element = root.current!;
		const handleWheel = (event: Event, input: WheelInput) => {
			if (
				!(event.target instanceof Element) ||
				event.target.closest(".ink-canvas") !== element
			)
				return;
			const hover = maskHover.current;
			const shape = hover?.stroke.shape;
			if (
				hover &&
				shape &&
				!gesture.current &&
				!offscreenRef.current &&
				!editsBlockedRef.current &&
				(event.target === element ||
					event.target.matches(".ink-selection-interior"))
			) {
				event.preventDefault();
				event.stopPropagation();
				const delta = normalizeWheelDelta(
					input.deltaY || input.deltaX,
					input.deltaMode,
				);
				if (!Number.isFinite(delta) || !delta) return;
				const existing = maskPeeks.current.get(hover.stroke.id);
				const opacity = Math.max(
					maskPeekMinOpacity,
					Math.min(1, (existing?.target ?? 1) - delta / 300),
				);
				if (opacity !== (existing?.target ?? 1)) {
					const from = existing?.opacity ?? 1;
					maskPeeks.current.set(hover.stroke.id, {
						stroke: hover.stroke,
						layer: resolveLayer(hover.stroke),
						opacity: from,
						from,
						target: opacity,
						startedAt: performance.now(),
						invalidateTiles:
							existing?.stroke.shape === shape
								? existing.invalidateTiles
								: true,
					});
					animateMaskPeeks();
				}
				return;
			}
			if (event.target.closest(selectionWheelExclusions)) return;
			const dy = normalizeWheelDelta(input.deltaY, input.deltaMode);
			if (hasSelection && box) {
				pulseGlassMotion();
				event.preventDefault();
				event.stopPropagation();
				if (!Number.isFinite(dy) || !dy || gesture.current || touches.size)
					return;
				let burst = wheelTransform.current;
				if (!burst) {
					beginSelectionWheelEdit(flushWheelTransform);
					const pivot = center(
						(chunkEngine ? box : getSpatialSelectionBounds(
							readSelection(targetId, selectionIds),
							readSelectedAnchors(targetId, selectionIds),
						)) ?? box,
					);
					burst = {
						selectionIds,
						pivot,
						scale: 1,
						radians: 0,
						preview: initialTransform,
					};
				}
				const rotation = input.shiftKey || input.altKey;
				if (rotation) {
					const next = burst.radians - (dy * Math.PI) / 3600;
					burst.radians = Math.atan2(Math.sin(next), Math.cos(next));
				} else {
					burst.scale = Math.min(
						10,
						Math.max(
							0.1,
							burst.scale * computeWheelZoomScale(dy, wheelZoomSensitivity),
						),
					);
				}
				const angle = snapRotationRadians(burst.radians, false);
				burst.preview = {
					matrix: multiplyMatrix(
						rotateAround(burst.pivot, angle.radians),
						scaleAround(burst.pivot, burst.scale),
					),
					angle: rotation ? Math.round(angle.degrees) : null,
					scale: !rotation || burst.scale !== 1 ? burst.scale : null,
				};
				clearTimeout(burst.timer);
				burst.timer = setTimeout(flushWheelTransform, 350);
				wheelTransform.current = burst;
				scheduleTransform(burst.preview);
			} else if (!finite) {
				cameraMotionRef.current?.cancel();
				pulseGlassMotion();
				event.preventDefault();
				const pen = event.type === "wheel" ? penZoomPoint() : null;
				const anchor =
					pen?.isHovering &&
					pen.x >= 0 &&
					pen.x <= viewport.width &&
					pen.y >= 0 &&
					pen.y <= viewport.height
						? pen
						: local(input);
				zoomAt(
					anchor,
					liveCamera.current.zoom *
						computeWheelZoomScale(dy, wheelZoomSensitivity),
				);
			}
		};
		const native = (event: WheelEvent) => handleWheel(event, event);
		const routed = (event: Event) => {
			const { detail } = event as CustomEvent<WheelInput>;
			if (detail) handleWheel(event, detail);
		};
		element.addEventListener("wheel", native, { passive: false });
		element.addEventListener(ROUTED_WHEEL_EVENT, routed);
		return () => {
			element.removeEventListener("wheel", native);
			element.removeEventListener(ROUTED_WHEEL_EVENT, routed);
		};
	}, [
		animateMaskPeeks,
		box,
		chunkEngine,
		disabled,
		finite,
		flushWheelTransform,
		hasSelection,
		local,
		penZoomPoint,
		resolveLayer,
		scheduleTransform,
		selectionIds,
		targetId,
		touches,
		viewport.height,
		viewport.width,
		wheelZoomSensitivity,
		zoomAt,
	]);

	function makeNote(at: Point, content = "", math = false): void {
		if (editsBlockedRef.current || (math && !roomMathEnabled)) return;
		const id = crypto.randomUUID(),
			now = Date.now();
		const added = useInkStore
			.getState()
			.addNote({
				id,
				targetId,
				x: at.x,
				...notePlacementOnPaper(at.y, paper),
				width: 280,
				content,
				collapsed: false,
				createdAt: now,
				updatedAt: now,
				fontSize: targetId.startsWith("pdf-page:") ? 12 : 15,
				...(math && { layerId: "ai-notes" }),
			});
		if (added === false) return;
		onUserInteract?.(liveCamera.current);
		setNoteId(id);
		setSelectionIds([], { recordHistory: false });
	}

	const cutting = useRef(false);

	function selectionCopyOptions() {
		const { documents } = useInkStore.getState();
		return {
			layers,
			paper,
			darkPaper,
			includePaperBackground,
			docRefCover: (id: string) =>
				documents.find((doc) => doc.id === id && doc.trashedAt === null)
					?.coverDataUrl,
		};
	}

	function writeSelection(requireSystem: boolean) {
		copyAbortRef.current?.abort();
		const options = selectionCopyOptions();
		if (chunkEngine) {
			const controller = new AbortController();
			copyAbortRef.current = controller;
			return readChunkSelection(targetId, selectionIds, (stroke) => canEdit(resolveLayer(stroke)) && authorVisible(stroke))
				.then((content) => {
					controller.signal.throwIfAborted();
					return copySelection(content, { ...options, captureSubstrate: onCaptureSubstrateRegion, signal: controller.signal }, requireSystem);
				})
				.finally(() => { if (copyAbortRef.current === controller) copyAbortRef.current = null; });
		}
		if (!onCaptureSubstrateRegion)
			return copySelection(selection, options, requireSystem);
		const controller = new AbortController();
		copyAbortRef.current = controller;
		return copySelection(
			selection,
			{
				...options,
				captureSubstrate: onCaptureSubstrateRegion,
				signal: controller.signal,
			},
			requireSystem,
		).finally(() => {
			if (copyAbortRef.current === controller) copyAbortRef.current = null;
		});
	}

	async function captureDragSubstrate(
		region: BBox,
		signal: AbortSignal,
	): Promise<SelectionSubstrate | null> {
		signal.throwIfAborted();
		try {
			return (await onCaptureSubstrateRegion?.(region, signal)) ?? null;
		} catch {
			signal.throwIfAborted();
			return null;
		}
	}

	function copy(): boolean {
		if (!box) return false;
		void writeSelection(false).then(
			(written) => notify(written ? "已拷贝选区" : "已保留应用内拷贝"),
			() => notify("无法拷贝选区"),
		);
		return true;
	}

	function cut(): boolean {
		if (
			!hasSelection ||
			editsBlockedRef.current ||
			selectedAnchors.length ||
			cutting.current
		)
			return false;
		const cutIds = [...selectionIds];
		const cutSnapshot = JSON.stringify(selection);
		const chunkRevision = getChunkTargetRevision(targetId);
		cutting.current = true;
		void writeSelection(true)
			.then(
				(written) => {
					if (!written) {
						notify("无法剪切，已保留选区");
						return;
					}
					const state = useInkStore.getState();
					if (
						editsBlockedRef.current ||
						JSON.stringify(state.selectionByTarget[targetId] ?? []) !==
							JSON.stringify(cutIds) ||
						(chunkEngine ? getChunkTargetRevision(targetId) !== chunkRevision :
							JSON.stringify(readSelection(targetId, cutIds)) !== cutSnapshot)
					)
						return;
					state.deleteSelection(targetId, chunkEngine ? cutIds : selectedElementIds(selection));
					setSelectionIds([], { recordHistory: false });
					notify("已剪切");
				},
				() => notify("无法剪切，已保留选区"),
			)
			.finally(() => {
				cutting.current = false;
			});
		return true;
	}

	function insertNative(items: InkSelection, at: Point): void {
		const bounds = getSelectionBounds(items);
		if (!bounds) return;
		const original = center(bounds);
		const moved = transformSelection(
			items,
			translate(at.x - original.x + 12, at.y - original.y + 12),
		);
		const ids = useInkStore
			.getState()
			.duplicateSelection(targetId, moved, true);
		if (ids.length) onUserInteract?.(liveCamera.current);
		setSelectionIds(ids, { recordHistory: false });
	}

	async function paste(data: DataTransfer | null): Promise<void> {
		if (editsBlockedRef.current) return;
		const at = lastPointer.current
			? world(lastPointer.current, liveCamera.current)
			: getCenter();
		try {
			const item = await readClipboard(data);
			if (editsBlockedRef.current) return;
			if (item?.kind === "inkos") insertNative(item.selection, at);
			if (item?.kind === "image") {
				const image = await createCanvasImage(item.file, targetId, at);
				if (editsBlockedRef.current) return;
				if (useInkStore.getState().addImage(image) === false) return;
				onUserInteract?.(liveCamera.current);
				setSelectionIds([image.id], { recordHistory: false });
			}
			if (item?.kind === "text") makeNote(at, item.text);
		} catch {
			notify("无法粘贴此内容");
		}
	}

	function duplicate(): void {
		if (!box || editsBlockedRef.current) return;
		if (chunkEngine) {
			const request = ++selectionRequest.current;
			void readChunkSelection(targetId, selectionIds, (stroke) => canEdit(resolveLayer(stroke)) && authorVisible(stroke))
				.then((content) => {
					if (request !== selectionRequest.current || editsBlockedRef.current) return;
					const moved = transformSelection(content, translate(18 / zoom, 18 / zoom));
					setSelectionIds(useInkStore.getState().duplicateSelection(targetId, moved), { recordHistory: false });
				}).catch((error: unknown) => console.error("Chunk board duplication failed", error));
			return;
		}
		const moved = transformSelection(
			selection,
			translate(18 / zoom, 18 / zoom),
		);
		setSelectionIds(
			useInkStore.getState().duplicateSelection(targetId, moved),
			{ recordHistory: false },
		);
	}

	function remove(): void {
		if (!box || editsBlockedRef.current) return;
		useInkStore.getState().deleteSelection(
			targetId,
			chunkEngine ? selectionIds : selectedElementIds(selection),
			selectedAnchors.map(({ link }) => link.id),
		);
		setSelectionIds([], { recordHistory: false });
	}

	function transfer(document: InkDocument, mode: "move" | "copy"): boolean {
		const ids = selectedElementIds(selection);
		const count = useInkStore
			.getState()
			.transferSelectionToDocument(targetId, ids, document.id, mode);
		if (!count) {
			notify("无法将选区转移到此文档");
			return false;
		}
		if (mode === "move") {
			setSelectionIds([], { recordHistory: false });
			root.current?.focus({ preventScroll: true });
		}
		notify(
			`${mode === "move" ? "已移动" : "已复制"} ${count} 个对象到 ${document.title}`,
		);
		return true;
	}

	const commandsRef = useRef<CanvasCommands>(null!);
	commandsRef.current = {
		center: getCenter,
		camera: () => liveCamera.current,
		readOnly: editsBlocked,
		zoomBy: finite
			? undefined
			: (factor, anchor) => {
					const base =
						cameraMotionRef.current?.getTarget() ?? liveCamera.current;
					const point =
						anchor ??
						resolveZoomAnchor(
							viewport,
							penZoomPoint(),
							lastMousePointRef.current,
						);
					const next = clampZoom(base.zoom * factor);
					const worldAnchor = world(point, base);
					animateCameraTo(
						{
							zoom: next,
							x: point.x - worldAnchor.x * next,
							y: point.y - worldAnchor.y * next,
						},
						true,
					);
				},
		fit: () => {
			const bounds =
				getArtboardBounds(artboard) ??
				getSelectionBounds({
					...objects,
					strokes: Array.from(canvasStrokes.visibleStrokes()).filter((stroke) =>
						visibleLayers.has(resolveLayer(stroke)),
					),
				});
			if (!bounds) {
				animateCameraTo({ x: 0, y: 0, zoom: 1 }, true);
				return;
			}
			const z = clampZoom(
				Math.min(
					2,
					(viewport.width - 100) / Math.max(1, bounds.maxX - bounds.minX),
					(viewport.height - 150) / Math.max(1, bounds.maxY - bounds.minY),
				),
			);
			const mid = center(bounds);
			animateCameraTo(
				{
					x: viewport.width / 2 - mid.x * z,
					y: viewport.height / 2 - mid.y * z,
					zoom: z,
				},
				true,
			);
		},
		copy,
		cut,
		paste: (data) => void paste(data),
		duplicate,
		remove,
		clear: () => {
			flushWheelTransform();
			if (mathAnswerRef.current || mathRequest.current) {
				dismissMathAnswer();
				return true;
			}
			if (!selectionIds.length && !crop) return false;
			setCrop(null);
			setSelectionIds([]);
			return true;
		},
		note: () =>
			makeNote(
				lastPointer.current
					? world(lastPointer.current, liveCamera.current)
					: getCenter(),
			),
		mathNote: () => makeNote(getCenter(), "=", true),
		selection: () => selection,
	};
	useLayoutEffect(
		() =>
			register(targetId, {
				center: () => commandsRef.current.center(),
				camera: () => commandsRef.current.camera(),
				get readOnly() {
					return commandsRef.current.readOnly;
				},
				get zoomBy() {
					return commandsRef.current.zoomBy;
				},
				fit: () => commandsRef.current.fit(),
				copy: () => commandsRef.current.copy(),
				cut: () => commandsRef.current.cut?.() ?? false,
				paste: (data) => commandsRef.current.paste(data),
				duplicate: () => commandsRef.current.duplicate(),
				remove: () => commandsRef.current.remove(),
				clear: () => commandsRef.current.clear(),
				note: () => commandsRef.current.note(),
				mathNote: () => commandsRef.current.mathNote(),
				selection: () => commandsRef.current.selection(),
			}),
		[register, targetId],
	);

	function readMotion(
		event: PointerEvent,
		coalesced = false,
	): PointerMotionSample<PointerEvent>[] {
		const latest =
			motion.current?.event.pointerId === event.pointerId
				? motion.current
				: null;
		const batch = coalesced ? (event.getCoalescedEvents?.() ?? []) : [];
		const accepted = readPointerMotion(event, batch, latest);
		motion.current = accepted.at(-1) ?? motion.current;
		return accepted;
	}

	function sample(
		event: PointerEvent,
		offset: Point,
		timeStamp = event.timeStamp,
	): StrokePoint {
		const point = { x: event.clientX - offset.x, y: event.clientY - offset.y };
		return {
			...world(point, liveCamera.current),
			pressure:
				event.pointerType === "pen" ? event.pressure : event.pressure || 0.5,
			tiltX: event.tiltX,
			tiltY: event.tiltY,
			timestamp: timeStamp,
		};
	}

	function extendErase(
		current: Extract<Gesture, { kind: "erase" }>,
		samples: readonly PointerMotionSample<PointerEvent>[],
		offset: Point,
	): void {
		if (!samples.length) return;
		const points = [
			current.last,
			...samples.map(({ event }) =>
				world(
					{ x: event.clientX - offset.x, y: event.clientY - offset.y },
					liveCamera.current,
				),
			),
		];
		current.last = points[points.length - 1];
		useInkStore
			.getState()
			.applyLiveErase(
				targetId,
				points,
				current.brush.size / 2,
				current.brush.eraserMode ?? "partial",
			);
	}

	function magneticOptions(): MagneticSnapOptions {
		if (!useInkStore.getState().magneticSnapEnabled) return { enabled: false };
		return {
			paperLine: createPaperSnapResolver(
				paper,
				committedCamera.current,
				viewport.dpr,
				artboard,
			),
		};
	}

	function updateRuler(
		g: Extract<Gesture, { kind: "draw" }>,
		point: Point,
	): void {
		if (g.stroke.brush.smoothing < rulerSmoothingThreshold) return;
		const [first] = g.stroke.points;
		const last = g.stroke.points.at(-1);
		if (!first || !last || first === last) return;
		const { start, end, guide } = snapLine(
			first,
			last,
			magneticOptions(),
			g.shift,
		);
		g.stroke.rulerSnap =
			start !== first || end !== last
				? { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } }
				: undefined;
		g.magnetic = guide && { guide, point };
	}

	function startHold(
		g: Extract<Gesture, { kind: "draw" }>,
		point: StrokePoint,
	): void {
		clearTimeout(holdTimer.current);
		const stylus = useInkStore.getState().stylusSettings;
		if (
			!stylus.holdToSnapEnabled ||
			g.stroke.brush.kind === "highlighter" ||
			g.stroke.brush.kind === "neon"
		)
			return;
		g.hold = point;
		holdTimer.current = window.setTimeout(() => {
			if (gesture.current !== g || g.stroke.points.length < 3 || g.snapped)
				return;
			const recognized = recognizeShapeWithGuide(
				g.stroke.points,
				magneticOptions(),
				g.shift,
			);
			if (!recognized) return;
			const { fitted, shape, guide } = recognized;
			const anchor = fitted.center ?? fitted.points[0];
			const handle =
				fitted.center && fitted.rx !== undefined
					? {
							x: anchor.x + fitted.rx * Math.cos(fitted.angle ?? 0),
							y: anchor.y + fitted.rx * Math.sin(fitted.angle ?? 0),
						}
					: fitted.kind === "line" || fitted.kind === "arrow"
						? fitted.points[1]
						: fitted.points.reduce((best, p) =>
								Math.hypot(p.x - anchor.x, p.y - anchor.y) >
								Math.hypot(best.x - anchor.x, best.y - anchor.y)
									? p
									: best,
							);
			const start = g.stroke.points[g.stroke.points.length - 1];
			g.snapped = { shape: fitted, anchor, handle, start, label: start };
			g.stroke.rulerSnap = undefined;
			g.stroke.snappedShape = shape;
			predicted.current = [];
			g.magnetic = guide && {
				guide,
				point: start,
				expiresAt: performance.now() + holdGuideDuration,
			};
			renderActive();
		}, stylus.holdToSnapDelayMs);
	}

	function updateRecognizedShape(
		g: Extract<Gesture, { kind: "draw" }>,
		at: Point,
	): void {
		if (!g.snapped) return;
		const { shape, anchor, handle, start } = g.snapped;
		const adjusted = adjustSnappedShape(shape, anchor, {
			x: handle.x + at.x - start.x,
			y: handle.y + at.y - start.y,
		});
		const snapped = snapRecognizedShape(adjusted, magneticOptions(), g.shift);
		g.stroke.snappedShape = snapped.shape;
		g.snapped.label = at;
		g.magnetic = snapped.guide && {
			guide: snapped.guide,
			point: at,
			expiresAt: performance.now() + holdGuideDuration,
		};
	}

	function maskAt(point: Point): Stroke | undefined {
		if (index.maskCount === 0) return undefined;
		const padding = 4 / liveCamera.current.zoom;
		return index
			.queryViewport(computePointsBBox([point], padding))
			.filter((stroke) => {
				const shape = stroke.shape;
				const layer = resolveLayer(stroke);
				if (
					!shape?.maskReveal ||
					!canEdit(layer) ||
					layerOpacity.get(layer) === 0
				)
					return false;
				if (pointInShapeFill(shape, point)) return true;
				const badge = shapeMaskBadge(shape);
				if (!badge) return false;
				const center = rotateShapePoint(shape, badge);
				return (
					Math.hypot(point.x - center.x, point.y - center.y) <=
					badge.radius + padding
				);
			})
			.sort(
				(a, b) =>
					(layerOrder.get(resolveLayer(b)) ?? -1) -
						(layerOrder.get(resolveLayer(a)) ?? -1) ||
					order.get(b.id)! - order.get(a.id)!,
			)[0];
	}

	function tryToggleMask(end: Point, event: PointerEvent): boolean {
		if (editsBlocked) return false;
		const pointer = lastCanvasPointer.current;
		if (
			!pointer?.maskId ||
			pointer.id !== event.pointerId ||
			pointer.moved ||
			event.timeStamp - pointer.time > maskTapDuration ||
			maskAt(end)?.id !== pointer.maskId
		)
			return false;
		resetMaskHover();
		useInkStore.getState().toggleShapeMaskReveal(targetId, pointer.maskId);
		pointer.maskId = undefined;
		pointer.moved = true;
		return true;
	}

	function updateMaskHover(e: ReactPointerEvent<HTMLDivElement>): void {
		if (index.maskCount === 0) {
			if (maskHover.current) resetMaskHover();
			return;
		}
		const target =
			e.target instanceof Element &&
			(e.target === root.current ||
				e.target.matches(".ink-selection-interior"));
		const stroke =
			target &&
			!editsBlocked &&
			!offscreen &&
			!gesture.current &&
			!crop &&
			!pickingLinkTarget &&
			!spaceHeld.current &&
			!e.buttons &&
			e.pointerType !== "touch" &&
			isValidCoalescedPoint(e.nativeEvent)
				? maskAt(world(local(e), liveCamera.current))
				: undefined;
		if (maskHover.current?.stroke !== stroke || stroke?.shape?.revealed)
			resetMaskHover();
		if (stroke?.shape && !stroke.shape.revealed) {
			maskHover.current = { stroke, pointerId: e.pointerId };
			e.currentTarget.dataset.wheelZone = "mask-tape";
		}
	}

	function updateShape(
		current: Extract<Gesture, { kind: "shape" }>,
		at: Point,
		shift: boolean,
	): void {
		current.distance =
			Math.hypot(at.x - current.start.x, at.y - current.start.y) *
			liveCamera.current.zoom;
		const { shape, guide } = shapeDragPreview(
			current.config,
			current.start,
			at,
			shift,
			magneticOptions(),
		);
		current.magnetic =
			current.distance >= 3 && guide ? { guide, point: at } : undefined;
		current.stroke = {
			...current.stroke,
			shape,
			points: shapeStrokePoints(shape, current.stroke.createdAt),
		};
		current.stroke.bbox = strokeBounds(current.stroke);
		const now = performance.now();
		if (now - current.lastPublishedAt >= 33) {
			current.lastPublishedAt = now;
			sendLiveInk(current.stroke, "start", current.stroke.points);
		}
	}

	const layerRank = (id: LayerId) => layerOrder.get(id) ?? -1;

	function topObject<T extends Parameters<typeof objectCorners>[0]>(
		items: readonly T[],
		at: Point,
		getLayer: (item: T) => LayerId,
	): T | undefined {
		let top: T | undefined;
		let topRank = -Infinity;
		for (const item of items) {
			const rank = layerRank(getLayer(item));
			if (rank >= topRank && pointInPolygon(at, objectCorners(item))) {
				top = item;
				topRank = rank;
			}
		}
		return top;
	}

	function selectAt(end: Point, options?: SelectionOptions): void {
		const radius = 6 / liveCamera.current.zoom;
		if (!chunkEngine) {
			selectFromPointHits(end, index.hitTestPoint(end.x, end.y, radius), options);
			return;
		}
		const request = ++selectionRequest.current;
		const layerIds = layers.filter(isWritableLayer).map(({ id }) => id);
		void enqueueChunkTargetOperation(targetId, () => canvasStrokes.hitTestPoint(targetId, end.x, end.y, radius, layerIds), false)
			.then((hits) => {
				if (hits && request === selectionRequest.current && !editsBlockedRef.current) selectFromPointHits(end, hits, options);
			}).catch((error: unknown) => console.error("Chunk board point query failed", error));
	}

	function selectFromPointHits(end: Point, strokeHits: Stroke[], options?: SelectionOptions): void {
		const hits = entityIndex.queryPoint(end);
		const note = topObject(
			hits.notes.filter((item) => canEdit(noteLayer(item))),
			end,
			noteLayer,
		);
		const stroke = strokeHits
			.filter((item) => canEdit(resolveLayer(item)) && authorVisible(item))
			.sort(
				(a, b) =>
					layerRank(resolveLayer(b)) - layerRank(resolveLayer(a)) ||
					(order.get(b.id) ?? b.createdAt) - (order.get(a.id) ?? a.createdAt),
			)[0];
		const foreground =
			note &&
			(!stroke || layerRank(noteLayer(note)) >= layerRank(resolveLayer(stroke)))
				? note
				: stroke;
		const frame = topObject(
			hits.pageFrames.filter((item) => canEdit(imageLayer(item))),
			end,
			imageLayer,
		);
		const card =
			topObject(
				hits.docRefs.filter((item) => canEdit(imageLayer(item))),
				end,
				imageLayer,
			) ??
			topObject(
				hits.clips.filter((item) => canEdit(imageLayer(item))),
				end,
				imageLayer,
			) ??
			topObject(
				hits.images.filter((item) => canEdit(imageLayer(item))),
				end,
				imageLayer,
			);
		const background =
			frame &&
			(!card || layerRank(imageLayer(frame)) > layerRank(imageLayer(card)))
				? frame
				: card;
		const id = foreground?.id ?? background?.id;
		const currentIds =
			options?.previousIds ??
			useInkStore.getState().selectionByTarget[targetId] ??
			noSelectionIds;
		setSelectionIds(
			applyModifierSelection(currentIds, id, options?.additive ?? false),
			options,
		);
	}

	function selectWith(
		g: Extract<Gesture, { kind: "select" }>,
		end: Point,
		options?: SelectionOptions,
	): void {
		const points = [...g.points, end];
		const travelBounds = computePointsBBox(points);
		const start = g.points[0];
		if (
			(travelBounds.maxX - travelBounds.minX) * g.zoom < 6 &&
			(travelBounds.maxY - travelBounds.minY) * g.zoom < 6 &&
			Math.hypot(end.x - start.x, end.y - start.y) * g.zoom < 6
		) {
			selectAt(end, options);
			return;
		}
		const region = g.rect ? computePointsBBox([start, end]) : travelBounds;
		const polygon = g.rect ? boxCorners(region) : points;
		const commit = (elementIds: string[]) => setSelectionIds(
			[...elementIds, ...areaSpatialAnchorIds(polygon, elementIds, targetAnchors, {
				entityIndex, region, isRect: g.rect,
			})],
			options,
		);
		const elementIds = readAreaSelectionIds(polygon, region, g.rect);
		if (elementIds instanceof Promise) {
			const request = ++selectionRequest.current;
			void elementIds.then((ids) => {
				if (ids && request === selectionRequest.current && !editsBlockedRef.current) commit(ids);
			}).catch((error: unknown) => console.error("Chunk board lasso query failed", error));
		} else commit(elementIds);
	}

	function readAreaSelectionIds(polygon: Point[], region: BBox, isRect: boolean): string[] | Promise<string[] | undefined> {
		const calculate = (preselectedStrokeIds?: string[]) => areaSelectionIds(
			polygon,
			region,
			preselectedStrokeIds ? noStrokes : index.queryViewport(region).filter((stroke) => canEdit(resolveLayer(stroke))),
			editableObjects,
			{
				getCardLayerRank: (card) => layerOrder.get(imageLayer(card)) ?? -1,
				entityIndex,
				filterNote: (note) => canEdit(noteLayer(note)),
				filterCard: (card) => canEdit(imageLayer(card)),
				isRect,
				preselectedStrokeIds,
			},
		);
		if (!chunkEngine) return calculate();
		const layerIds = layers.filter(isWritableLayer).map(({ id }) => id);
		return enqueueChunkTargetOperation(targetId, (engine) => chunkAreaStrokeIds(
			engine, polygon, region, layerIds, hiddenAuthorIds.length ? authorVisible : undefined,
		), false).then((ids) => ids && calculate(ids));
	}

	function showMathAnswer(answer: MathAnswer): void {
		mathAnswerRef.current = answer;
		setMathAnswer(answer);
		setEditingMath(false);
	}

	function resolveMathAnswer(
		context: MathAnswerContext,
		evaluation: MathNoteResult,
	): void {
		showMathAnswer(
			createMathAnswer(
				context,
				evaluation,
				targetId,
				useInkStore.getState().workspaceSettings.mathResultFormat,
			),
		);
	}

	function toggleMathAnswerFormat(): void {
		const answer = mathAnswerRef.current;
		if (answer?.kind === "resolved" && answer.hasAlternateFormat)
			showMathAnswer(toggleMathAnswerPreview(answer, targetId));
	}

	function queueMathAnswer(stroke: Stroke): void {
		if (!isPotentialEqualsStroke(stroke)) return;
		const state = useInkStore.getState();
		const mode = resolveMathAutoMode(state.workspaceSettings);
		if (mode === "off") return;

		if (!inlineMathEnabled(state.workspaceSettings)) return;
		const input = state.strokesByTarget[targetId] ?? noStrokes;
		const include = (item: Stroke) =>
			authorVisible(item) && resolveLayer(item) === stroke.layerId;
		// The store commits before React publishes the new stroke array to the render index.
		let query: HandwrittenStrokeQuery | undefined;
		if (sourceStrokes === storedStrokes) {
			const delta = getRecordedStrokeChanges(storedStrokes, input);
			if (
				delta &&
				!delta.removed.length &&
				storedStrokes.length + delta.inserted.length === input.length &&
				delta.inserted.every(
					(item, i) => item === input[storedStrokes.length + i],
				)
			) {
				const appendedOrder = new Map(
					delta.inserted.map((item, i) => [item.id, storedStrokes.length + i]),
				);
				const maxHeight = delta.inserted.reduce((max, item) => {
					const bounds = handwrittenStrokeBounds(item);
					return Math.max(max, bounds.maxY - bounds.minY);
				}, canvasStrokes.maxHandwrittenHeight);
				query = {
					search: (bounds) =>
						canvasStrokes
							.queryHandwritten(bounds)
							.concat(
								delta.inserted.filter((item) =>
									isHandwrittenStrokeInBounds(item, bounds),
								),
							),
					order: (item) => appendedOrder.get(item.id) ?? order.get(item.id)!,
					*preceding(item, position) {
						for (let i = position - 1; i >= storedStrokes.length; i--)
							yield input[i];
						yield* canvasStrokes.precedingHandwritten(
							item,
							Math.min(position, storedStrokes.length),
						);
					},
					maxHeight,
				};
			}
		}
		const equalsBounds = detectTrailingEquals(input, stroke.id, query, include);
		if (!equalsBounds) return;
		const expressionStrokes = collectLeftExpressionStrokes(
			input,
			equalsBounds,
			query,
			include,
		);
		if (!expressionStrokes.length) return;

		dismissMathAnswer();
		const expressionBounds = computePointsBBox([
			...boxCorners(equalsBounds),
			...expressionStrokes.flatMap(({ bbox }) => boxCorners(bbox)),
		]);
		const context = {
			expressionBounds,
			equalsBounds,
			brush: stroke.brush,
			layerId: stroke.layerId,
			input,
			expressionStrokes,
		};
		const controller = new AbortController();
		const run = async () => {
			const { signal } = controller;
			if (signal.aborted || !mathInputIsCurrent(input, stroke.layerId)) return;
			const { workspaceSettings } = useInkStore.getState();
			const backend = getWorkspaceOcrBackend(workspaceSettings);
			const {
				answer,
				complexFallback,
				ocrAvailable,
				recognizedExpression,
				evalStatus,
				evalError,
			} = await resolveHandwrittenMathPipeline(
				{ clusterId: `math:${stroke.id}`, strokes: expressionStrokes },
				isTauriRuntime() || Boolean(backend.backendUrl) ? backend : undefined,
				{ ...handwrittenMathOptions(workspaceSettings), signal },
			);
			if (signal.aborted || !mathInputIsCurrent(input, stroke.layerId)) return;

			const autoMode = resolveMathAutoMode(workspaceSettings);
			if (answer) {
				resolveMathAnswer(context, answer);
			} else if (autoMode === "always" && complexFallback) {
				showMathAnswer(
					createComplexMathFallback(
						context,
						ocrAvailable,
						recognizedExpression,
						evalStatus,
						evalError,
					),
				);
			}
			// Silent suggestions only show a bubble when an answer resolves.
		};
		const timer = window.setTimeout(() => {
			void run()
				.catch((error: unknown) => {
					if (!controller.signal.aborted) console.error(error);
				})
				.finally(() => {
					if (mathRequest.current?.controller === controller) {
						mathRequest.current = null;
						setPendingEquals(null);
					}
				});
		}, 450);
		mathRequest.current = { timer, controller, context };
		setPendingEquals(equalsBounds);
	}

	function acceptMathAnswer(answer: ResolvedMathAnswer): void {
		if (editsBlockedRef.current) return;
		dismissMathAnswer();
		if (!mathInputIsCurrent(answer.input, answer.layerId)) return;
		const { addStroke, addNote, workspaceSettings } = useInkStore.getState();
		if (answer.strokes.length) {
			const added = answer.strokes.map((stroke) =>
				addStroke(stroke, answer.layerId),
			);
			if (added.some((accepted) => accepted !== false))
				onUserInteract?.(liveCamera.current);
		} else {
			const now = Date.now();
			const added = addNote({
				id: crypto.randomUUID(),
				targetId,
				layerId: "ai-notes",
				x: answer.equalsBounds.maxX + 8,
				y: answer.equalsBounds.minY,
				width: 160,
				height: 64,
				content: answer.result,
				collapsed: false,
				createdAt: now,
				updatedAt: now,
			});
			if (added !== false) onUserInteract?.(liveCamera.current);
		}
		if (
			workspaceSettings.autoLearnHandwriting !== false &&
			answer.expressionStrokes?.length
		) {
			void learnHandwritingFromAcceptedMath(
				answer.expression,
				answer.expressionStrokes,
			).catch(() => undefined);
		}
	}

	function finish(
		end?: Point,
		cancel = false,
		strokeComplete = false,
		event?: PointerEvent,
	): void {
		const current = gesture.current;
		const coasting =
			current?.kind === "pan" && !cancel && !finite && startPanCoast();
		if (!coasting) flushCameraFrame();
		flushTransformFrame();
		const lift = resetSelectionLift();
		if (lift?.preview?.native)
			void endPointerDragPreview().catch(() => undefined);
		predicted.current = [];
		const previousIds =
			current?.kind === "select" && current.buttonLasso
				? buttonLassoPreviousIds.current
				: undefined;
		gesture.current = null;
		// Awaiting pulls resume in a microtask after this event has committed addStroke.
		releasePen.current?.();
		releasePen.current = undefined;
		if (current?.kind === "draw") exitWritingLock();
		clearTimeout(holdTimer.current);
		if (snapPill.current) {
			snapPill.current.hidden = true;
			delete snapPill.current.dataset.snapGuideLabel;
		}
		snapPillCache.current.hidden = true;
		snapPillCache.current.label = undefined;
		if (current?.kind === "select") stopSelectionTracking();
		cancel ||= editsBlockedRef.current;
		const additive = Boolean(
			event && (event.shiftKey || event.ctrlKey || event.metaKey),
		);
		const toggledMask =
			!cancel && !additive && end && event && tryToggleMask(end, event);
		if (current?.kind === "draw" || current?.kind === "shape") {
			const discard =
				cancel ||
				toggledMask ||
				(current.kind === "shape" && (!strokeComplete || current.distance < 3));
			sendLiveInk(current.stroke, discard ? "cancel" : "end");
		}
		if (toggledMask) {
			if (current?.kind === "draw" || current?.kind === "shape")
				setWriting(false);
			if (
				current?.kind === "transform" ||
				current?.kind === "selection-outside"
			) {
				cancelTransformFrame();
				setTransform(null);
			}
			renderActive();
			return;
		}
		if (!current) return;
		const state = useInkStore.getState();
		const commitStroke = (stroke: Stroke) => {
			const retain = chunkEngine ? chunkLiveInk.retain(stroke) : undefined;
			const accepted = state.addStroke(stroke, stroke.layerId, retain && ((lsn) => {
				retain(lsn);
				tilesReady();
			}));
			if (accepted === false) {
				retain?.(undefined);
				return false;
			}
			if (!retain) pendingStrokes.current.push(stroke);
			return true;
		};
		if (current.kind === "draw") {
			setWriting(false);
			if (!cancel) {
				let bbox = liveLayer.contactBounds(current.stroke);
				if (finite && viewport.width > 0 && viewport.height > 0) {
					const camera = liveCamera.current;
					const pageBounds =
						finitePageBounds ??
						computePointsBBox([
							world({ x: 0, y: 0 }, camera),
							world({ x: viewport.width, y: viewport.height }, camera),
						]);
					const brush = current.stroke.brush;
					const pad =
						brush.kind === "engineering"
							? brush.size * 4
							: maximumStrokeRadius(brush);
					bbox = clampFiniteStrokeBBox(bbox, pageBounds, pad);
				}
				const stroke = { ...current.stroke, bbox };
				const camera = liveCamera.current;
				const geometry = liveLayer.finalGeometry(stroke, camera.zoom);
				const canvas = liveCanvas.current;
				const pixels = canvas && isLongCapsuleGeometry(geometry)
					? liveLayer.captureFinalPixels(canvas, stroke, camera, viewport.dpr, previewLegacyWithV2,
						Boolean(chunkRenderer.current))
					: undefined;
				if (commitStroke(stroke)) {
					if (geometry) {
						const stored = useInkStore.getState().strokesByTarget[targetId]?.at(-1);
						const prepared = strokeGeometryCache.setGeometry(
							stored?.id === stroke.id ? stored : stroke,
							strokeGeometryZoomBucket(stroke, camera.zoom, previewLegacyWithV2),
							geometry,
							previewLegacyWithV2,
						);
						if (pixels) {
							committedPixels.current.set(stroke.id, retainCommittedCapsulePixels(prepared, pixels));
						}
					}
					observeStylusStroke(stroke.pointerType ?? "");
					sync?.machine.recordLocalStroke(stroke.id);
					onUserInteract?.(liveCamera.current);
					if (strokeComplete) queueMathAnswer(stroke);
				} else if (pixels) pixels.canvas.width = pixels.canvas.height = 0;
			}
		} else if (current.kind === "shape") {
			setWriting(false);
			if (
				strokeComplete &&
				current.distance >= 3 &&
				commitStroke(current.stroke)
			) {
				observeStylusStroke(current.stroke.pointerType ?? "");
				sync?.machine.recordLocalStroke(current.stroke.id);
				onUserInteract?.(liveCamera.current);
			}
		} else if (current.kind === "erase") {
			if (cancel) state.cancelEraseSession(targetId);
			else state.commitEraseSession(targetId);
		} else if (current.kind === "select" && end && !cancel) {
			selectWith(current, end, { previousIds, additive });
		} else if (
			current.kind === "transform" ||
			current.kind === "selection-outside"
		) {
			if (
				!cancel &&
				end &&
				additive &&
				!lastCanvasPointer.current?.moved &&
				(current.kind === "selection-outside" || current.handle === "move")
			) {
				selectAt(end, { additive: true });
			} else if (current.moved && !cancel)
				commitTransform(selectionIds, current.preview);
			else if (!cancel && current.kind === "selection-outside")
				setSelectionIds([]);
			cancelTransformFrame();
			setTransform(null);
		}
		renderActive();
	}

	function start(
		e: ReactPointerEvent,
		{ event, timeStamp }: PointerMotionSample<PointerEvent>,
		p: Point,
		offset: Point,
		temporary: StylusOverride,
	): void {
		const state = useInkStore.getState();
		const at = world(p, liveCamera.current);
		if (temporary === "undo") return;
		const activeTool = readOnly
			? "pan"
			: temporary === "lasso"
				? "select-lasso"
				: (temporary ?? state.activeTool);
		const preset = state.brushSlots.find((slot) => slot.kind === activeTool);
		const rawSelectedBrush =
			state.activeBrushPreset.kind === activeTool
				? state.activeBrushPreset
				: (preset ?? {
						...state.activeBrushPreset,
						kind: activeTool as BrushPreset["kind"],
					});
		const selectedBrush = sanitizeBrushPreset(rawSelectedBrush);
		if (
			(e.pointerType === "mouse" && e.button === 1) ||
			spaceHeld.current ||
			activeTool === "pan"
		) {
			cameraMotionRef.current?.cancel();
			panVelocityRef.current.reset(performance.now());
			pauseFollowingViewport();
			const client = { x: event.clientX, y: event.clientY };
			gesture.current = {
				kind: "pan",
				startClient: client,
				lastClient: client,
				startOrigin: liveCamera.current,
			};
			setNibVisible(false);
		} else if (isSelect(activeTool)) {
			restoreOverlayCanvas(activeCanvas.current);
			if (
				beginSelection(at, e.pointerId, activeTool === "select-rect", false) &&
				activeTool === "select-rect" &&
				root.current
			) {
				const current = gesture.current;
				if (current?.kind === "select")
					beginSelectionLift(current, e.nativeEvent, root.current);
			}
		} else if (activeTool === "note") {
			e.preventDefault();
			makeNote(at);
		} else if (activeTool === "laser") {
			restoreOverlayCanvas(activeCanvas.current);
			const trail = { config: { ...state.laserConfig }, points: [] };
			const laserGesture: Extract<Gesture, { kind: "laser" }> = {
				kind: "laser",
				trail,
				trailId: crypto.randomUUID(),
				lastPublishedAt: -Infinity,
			};
			gesture.current = laserGesture;
			appendLaserPoint(laserTrails.current, trail, at, performance.now());
			publishLaser(laserGesture);
		} else if (activeTool === "shape") {
			const layerId = state.getCreationLayer(targetId, "tool:shape");
			if (!layerId) return;
			restoreOverlayCanvas(activeCanvas.current);
			const config = { ...state.shapeConfig };
			const now = Date.now();
			const authorUserId = state.workspaceSettings.accountId;
			const authorName =
				state.workspaceSettings.accountProfile?.name ||
				state.workspaceSettings.accountProfile?.username;
			const stroke: Stroke = {
				id: crypto.randomUUID(),
				targetId,
				layerId,
				points: [],
				...(authorUserId ? { authorUserId } : {}),
				...(authorName ? { authorName } : {}),
				brush: {
					id: "shape",
					name: "Shape",
					kind: "gel",
					color: config.color,
					size: config.strokeWidth,
					opacity: config.opacity,
					smoothing: 0,
				},
				bbox: computePointsBBox([at]),
				cluster_id: null,
				dirty: true,
				createdAt: now,
				updatedAt: now,
			};
			gesture.current = {
				kind: "shape",
				stroke,
				config,
				start: at,
				distance: 0,
				lastPublishedAt: -Infinity,
			};
			setWriting(true);
		} else if (activeTool === "eraser") {
			dismissMathAnswer();
			gesture.current = { kind: "erase", last: at, brush: selectedBrush };
			state.beginEraseSession(targetId);
			state.applyLiveErase(
				targetId,
				[at],
				selectedBrush.size / 2,
				selectedBrush.eraserMode ?? "partial",
			);
		} else if (brushKinds.has(activeTool)) {
			const layerId = state.getCreationLayer(
				targetId,
				autoLayerIdForBrush(selectedBrush.kind),
			);
			if (!layerId) return;
			restoreOverlayCanvas(liveCanvas.current);
			restoreOverlayCanvas(activeCanvas.current);

			// Auto-dismiss any unaccepted auto-suggested math bubble when starting a new stroke
			if (
				mathAnswerRef.current &&
				!editingMath &&
				!lastCanvasPointer.current?.maskId
			) {
				dismissMathAnswer();
			}

			const now = Date.now();
			const engineVersion =
				selectedBrush.kind === "fountain" ||
				selectedBrush.kind === "gel" ||
				selectedBrush.kind === "ballpoint"
					? (selectedBrush.engineVersion ?? 2)
					: undefined;
			const rawPoint = sample(event, offset, timeStamp);
			const point = shouldUseInkEngineV2({
				brush: selectedBrush,
				engineVersion,
			})
				? canonicalizeStrokePoint(rawPoint)
				: rawPoint;
			const pointerType =
				e.pointerType === "pen" ||
				e.pointerType === "touch" ||
				e.pointerType === "mouse"
					? e.pointerType
					: undefined;
			const authorUserId = state.workspaceSettings.accountId;
			const authorName =
				state.workspaceSettings.accountProfile?.name ||
				state.workspaceSettings.accountProfile?.username;
			const stroke: Stroke = {
				id: crypto.randomUUID(),
				targetId,
				layerId,
				points: [point],
				...(authorUserId ? { authorUserId } : {}),
				...(authorName ? { authorName } : {}),
				brush: { ...selectedBrush },
				pointerType,
				...(engineVersion === undefined ? {} : { engineVersion }),
				pressureGamma:
					selectedBrush.pressureGamma ?? state.stylusSettings.pressureGamma,
				bbox: computePointsBBox([at]),
				cluster_id: null,
				dirty: true,
				createdAt: now,
				updatedAt: now,
			};
			const g = {
				kind: "draw" as const,
				stroke,
				hold: point,
				shift: event.shiftKey,
			};
			gesture.current = g;
			if (
				!lastCanvasPointer.current?.maskId ||
				lastCanvasPointer.current.moved
			) {
				writingStroke.current = true;
				writingLock.enterWritingLock(e.clientX, e.clientY);
			}
			sendLiveInk(stroke, "start", [point]);
			setWriting(true);
			startHold(g, point);
		}
		if (
			gesture.current?.kind === "draw" ||
			gesture.current?.kind === "shape" ||
			gesture.current?.kind === "erase"
		) {
			releasePen.current = sync?.machine.beginStroke();
		}
		renderActive();
	}

	function publishLaser(
		current: Extract<Gesture, { kind: "laser" }>,
		force = false,
	): void {
		const now = performance.now();
		if (!force && now - current.lastPublishedAt < 33) return;
		const { points, config } = current.trail;
		const first = current.lastPublishedPoint
			? points.indexOf(current.lastPublishedPoint) + 1
			: 0;
		if (first >= points.length) return;
		const client = liveRoom();
		if (!client) return;
		current.lastPublishedAt = now;
		current.lastPublishedPoint = points.at(-1);
		cursorRoom.current = client;
		client.sendLaser({
			trailId: current.trailId,
			targetId,
			strokeColor: config.color,
			size: config.size,
			points: points
				.slice(Math.max(0, first - 1))
				.map(({ x, y, timestamp }) => ({ x, y, t: timestamp })),
		});
	}

	function trackCanvasPointerMovement(
		e: Pick<PointerEvent, "pointerId" | "clientX" | "clientY">,
	): void {
		const pointer = lastCanvasPointer.current;
		if (
			pointer?.id === e.pointerId &&
			Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) >=
				maskTapDistance
		) {
			pointer.moved = true;
		}
	}

	const cancelTouch = useEffectEvent(() => {
		touches.clear();
		// A palm can land a frame before the nib, including on an adjacent page.
		if (
			pointerId.current !== null &&
			lastCanvasPointer.current?.type === "touch"
		) {
			const id = pointerId.current;
			pointerId.current = null;
			finish(undefined, true);
			releasePointerSafely(root.current, id);
		}
	});
	useLayoutEffect(() => palm.onPenContact(cancelTouch), [palm]);

	function penButton(e: PointerEvent, contact: boolean, p?: Point) {
		const previous =
			activeSideButtonRef.current?.pointerId === e.pointerId
				? activeSideButtonRef.current.held
				: null;
		const settings = useInkStore.getState().stylusSettings;
		const held = updateHeldStylusButton(
			e,
			previous,
			contact,
			contact && pointerId.current === null,
			performance.now(),
		);
		activeSideButtonRef.current = held
			? { pointerId: e.pointerId, held }
			: null;
		const action = resolveStylusButtonAction(held, settings);
		const pill = sidePill.current;
		if (pill) {
			pill.hidden = !action || !p;
			if (held && action && p) {
				const text = `侧键${held.button} · ${buttonLabels[action]}`;
				if (pill.textContent !== text) pill.textContent = text;
				pill.style.left = `${Math.max(58, Math.min(viewport.width - 58, p.x + 12))}px`;
				pill.style.top = `${Math.max(31, p.y - 14)}px`;
			}
		}
		return {
			action,
			changed: action !== resolveStylusButtonAction(previous, settings),
			wasHeld: !!previous,
		};
	}

	function positionNib(
		e: ReactPointerEvent,
		p: Point,
		action: StylusOverride,
	): void {
		if (gesture.current?.kind === "pan") {
			setNibVisible(false);
			return;
		}
		if (!nib.current) return;
		const state = useInkStore.getState();
		const temporaryBrush =
			action === "eraser" || action === "highlighter"
				? state.brushSlots.find((s) => s.kind === action)
				: null;
		const activeBrush = temporaryBrush ?? brush;
		const size = Math.max(4, activeBrush.size * zoom);
		const style = nib.current.style;
		if (lastNibSize.current !== size) {
			style.width = `${size}px`;
			style.height = `${size}px`;
			lastNibSize.current = size;
		}
		const erasing = activeBrush.kind === "eraser";
		const nibInk = erasing ? "rgba(248, 248, 246, 0.72)" : activeBrush.color;
		const nibFillOpacity = `${activeBrush.opacity * (erasing ? 1 : activeBrush.kind === "highlighter" ? 0.28 : 0.16) * 100}%`;
		if (lastNibInk.current !== nibInk) {
			style.setProperty("--nib-ink", nibInk);
			lastNibInk.current = nibInk;
		}
		if (lastNibFillOpacity.current !== nibFillOpacity) {
			style.setProperty("--nib-fill-opacity", nibFillOpacity);
			lastNibFillOpacity.current = nibFillOpacity;
		}
		style.transform = `translate3d(${p.x - size / 2}px, ${p.y - size / 2}px, 0)`;
		const visible =
			e.pointerType !== "touch" &&
			!spaceHeld.current &&
			e.target === root.current &&
			action !== "pan" &&
			action !== "lasso" &&
			action !== "undo" &&
			(!!temporaryBrush || brushKinds.has(tool));
		const wasVisible = lastNibVisibleRef.current;
		setNibVisible(visible);
		if (visible && !wasVisible && e.buttons === 0)
			triggerNibRipple(e.timeStamp);
	}

	function triggerNibRipple(time: number): void {
		const element = nib.current;
		if (!element || time - lastNibRippleAt.current < 600) return;
		lastNibRippleAt.current = time;
		element.classList.remove("ink-nib-locate");
		void element.offsetWidth;
		element.classList.add("ink-nib-locate");
	}

	function capturePointer(id: number): void {
		capturePointerSafely(root.current, id);
	}

	function beginSelection(
		at: Point,
		id: number,
		rect: boolean,
		buttonLasso: boolean,
	): boolean {
		if (!acquireActiveLasso(lassoOwner, id)) return false;
		gesture.current = {
			kind: "select",
			points: [at],
			zoom: liveCamera.current.zoom,
			rect,
			buttonLasso,
		};
		const controller = new AbortController();
		selectionTracking.current = controller;
		const dispatch = (event: Event) => selectionEvent.current(event);
		for (const type of [
			"pointermove",
			"pointerup",
			"pointercancel",
			"lostpointercapture",
			"blur",
		]) {
			window.addEventListener(type, dispatch, {
				capture: true,
				signal: controller.signal,
			});
		}
		return true;
	}

	useLayoutEffect(() => {
		selectionEvent.current = (event) => {
			if (event.type === "blur" && event.target !== event.currentTarget) return;
			const current = gesture.current;
			const active = getActiveLassoOwner();
			if (current?.kind !== "select" || active?.ownerId !== lassoOwner) return;
			const pointer = event.type === "blur" ? null : (event as PointerEvent);
			if (pointer && pointer.pointerId !== active.pointerId) return;
			// Handle the owning pointer once, including events delivered over a neighboring canvas.
			pointer?.stopPropagation();
			const move = pointer?.type === "pointermove";
			const up = pointer?.type === "pointerup";
			if (pointer && (move || up)) {
				trackCanvasPointerMovement(pointer);
				const samples = readMotion(pointer, move);
				for (const { event } of samples) {
					trackCanvasPointerMovement(event);
					current.points.push(world(local(event), liveCamera.current));
				}
				const latest = samples.at(-1)?.event;
				if (latest) {
					lastPointer.current = local(latest);
					if (current.rect && !current.buttonLasso && move)
						updateSelectionHoldAtB(current, pointer);
					if (current.buttonLasso && pointer.pointerType === "pen") {
						penButton(
							pointer,
							isPenContact(pointer, false),
							lastPointer.current,
						);
					}
					renderActive();
				}
			}
			const interrupted =
				!pointer ||
				pointer.type === "pointercancel" ||
				pointer.type === "lostpointercapture";
			if (
				!interrupted &&
				!(current.buttonLasso ? shouldFinishButtonLasso(pointer) : up)
			)
				return;
			pointerId.current = null;
			activeSideButtonRef.current = null;
			if (sidePill.current) sidePill.current.hidden = true;
			finish(
				current.points.at(-1),
				interrupted && !current.buttonLasso,
				false,
				up ? pointer : undefined,
			);
			const element = root.current;
			releasePointerSafely(element, active.pointerId);
		};
	});

	function isSelectionLiftContextCurrent(
		session: SelectionLiftSession,
	): boolean {
		const state = useInkStore.getState();
		return (
			Boolean(root.current?.isConnected) &&
			document.hasFocus() &&
			document.visibilityState === "visible" &&
			state.activeTool === session.tool &&
			(state.selectionByTarget[targetId] ?? noSelectionIds) ===
				session.selectionIds
		);
	}

	function isSelectionLiftCurrent(session: SelectionLiftSession): boolean {
		return (
			selectionLift.current === session &&
			isSelectionLiftContextCurrent(session) &&
			(session.mouseHandoff ||
				(gesture.current === session.gesture &&
					pointerId.current === session.pointerId &&
					session.capture.isConnected &&
					session.capture.hasPointerCapture?.(session.pointerId) === true))
		);
	}

	function beginSelectionLift(
		current: SelectionLiftSession["gesture"],
		event: PointerEvent,
		capture: Element,
	): SelectionLiftSession | null {
		if (
			!isTrustedSelectionLiftPointer(event) ||
			event.type !== "pointerdown" ||
			event.button !== 0 ||
			!(event.buttons & 1) ||
			!hasSelectionLiftCoordinates(event.clientX, event.clientY)
		)
			return null;
		const state = useInkStore.getState();
		const point = { x: event.clientX, y: event.clientY };
		if (isOutsideViewport(point)) return null;
		const session: SelectionLiftSession = {
			pointerId: event.pointerId,
			pointerType: event.pointerType,
			gesture: current,
			capture,
			start: point,
			point,
			tool: state.activeTool,
			selectionIds: state.selectionByTarget[targetId] ?? noSelectionIds,
		};
		selectionLift.current = session;
		if (!isSelectionLiftCurrent(session)) {
			selectionLift.current = null;
			return null;
		}
		session.observer = new MutationObserver(() => {
			if (selectionLift.current === session && !isSelectionLiftCurrent(session))
				cancelSelectionLiftRef.current();
		});
		session.observer.observe(document, { childList: true, subtree: true });
		return session;
	}

	function clearLiftAttempt(session: SelectionLiftSession): void {
		const attempt = session.attempt;
		if (!attempt) return;
		session.attempt = undefined;
		clearTimeout(attempt.stageTimer);
		clearTimeout(attempt.liftTimer);
		attempt.controller.abort();
	}

	function resetSelectionLift(): SelectionLiftSession | null {
		selectionLiftRelease.current?.cancel();
		selectionLiftRelease.current = null;
		const session = selectionLift.current;
		if (!session) return null;
		selectionLift.current = null;
		session.observer?.disconnect();
		clearLiftAttempt(session);
		if (liftGhostUrlRef.current) URL.revokeObjectURL(liftGhostUrlRef.current);
		liftGhostUrlRef.current = null;
		setSelectionLifted(false);
		setLiftGhostUrl(null);
		return session;
	}

	function closeSelectionLiftGesture(session: SelectionLiftSession): void {
		if (gesture.current !== session.gesture) return;
		gesture.current = null;
		pointerId.current = null;
		activePointerDownButtons.current = 0;
		if (activeTouchPoint.current?.pointerId === session.pointerId)
			activeTouchPoint.current = null;
		stopSelectionTracking();
		cancelTransformFrame();
		setTransform(null);
		renderActive();
	}

	function releaseLiftCapture(session: SelectionLiftSession): void {
		releasePointerSafely(session.capture, session.pointerId);
	}

	function cancelSelectionLift(): void {
		const session = resetSelectionLift();
		if (!session) return;
		closeSelectionLiftGesture(session);
		if (session.mouseHandoff) {
			void cancelNativeSelectionDrag().catch(() => undefined);
		} else {
			releaseLiftCapture(session);
			if (session.preview?.native)
				void endPointerDragPreview().catch(() => undefined);
		}
	}

	useLayoutEffect(() => {
		cancelSelectionLiftRef.current = cancelSelectionLift;
		selectionLiftPointerRef.current = handleSelectionLiftPointer;
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: Changes to the canvas or selection invalidate the captured input.
	useLayoutEffect(() => {
		cancelSelectionLiftRef.current();
	}, [
		tool,
		selectionIds,
		selection,
		selectedAnchors,
		active,
		offscreen,
		editsBlocked,
		crop,
		pickingLinkTarget,
	]);

	function handleSelectionLiftPointer(event: PointerEvent): boolean {
		const session = selectionLift.current;
		if (session?.pointerId !== event.pointerId) return false;
		if (session.mouseHandoff) {
			// OLE takes ownership and cancels the WebView pointer stream after the gesture has been detached.
			return false;
		}
		if (event.type === "pointercancel" || event.type === "lostpointercapture") {
			cancelSelectionLift();
			return true;
		}
		if (
			!isSelectionLiftCurrent(session) ||
			!isTrustedSelectionLiftPointer(event) ||
			event.pointerType !== session.pointerType ||
			!hasSelectionLiftCoordinates(event.clientX, event.clientY) ||
			(event.type === "pointermove"
				? !(event.buttons & 1)
				: event.button !== 0 || Boolean(event.buttons & 1))
		) {
			cancelSelectionLift();
			return true;
		}
		if (event.type === "pointermove") {
			session.point = { x: event.clientX, y: event.clientY };
			if (session.preview?.native) {
				movePointerDragPreview({
					clientX: event.clientX,
					clientY: event.clientY,
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					dpr: window.devicePixelRatio || 1,
				});
			} else {
				positionLiftGhost(event.clientX, event.clientY);
			}
		} else if (session.preview) {
			event.stopPropagation();
			void finishPointerDragSession(session, event);
			return true;
		}
		return false;
	}

	async function finishPointerDragSession(
		session: SelectionLiftSession,
		event: PointerEvent,
	): Promise<void> {
		const preview = session.preview;
		resetSelectionLift();
		closeSelectionLiftGesture(session);
		releaseLiftCapture(session);
		if (!preview?.ready) {
			if (preview?.native) void endPointerDragPreview().catch(() => undefined);
			return;
		}

		const controller = new AbortController();
		const release = {
			cancel: () => {
				controller.abort();
				if (preview.native) void endPointerDragPreview().catch(() => undefined);
			},
		};
		selectionLiftRelease.current = release;
		const isCurrent = () =>
			!controller.signal.aborted && isSelectionLiftContextCurrent(session);
		const outside =
			isOutsideViewport(session.point) &&
			isOutsideViewport({ x: event.clientX, y: event.clientY });
		try {
			if (preview.native) {
				const point = await endPointerDragPreview({
					clientX: event.clientX,
					clientY: event.clientY,
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					dpr: window.devicePixelRatio || 1,
				});
				if (
					!isCurrent() ||
					!point ||
					!Number.isFinite(point.screenX) ||
					!Number.isFinite(point.screenY)
				)
					return;
				const stagedId =
					preview.stagedId ??
					(await stageSelectionNativeDrag(preview.blob, isCurrent))?.stagedId;
				if (!isCurrent()) return;
				if (
					stagedId &&
					(await dropPngIntoAnyWebPaneAtCursor({ stagedId, ...point }))
				) {
					if (isCurrent()) notify("已发送选区图片到内置浏览器");
					return;
				}
			}
			if (!outside || !isCurrent()) return;
			if (preview.stagedId)
				await copyDragPngToClipboard(preview.stagedId, isCurrent);
			else await copyVerifiedDragPngToClipboard(preview.blob, isCurrent);
			if (isCurrent())
				notify(
					preview.stagedId
						? "已复制图片与文件，在目标软件按 Ctrl+V 即可粘贴"
						: "已复制选区图片，可直接粘贴",
				);
		} catch {
			if (isCurrent()) notify("无法分享选区图片");
		} finally {
			if (selectionLiftRelease.current === release)
				selectionLiftRelease.current = null;
		}
	}

	function armSelectionLift(
		session: SelectionLiftSession,
		bounds: BBox,
		liftCenter: () => Point,
		render: (signal: AbortSignal) => Promise<Blob>,
	): void {
		const width = bounds.maxX - bounds.minX;
		const height = bounds.maxY - bounds.minY;
		if (
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width <= 0 ||
			height <= 0
		)
			return;
		clearLiftAttempt(session);
		const controller = new AbortController();
		const isCurrent = () =>
			!controller.signal.aborted && isSelectionLiftCurrent(session);
		const timing = selectionLiftTiming(session.pointerType);
		const native = isTauriRuntime();
		let preparation:
			| Promise<{ blob: Blob; staged: StagedSelectionDrag | null }>
			| undefined;
		const prepare = () => {
			preparation ??= (async () => {
				if (!isCurrent()) throw new Error("Selection lift cancelled");
				const blob = await render(controller.signal);
				if (!isCurrent()) throw new Error("Selection lift cancelled");
				await validateSelectionPng(blob, controller.signal);
				if (!isCurrent()) throw new Error("Selection lift cancelled");
				const staged = native
					? await stageSelectionNativeDrag(blob, isCurrent)
					: null;
				return { blob, staged };
			})();
			return preparation;
		};
		const stageTimer = setTimeout(() => {
			if (isCurrent()) void prepare().catch(() => undefined);
			else if (selectionLift.current === session) cancelSelectionLift();
		}, timing.stageAfterMs);
		const liftTimer = setTimeout(async () => {
			if (!isCurrent()) {
				if (selectionLift.current === session) cancelSelectionLift();
				return;
			}
			if (!session.attempt) return;
			session.attempt.lifting = true;
			setSelectionLifted(true);
			try {
				const { blob, staged } = await prepare();
				if (!isCurrent()) {
					if (selectionLift.current === session) cancelSelectionLift();
					return;
				}
				if (!native) {
					session.preview = { blob, native: false, ready: true };
					const url = URL.createObjectURL(blob);
					liftGhostUrlRef.current = url;
					setLiftGhostUrl(url);
					return;
				}

				const origin = liftCenter();
				const dpr = window.devicePixelRatio || 1;
				const previewGeometry = {
					originClientX: origin.x,
					originClientY: origin.y,
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					previewWidth: width,
					previewHeight: height,
					dpr,
				};
				if (session.pointerType !== "mouse") {
					const preview = {
						blob,
						stagedId: staged?.stagedId,
						native: true,
						ready: false,
					};
					session.preview = preview;
					preview.ready = await beginPointerDragPreview({
						...previewGeometry,
						stagedId: staged?.stagedId,
						blob,
						clientX: session.point.x,
						clientY: session.point.y,
						isCurrent,
					});
					if (!isCurrent()) {
						if (selectionLift.current === session) cancelSelectionLift();
					} else if (!preview.ready) {
						resetSelectionLift();
					}
					return;
				}

				const result = await startSelectionNativeDrag({
					...previewGeometry,
					blob,
					stagedId: staged?.stagedId,
					pointerType: "mouse",
					isCurrent,
					onStart: () => {
						session.mouseHandoff = true;
						closeSelectionLiftGesture(session);
					},
				});
				if (isCurrent() && result === "dropped-webpane")
					notify("已发送选区图片到内置浏览器");
				if (selectionLift.current === session) {
					if (session.mouseHandoff) resetSelectionLift();
					else cancelSelectionLift();
				}
			} catch {
				if (isCurrent()) {
					notify("无法分享选区图片");
					resetSelectionLift();
				} else if (
					selectionLift.current === session &&
					!controller.signal.aborted
				) {
					cancelSelectionLift();
				}
			}
		}, timing.liftAfterMs);
		session.attempt = {
			controller,
			anchor: session.point,
			stageTimer,
			liftTimer,
			lifting: false,
		};
	}

	function updateSelectionHoldAtB(
		current: Extract<Gesture, { kind: "select" }>,
		event: PointerEvent,
	): void {
		const session = selectionLift.current;
		if (
			!session ||
			session.gesture !== current ||
			session.attempt?.lifting ||
			!isSelectionLiftCurrent(session)
		)
			return;
		const end = world(local(event), liveCamera.current);
		if (
			Math.abs(session.point.x - session.start.x) < 16 ||
			Math.abs(session.point.y - session.start.y) < 16
		) {
			clearLiftAttempt(session);
			return;
		}
		const timing = selectionLiftTiming(session.pointerType);
		if (
			session.attempt &&
			isWithinStationarySlop(
				session.attempt.anchor,
				session.point,
				timing.stationarySlop,
			)
		)
			return;
		const region = computePointsBBox([current.points[0], end]);
		const origin = {
			x: (session.start.x + session.point.x) / 2,
			y: (session.start.y + session.point.y) / 2,
		};
		armSelectionLift(
			session,
			region,
			() => origin,
			async (signal) => {
				const polygon = boxCorners(region);
				const ids = await readAreaSelectionIds(polygon, region, true) ?? [];
				const content = chunkEngine ? await readChunkSelection(targetId, ids, (stroke) =>
					canEdit(resolveLayer(stroke)) && authorVisible(stroke)) : readSelection(targetId, ids);
				const substrate = await captureDragSubstrate(region, signal);
				signal.throwIfAborted();
				if (!substrate && !selectedElementIds(content).length)
					throw new Error("Selection region has no exportable content");
				return renderRegionCopyPng(region, content, {
					...selectionCopyOptions(),
					signal,
					substrate: substrate ?? undefined,
				});
			},
		);
	}

	function handleButtonLasso(e: ReactPointerEvent<HTMLDivElement>): boolean {
		const current = gesture.current;
		const event = e.nativeEvent;
		const ownsPointer = pointerId.current === e.pointerId;
		if (ownsPointer && current?.kind === "select") return true;
		if (
			editsBlocked ||
			crop ||
			isOtherLassoActive(lassoOwner) ||
			(pointerId.current !== null && !ownsPointer) ||
			current?.kind === "transform" ||
			!shouldStartButtonLasso(
				e,
				useInkStore.getState().stylusSettings.sideButton1,
			) ||
			!isValidCoalescedPoint(event)
		)
			return false;

		const p = local(event),
			at = world(p, liveCamera.current);
		flushWheelTransform();
		if (current) finish(at, current.kind === "selection-outside");
		if (!beginSelection(at, e.pointerId, false, true)) return false;
		root.current!.focus({ preventScroll: true });
		setActiveTarget(targetId);
		buttonLassoPreviousIds.current =
			useInkStore.getState().selectionByTarget[targetId] ?? noSelectionIds;
		if (selectionIds.length) setSelectionIds([], { recordHistory: false });
		motion.current = null;
		readMotion(event);
		lastPointer.current = p;
		pointerId.current = e.pointerId;
		if (e.pointerType === "pen")
			penButton(event, isPenContact(event, false), p);
		positionNib(e, p, "lasso");
		renderActive();
		return true;
	}

	function begin(
		e: ReactPointerEvent,
		latest: PointerMotionSample<PointerEvent>,
		p: Point,
		offset: Point,
		action: StylusOverride,
	): void {
		const { event } = latest;
		root.current!.focus({ preventScroll: true });
		setActiveTarget(targetId);
		const modifierClick = e.shiftKey || e.ctrlKey || e.metaKey;
		if (
			hasSelection &&
			!isSelect(tool) &&
			e.button !== 1 &&
			!spaceHeld.current &&
			action === null
		) {
			const startWorld = world(p, liveCamera.current);
			const currentBox = chunkEngine ? box : getSpatialSelectionBounds(
				readSelection(targetId, selectionIds),
				readSelectedAnchors(targetId, selectionIds),
			);
			if (currentBox && pointInPolygon(startWorld, boxCorners(currentBox))) {
				startTransform(e, "move");
			} else {
				pointerId.current = e.pointerId;
				capturePointer(e.pointerId);
				gesture.current = {
					kind: "selection-outside",
					startClient: { x: event.clientX, y: event.clientY },
					startWorld,
					moved: false,
					preview: initialTransform,
				};
			}
			return;
		}
		if (selectionIds.length && tool !== "note" && !isSelect(tool))
			setSelectionIds([], { recordHistory: false });
		pointerId.current = e.pointerId;
		capturePointer(e.pointerId);
		start(e, latest, p, offset, action);
	}

	function down(e: ReactPointerEvent<HTMLDivElement>): void {
		selectionRequest.current++;
		cameraMotionRef.current?.cancel();
		resetNibLocate(nibLocate.current);
		const selectionPan =
			hasSelection &&
			(e.button === 1 || spaceHeld.current) &&
			e.target instanceof Element &&
			e.target.matches(".ink-selection-interior, .ink-transform-handle");
		if (
			disabled ||
			(e.target !== root.current && !selectionPan) ||
			(e.pointerType !== "pen" && e.button === 2)
		)
			return;
		if (e.pointerType === "pen" && pointerId.current === e.pointerId) {
			move(e);
			return;
		}
		if (
			e.pointerType === "touch" &&
			pointerId.current !== null &&
			pointerId.current !== e.pointerId &&
			activeTouchPoint.current?.pointerId === pointerId.current
		) {
			const firstTouch = activeTouchPoint.current;
			activeTouchPoint.current = null;
			pointerId.current = null;
			finish(undefined, true);
			touches.clear();
			touches.start(firstTouch);
			if (!touches.start(e.nativeEvent)) return;
			root.current!.focus({ preventScroll: true });
			setActiveTarget(targetId);
			lastCanvasPointer.current = null;
			capturePointer(e.pointerId);
			return;
		}
		if (pointerId.current !== null) return;
		const state = useInkStore.getState();
		const settings = state.stylusSettings;
		const latest = readMotion(e.nativeEvent).at(-1);
		if (!latest) return;
		const { event } = latest;
		const p = local(event);
		const offset = { x: event.clientX - p.x, y: event.clientY - p.y };
		if (
			e.pointerType === "touch" &&
			!readOnly &&
			!hasSelection &&
			(brushKinds.has(tool) || tool === "shape") &&
			isPalmRejectionActive(settings, palm.stylusSeen) &&
			settings.allowMouseAndTouchDraw
		)
			showPalmRejectionHint();
		if (
			e.pointerType === "touch" &&
			(readOnly || touches.size || palm.route(e, settings) === "navigate")
		) {
			if (!touches.start(event)) return;
			panVelocityRef.current.reset(performance.now());
			root.current!.focus({ preventScroll: true });
			setActiveTarget(targetId);
			if (touches.size > 1) lastCanvasPointer.current = null;
			capturePointer(e.pointerId);
			return;
		}
		if (
			!hasSelection &&
			e.pointerType === "mouse" &&
			!settings.allowMouseAndTouchDraw &&
			e.button !== 1 &&
			!spaceHeld.current &&
			(brushKinds.has(tool) || tool === "shape")
		) {
			if (stylusHintTracker.current.blockedMouseAttempt())
				showStylusHint("allow-hint");
			if (lastCanvasPointer.current?.maskId) {
				root.current!.focus({ preventScroll: true });
				setActiveTarget(targetId);
				pointerId.current = e.pointerId;
				capturePointer(e.pointerId);
			}
			return;
		}
		lastPointer.current = p;
		const pen = e.pointerType === "pen";
		const contact = !pen || isPenContact(e.nativeEvent, false);
		const { action, changed } =
			pen && !readOnly
				? penButton(e.nativeEvent, contact, p)
				: { action: null, changed: false };
		if (action === "undo" && changed) state.undo(targetId);
		positionNib(e, p, action);
		if (contact) {
			activeTouchPoint.current =
				e.pointerType === "touch"
					? {
							pointerId: e.pointerId,
							clientX: event.clientX,
							clientY: event.clientY,
						}
					: null;
			begin(e, latest, p, offset, action);
		}
	}

	function move(e: ReactPointerEvent<HTMLDivElement>): void {
		const eventStartedAt =
			import.meta.env.VITE_INKOS_DIAGNOSTICS === "1" ? performance.now() : 0;
		if (disabled) return;
		if (
			e.pointerType === "touch" &&
			activeTouchPoint.current?.pointerId === e.pointerId
		) {
			activeTouchPoint.current = {
				pointerId: e.pointerId,
				clientX: e.clientX,
				clientY: e.clientY,
			};
		}
		if (pointerId.current !== null && pointerId.current !== e.pointerId) return;
		if (selectionLift.current?.preview) return;
		const activeGesture = gesture.current;
		const suppressesCursor =
			pointerId.current === e.pointerId &&
			(activeGesture?.kind === "draw" ||
				activeGesture?.kind === "erase" ||
				activeGesture?.kind === "laser");
		if (!suppressesCursor && isValidCoalescedPoint(e.nativeEvent)) {
			const cursor = world(local(e), liveCamera.current);
			sendCursor(
				cursor,
				tool,
				Boolean(activeGesture || touches.has(e.pointerId)),
			);
		}
		if (touches.has(e.pointerId)) {
			if (!isValidCoalescedPoint(e.nativeEvent)) return;
			lastPointer.current = local(e);
			const delta = touches.move(e);
			if (!delta) return;
			const pointer = lastCanvasPointer.current;
			if (delta.kind === "pan") {
				pulseGlassMotion();
				if (!(pointer?.maskId && !pointer.moved)) {
					panVelocityRef.current.push(delta.dx, delta.dy, performance.now());
					pan(delta.dx, delta.dy);
				}
			} else {
				panVelocityRef.current.reset(performance.now());
				pulseGlassMotion();
				zoomAt(
					local(delta.anchor),
					liveCamera.current.zoom * delta.scale,
					delta.dx,
					delta.dy,
				);
				if (finite) onPan?.(delta.dx, delta.dy);
			}
			return;
		}
		if (e.pointerType === "touch" && pointerId.current === null) return;
		const current = gesture.current;
		if (e.buttons !== 0) resetNibLocate(nibLocate.current);
		else if (
			pointerId.current === null &&
			e.target === root.current &&
			shouldLocateNib(nibLocate.current, e.clientX, e.timeStamp, e.buttons)
		) {
			triggerNibRipple(e.timeStamp);
		}
		const samples = readMotion(
			e.nativeEvent,
			current?.kind === "draw" ||
				current?.kind === "erase" ||
				current?.kind === "laser",
		);
		const latest =
			samples.at(-1) ??
			(motion.current?.event.pointerId === e.pointerId ? motion.current : null);
		const event = latest?.event;
		const p = event ? local(event) : undefined;
		const pen = e.pointerType === "pen";
		const locked = pointerId.current === e.pointerId;
		const contact = !pen || isPenContact(e.nativeEvent, locked);
		const { action, changed, wasHeld } =
			pen && !readOnly
				? penButton(e.nativeEvent, contact, p)
				: { action: null, changed: false, wasHeld: false };
		if (!latest || !event || !p) return;
		const offset = { x: event.clientX - p.x, y: event.clientY - p.y };
		lastPointer.current = p;
		positionNib(e, p, action);
		const at = world(p, liveCamera.current);
		if (!locked) {
			if (action === "undo" && changed) useInkStore.getState().undo(targetId);
			if (
				pen &&
				wasHeld &&
				contact &&
				e.target === root.current &&
				samples.length
			)
				begin(e, latest, p, offset, action);
			return;
		}
		if (
			activePointerDownButtons.current !== 0 &&
			e.buttons === 0 &&
			e.pointerType !== "touch" &&
			current &&
			(current.kind === "draw" ||
				current.kind === "shape" ||
				current.kind === "erase" ||
				current.kind === "select" ||
				current.kind === "transform" ||
				current.kind === "pan" ||
				current.kind === "laser")
		) {
			up(e, false);
			return;
		}
		if (!contact) {
			endPointer(e, event);
			return;
		}
		if (
			changed &&
			current?.kind !== "transform" &&
			current?.kind !== "selection-outside"
		) {
			if (current?.kind === "erase" && e.type === "pointermove")
				extendErase(current, samples, offset);
			finish(at);
			if (action === "undo") useInkStore.getState().undo(targetId);
			start(e, latest, p, offset, action);
			return;
		}
		if (!samples.length) return;
		for (const item of samples) trackCanvasPointerMovement(item.event);
		if (current?.kind === "pan") {
			pulseGlassMotion();
			const pointer = lastCanvasPointer.current;
			if (pointer?.maskId && !pointer.moved) return;
			const client = { x: event.clientX, y: event.clientY };
			const dx = client.x - current.lastClient.x;
			const dy = client.y - current.lastClient.y;
			panVelocityRef.current.push(dx, dy, performance.now());
			if (finite) pan(dx, dy);
			else
				updateCamera(
					{
						...liveCamera.current,
						x: current.startOrigin.x + client.x - current.startClient.x,
						y: current.startOrigin.y + client.y - current.startClient.y,
					},
					true,
				);
			current.lastClient = client;
		} else if (current?.kind === "draw") {
			if (
				!editsBlocked &&
				(!lastCanvasPointer.current?.maskId || lastCanvasPointer.current.moved)
			) {
				if (!writingStroke.current) {
					writingStroke.current = true;
					writingLock.enterWritingLock(e.clientX, e.clientY);
				}
				writingLock.recordInkFrame(performance.now(), e.clientX, e.clientY);
			}
			current.shift = e.shiftKey;
			predicted.current = [];
			if (current.snapped) {
				updateRecognizedShape(current, at);
			} else {
				const published = current.stroke.points.length;
				const useV2 = shouldUseInkEngineV2(current.stroke);
				for (const { event: item, timeStamp } of samples) {
					appendStrokeContactPoint(current.stroke.points, item, () => {
						const point = sample(item, offset, timeStamp);
						return useV2 ? canonicalizeStrokePoint(point) : point;
					});
				}
				if (current.stroke.points.length > published) {
					sendLiveInk(
						current.stroke,
						"move",
						current.stroke.points.slice(published),
					);
					const timeAdjustment = Math.max(
						0,
						latest.timeStamp - e.nativeEvent.timeStamp,
					);
					predicted.current = buildPredictedStrokePoints(
						current.stroke.points,
						{
							event: e.nativeEvent,
							zoom: liveCamera.current.zoom,
							project: (item) =>
								sample(item, offset, item.timeStamp + timeAdjustment),
							gesture: current.kind,
							ruler: current.stroke.brush.smoothing >= rulerSmoothingThreshold,
						},
					);
				}
				if (current.stroke.brush.smoothing >= rulerSmoothingThreshold)
					updateRuler(current, at);
				if (Math.hypot(at.x - current.hold.x, at.y - current.hold.y) * zoom > 8)
					startHold(current, sample(event, offset, latest.timeStamp));
			}
			if (
				import.meta.env.VITE_INKOS_DIAGNOSTICS === "1" &&
				e.nativeEvent.isTrusted
			) {
				recordInkDiagnosticInput(
					root.current,
					e.pointerType,
					useInkStore.getState().penBoxStyle,
					event.timeStamp,
					eventStartedAt,
					samples.length,
				);
			}
		} else if (current?.kind === "shape") {
			updateShape(current, at, e.shiftKey);
		} else if (current?.kind === "laser") {
			const now = performance.now();
			for (const { event: item, timeStamp } of samples) {
				const point = {
					x: item.clientX - offset.x,
					y: item.clientY - offset.y,
				};
				appendLaserPoint(
					laserTrails.current,
					current.trail,
					world(point, liveCamera.current),
					now - Math.max(0, latest.timeStamp - timeStamp),
				);
			}
			publishLaser(current);
		} else if (current?.kind === "erase") {
			extendErase(current, samples, offset);
			return;
		} else if (current?.kind === "transform") {
			if (current.handle === "move" && current.startClient) {
				const clientDistance = Math.hypot(
					event.clientX - current.startClient.x,
					event.clientY - current.startClient.y,
				);
				const session = selectionLift.current;
				if (session?.attempt?.lifting) return;
				if (clientDistance <= selectionLiftTiming(e.pointerType).moveThreshold)
					return;
				resetSelectionLift();
			}
			current.preview =
				current.handle === "move"
					? moveSelection(current.start, at)
					: getTransform(current, at, e.shiftKey);
			current.moved = true;
			scheduleTransform(current.preview);
		} else if (current?.kind === "selection-outside") {
			updateOutsideTransform(current, event, at);
		}
		renderActive();
	}

	function moveSelection(start: Point, at: Point): SelectionTransform {
		const delta = { x: at.x - start.x, y: at.y - start.y };
		if (!snapTargetBounds.length)
			return { matrix: translate(delta.x, delta.y), angle: null, scale: null };
		const { x, y, guides } = snapBoundsTranslation(
			movingFrameBounds,
			snapTargetBounds,
			delta,
			liveCamera.current.zoom,
		);
		const snapGuides =
			guides.vertical.length || guides.horizontal.length ? guides : undefined;
		return { matrix: translate(x, y), angle: null, scale: null, snapGuides };
	}

	function updateOutsideTransform(
		current: Extract<Gesture, { kind: "selection-outside" }>,
		event: PointerEvent,
		at: Point,
	): void {
		if (
			!current.moved &&
			Math.hypot(
				event.clientX - current.startClient.x,
				event.clientY - current.startClient.y,
			) < 6
		)
			return;
		current.moved = true;
		current.preview = moveSelection(current.startWorld, at);
		scheduleTransform(current.preview);
	}

	function recoverOrphanedPointer(cancel = false, hideNib = false): void {
		const staleId = pointerId.current;
		if (staleId === null) return;
		pointerId.current = null;
		activePointerDownButtons.current = 0;
		finish(undefined, cancel);
		if (hideNib) setNibVisible(false);
		releasePointerSafely(root.current, staleId);
	}
	recoverOrphanedPointerRef.current = recoverOrphanedPointer;

	function endPointer(
		e: ReactPointerEvent,
		event: PointerEvent | null,
		cancel = false,
	): void {
		pointerId.current = null;
		activePointerDownButtons.current = 0;
		const p = event ? local(event) : null;
		const at = p ? world(p, liveCamera.current) : undefined;
		const current = gesture.current;
		if (!cancel && current?.kind === "selection-outside" && event && at)
			updateOutsideTransform(current, event, at);
		if (
			!cancel &&
			current?.kind === "transform" &&
			current.handle === "move" &&
			current.moved &&
			at
		) {
			current.preview = moveSelection(current.start, at);
		}
		if (!cancel && current?.kind === "shape" && event && at)
			updateShape(current, at, event.shiftKey);
		if (!cancel && current?.kind === "draw" && event && at) {
			current.shift = event.shiftKey;
			if (current.snapped)
				updateRecognizedShape(current, current.snapped.label);
			else updateRuler(current, at);
		}
		if (
			!cancel &&
			current?.kind === "laser" &&
			event?.type === "pointerup" &&
			at
		) {
			appendLaserPoint(
				laserTrails.current,
				current.trail,
				at,
				performance.now(),
			);
			publishLaser(current, true);
		}
		finish(at, cancel, !cancel, event ?? undefined);
		const { width, height } = viewportRef.current;
		const outside =
			p &&
			width > 0 &&
			height > 0 &&
			(p.x < 0 || p.y < 0 || p.x >= width || p.y >= height);
		if (cancel || outside) sendCursorLeave();
		else if (at) sendCursor(at, tool, false);
		releasePointerSafely(root.current, e.pointerId);
	}

	function up(e: ReactPointerEvent<HTMLDivElement>, cancel = false): void {
		const wasPanningTouch = touches.end(e.pointerId);
		if (wasPanningTouch) {
			const coasted =
				!cancel && !finite && touches.size === 0 && startPanCoast();
			if (!coasted) flushCameraFrame();
		}
		const pointer = lastCanvasPointer.current;
		if (
			wasPanningTouch &&
			!editsBlocked &&
			!cancel &&
			!isOtherLassoActive(lassoOwner) &&
			pointer?.id === e.pointerId &&
			!pointer.moved &&
			isValidCoalescedPoint(e.nativeEvent)
		) {
			const at = world(local(e), liveCamera.current);
			const additive = e.shiftKey || e.ctrlKey || e.metaKey;
			if ((additive || !tryToggleMask(at, e.nativeEvent)) && isSelect(tool))
				selectAt(at, { additive });
		}
		if (pointerId.current !== null && pointerId.current !== e.pointerId) return;
		if (e.type === "lostpointercapture" && pointerId.current !== e.pointerId)
			return;
		if (gesture.current?.kind === "select") return;
		const fresh = !cancel ? readMotion(e.nativeEvent).at(-1)?.event : undefined;
		const event =
			fresh ??
			(motion.current?.event.pointerId === e.pointerId
				? motion.current.event
				: null);
		if (e.pointerType === "pen" && !readOnly) {
			if (cancel) {
				activeSideButtonRef.current = null;
				if (sidePill.current) sidePill.current.hidden = true;
				setNibVisible(false);
			} else {
				const p = event ? local(event) : undefined;
				const { action } = penButton(e.nativeEvent, false, p);
				if (p) positionNib(e, p, action);
			}
		}
		if (pointerId.current === e.pointerId) endPointer(e, event, cancel);
	}

	function startTransform(e: ReactPointerEvent, handle: Handle): void {
		if (
			!box ||
			e.button !== 0 ||
			pointerId.current !== null ||
			spaceHeld.current
		)
			return;
		flushWheelTransform();
		const currentBox = chunkEngine ? box : getSpatialSelectionBounds(
			readSelection(targetId, selectionIds),
			readSelectedAnchors(targetId, selectionIds),
		);
		if (!currentBox) return;
		e.stopPropagation();
		e.preventDefault();
		setActiveTarget(targetId);
		pointerId.current = e.pointerId;
		// Keep clicks on the selection interior so it can receive a double-click.
		capturePointerSafely(e.currentTarget, e.pointerId);
		const current: Gesture = {
			kind: "transform",
			handle,
			start: world(local(e), liveCamera.current),
			box: currentBox,
			preview: initialTransform,
			moved: false,
			...(handle === "move" && { startClient: { x: e.clientX, y: e.clientY } }),
		};
		gesture.current = current;
		cancelTransformFrame();
		if (handle !== "move") setTransform(initialTransform);
		const session =
			handle === "move"
				? beginSelectionLift(current, e.nativeEvent, e.currentTarget)
				: null;
		if (session) {
			armSelectionLift(
				session,
				currentBox,
				() => {
					const rect = root.current?.getBoundingClientRect();
					const midpoint = screen(center(currentBox), liveCamera.current);
					return rect
						? { x: rect.left + midpoint.x, y: rect.top + midpoint.y }
						: session.point;
				},
				async (signal) => {
					const options = selectionCopyOptions();
					const bounds =
						getSelectionRenderBounds(selection, options.layers) ?? currentBox;
					const padding = SELECTION_COPY_PADDING;
					const paddedBox = {
						minX: bounds.minX - padding,
						minY: bounds.minY - padding,
						maxX: bounds.maxX + padding,
						maxY: bounds.maxY + padding,
					};
					const substrate = await captureDragSubstrate(paddedBox, signal);
					signal.throwIfAborted();
					const content = chunkEngine ? await readChunkSelection(targetId, selectionIds, (stroke) =>
						canEdit(resolveLayer(stroke)) && authorVisible(stroke)) : selection;
					return renderSelectionCopyPng(content, {
						...options,
						signal,
						substrate: substrate ?? undefined,
					});
				},
			);
		}
	}

	function positionLiftGhost(clientX: number, clientY: number): void {
		if (!liftGhost.current) return;
		const rect = liftGhost.current.getBoundingClientRect();
		const clampCenter = (point: number, size: number, viewportSize: number) =>
			size >= viewportSize
				? viewportSize / 2
				: Math.max(size / 2, Math.min(viewportSize - size / 2, point));
		const x = clampCenter(clientX, rect.width, window.innerWidth);
		const y = clampCenter(clientY, rect.height, window.innerHeight);
		liftGhost.current.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
	}

	function flipSelection(axis: "horizontal" | "vertical"): void {
		flushWheelTransform();
		const selected = readSelection(targetId, selectionIds);
		const anchors = readSelectedAnchors(targetId, selectionIds);
		const bounds = chunkEngine ? box : getSpatialSelectionBounds(selected, anchors);
		if (bounds) {
			const matrix = flipMatrix(center(bounds), axis);
			const onCommit = chunkEngine ? protectChunkSelection(selectionIds, matrix, false) : undefined;
			useInkStore
				.getState()
				.transformSelection(
					targetId,
					transformSelection(selected, matrix),
					transformSpatialSelection(anchors, matrix),
					chunkEngine ? { ids: selectionIds, matrix, onCommit } : undefined,
				);
		}
	}

	function drop(e: DragEvent): void {
		if (isNativeSelectionDragActive()) {
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		if (e.dataTransfer.types?.includes(PDF_PAGE_FRAME_MIME)) {
			e.preventDefault();
			e.stopPropagation();
			if (editsBlockedRef.current || finite) return;
			const source = takePageFrameDrag(
				e.dataTransfer,
				linkContext?.workspaceId,
			);
			if (!source) return;
			const at = world(local(e), liveCamera.current);
			const canvas = root.current;
			void source
				.measure()
				.then((size) => {
					if (!canvas || root.current !== canvas || editsBlockedRef.current)
						return;
					if (
						!insertImportedPageFrames(targetId, source.docId, [size], {
							drop: at,
						})
					)
						return;
					setActiveTarget(targetId);
					onUserInteract?.(liveCamera.current);
				})
				.catch(() => notify("无法读取此 PDF 页"));
			return;
		}
		if (e.dataTransfer.types?.includes(DOC_REF_MIME)) {
			e.preventDefault();
			e.stopPropagation();
			if (editsBlockedRef.current) return;
			const store = useInkStore.getState();
			const docId = e.dataTransfer.getData(DOC_REF_MIME);
			if (
				store.createDocRefCard(
					targetId,
					docId,
					world(local(e), liveCamera.current),
				)
			) {
				setActiveTarget(targetId);
				onUserInteract?.(liveCamera.current);
			}
			return;
		}
		const files = Array.from(e.dataTransfer.files);
		if (!files.length) return;
		e.preventDefault();
		const { accepted, rejected, acceptedFormatsLabel } = classifyDropFiles(
			files,
			"canvas",
		);
		const sources = accepted.filter(({ kind }) => kind !== "image");
		// Let the enclosing dock own document drops, including the target pane and edge split.
		if (
			workspaceId &&
			sources.length &&
			!editsBlockedRef.current &&
			useCollabStore.getState().mode !== "guest"
		)
			return;
		e.stopPropagation();
		if (editsBlockedRef.current) return;
		reportSkippedImport(rejected, acceptedFormatsLabel);
		if (sources.length) {
			if (useCollabStore.getState().mode !== "guest") {
				sources.forEach(({ file }) => onOpenPdf(file));
			} else {
				reportImportResult({ kind: "error", message: t("import.guestDenied") });
			}
		}
		const allowed = accepted
			.filter(({ kind }) => kind === "image")
			.map(({ file }) => file);
		if (!allowed.length || disabled) return;
		const at = world(local(e), liveCamera.current);
		setActiveTarget(targetId);
		void Promise.allSettled(
			allowed.map((file, i) =>
				createCanvasImage(file, targetId, {
					x: at.x + 20 * i,
					y: at.y + 20 * i,
				}),
			),
		).then((results) => {
			if (editsBlockedRef.current) return;
			const created = results.flatMap((result) =>
				result.status === "fulfilled" ? [result.value] : [],
			);
			if (
				created.length &&
				useInkStore.getState().addImagesBatch(targetId, created)
			) {
				onUserInteract?.(liveCamera.current);
				setSelectionIds(
					created.map((image) => image.id),
					{ recordHistory: false },
				);
			}
			if (created.length !== allowed.length) notify("部分图片无法打开");
		});
	}

	function applyCrop(): void {
		if (!crop || editsBlockedRef.current) return;
		const previous = crop.image.crop ?? fullCrop;
		const { x, y, width, height } = crop.region;
		const [a, b, , d] = objectCorners(crop.image);
		useInkStore.getState().updateImage(targetId, crop.image.id, {
			x: a.x + (b.x - a.x) * x + (d.x - a.x) * y,
			y: a.y + (b.y - a.y) * x + (d.y - a.y) * y,
			width: crop.image.width * width,
			height: crop.image.height * height,
			crop: {
				x: previous.x + previous.width * x,
				y: previous.y + previous.height * y,
				width: previous.width * width,
				height: previous.height * height,
			},
		});
		setCrop(null);
	}

	const openDocRef = useCallback(
		(card: DocRefCard): void => {
			if (linkContext) {
				const link = createDocRefSpatialLink(linkContext.workspaceId, card);
				linkContext.jumpToLink(link, link.to, targetId);
			} else {
				void openDocumentReference(
					card.docId,
					documentIdForTarget(targetId),
					paneId,
				).then(
					(opened) => {
						if (!opened) notify("关联文档不可用");
					},
					() => notify("无法打开关联文档"),
				);
			}
		},
		[linkContext, notify, paneId, targetId],
	);
	const finishNote = useCallback(() => setNoteId(null), []);
	const updateNote = useCallback(
		(id: string, patch: Partial<MarkdownNote>) => {
			useInkStore.getState().updateNote(targetId, id, patch);
		},
		[targetId],
	);
	const deleteNote = useCallback(
		(id: string) => {
			useInkStore.getState().deleteNote(targetId, id);
		},
		[targetId],
	);
	const updateClip = useCallback(
		(id: string, patch: Partial<PdfClipCard>) => {
			useInkStore.getState().updateClipCard(targetId, id, patch);
		},
		[targetId],
	);
	const updateDocRef = useCallback(
		(id: string, patch: Partial<DocRefCard>) => {
			useInkStore.getState().updateDocRefCard(targetId, id, patch);
		},
		[targetId],
	);
	const updateImage = useCallback(
		(id: string, patch: Partial<CanvasImage>) => {
			useInkStore.getState().updateImage(targetId, id, patch);
		},
		[targetId],
	);

	function openPageFrame(frame: CanvasPageFrame): void {
		if (onClipSource) {
			onClipSource(frame.docId, frame.page);
			return;
		}
		const source = useInkStore
			.getState()
			.documents.find(
				(doc) => doc.id === frame.docId && doc.trashedAt === null,
			);
		if (!source) {
			notify("来源 PDF 不可用");
			return;
		}
		if (source.hiddenPages?.includes(frame.page)) {
			notify("来源 PDF 页已删除");
			return;
		}
		const index = listPdfPages(
			source.pageCount,
			source.virtualPages,
			source.hiddenPages,
		).findIndex(({ id }) => id === frame.page);
		void openDocumentReference(
			frame.docId,
			linkContext?.workspaceId ?? documentIdForTarget(targetId),
			paneId,
		).then(
			(opened) => {
				if (opened)
					useInkStore
						.getState()
						.requestPdfJump(
							index >= 0 ? index + 1 : frame.page,
							undefined,
							frame.docId,
						);
				else notify("来源 PDF 不可用");
			},
			() => notify("无法打开来源 PDF"),
		);
	}

	const canvasWidth = offscreen ? 0 : backingWidth;
	const canvasHeight = offscreen ? 0 : backingHeight;
	const canvasProps = useMemo(
		() => ({
			width: canvasWidth,
			height: canvasHeight,
			"aria-hidden": true as const,
		}),
		[canvasWidth, canvasHeight],
	);
	// Keep the backing-to-CSS scale equal to the paint DPR on both axes. The root clips the rounded-up edge.
	const finiteCanvasStyle = useMemo(
		() =>
			!measureViewport && canvasWidth && canvasHeight
				? {
						width: canvasWidth / viewport.dpr,
						height: canvasHeight / viewport.dpr,
					}
				: undefined,
		[measureViewport, canvasWidth, canvasHeight, viewport.dpr],
	);
	const liveCanvasStyle = useMemo(
		() =>
			finiteCanvasStyle ?? {
				width: canvasWidth ? viewport.width : undefined,
				height: canvasHeight ? viewport.height : undefined,
			},
		[
			finiteCanvasStyle,
			canvasWidth,
			canvasHeight,
			viewport.width,
			viewport.height,
		],
	);
	const firstInk = stack.findIndex(({ kind }) => kind === "ink");
	const lastInk = stack.reduce(
		(last, entry, index) => (entry.kind === "ink" ? index : last),
		firstInk,
	);
	const pageFramePreview =
		hasSelection && transform ? selectedPreview.pageFrames : noPageFrames;
	const shownPageFrames = useMemo(() => {
		const transformed = pageFramePreview.length
			? new Map(pageFramePreview.map((frame) => [frame.id, frame]))
			: null;
		return objects.pageFrames.map((original) => {
			const frame = transformed?.get(original.id) ?? original;
			return {
				frame,
				bounds: computePointsBBox(objectCorners(frame)),
				layer: imageLayer(frame),
			};
		});
	}, [pageFramePreview, objects.pageFrames, imageLayer]);
	const [activeGestureIds, setActiveGestureIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const handleGestureActiveChange = useCallback(
		(id: string, active: boolean) => {
			setActiveGestureIds((previous) => {
				if (active ? previous.has(id) : !previous.has(id)) return previous;
				const next = new Set(previous);
				if (active) next.add(id);
				else next.delete(id);
				return next;
			});
		},
		[],
	);
	const prevObjectsByLayer = useRef(new Map<string, Required<InkSelection>>());
	const worldViewport = useMemo<BBox | null>(() => {
		if (viewport.width <= 0 || viewport.height <= 0 || !(zoom > 0)) return null;
		return {
			minX: -camera.x / zoom,
			minY: -camera.y / zoom,
			maxX: (viewport.width - camera.x) / zoom,
			maxY: (viewport.height - camera.y) / zoom,
		};
	}, [viewport.width, viewport.height, camera.x, camera.y, zoom]);
	const { worldOverscanBounds, worldUnmountBounds } = useMemo(() => {
		if (!worldViewport)
			return { worldOverscanBounds: null, worldUnmountBounds: undefined };
		const padX = Math.max(
			(worldViewport.maxX - worldViewport.minX) * 0.5,
			pageFrameOverscan / zoom,
		);
		const padY = Math.max(
			(worldViewport.maxY - worldViewport.minY) * 0.5,
			pageFrameOverscan / zoom,
		);
		const expand = (factor: number): BBox => ({
			minX: worldViewport.minX - padX * factor,
			minY: worldViewport.minY - padY * factor,
			maxX: worldViewport.maxX + padX * factor,
			maxY: worldViewport.maxY + padY * factor,
		});
		return { worldOverscanBounds: expand(1), worldUnmountBounds: expand(2) };
	}, [worldViewport, zoom]);
	const pageFramesByLayer = useMemo(() => {
		const groups = new Map<
			LayerId,
			{ frame: CanvasPageFrame; priority: PdfRasterPriority }[]
		>();
		if (!shownPageFrames.length || !worldViewport) return groups;
		const padding = pageFrameOverscan / zoom;
		const overscan = {
			minX: worldViewport.minX - padding,
			minY: worldViewport.minY - padding,
			maxX: worldViewport.maxX + padding,
			maxY: worldViewport.maxY + padding,
		};
		for (const { frame, bounds, layer } of shownPageFrames) {
			if (!boxesIntersect(bounds, overscan)) continue;
			const priority = boxesIntersect(bounds, worldViewport)
				? PdfRasterPriority.Visible
				: PdfRasterPriority.Overscan;
			const group = groups.get(layer);
			if (group) group.push({ frame, priority });
			else groups.set(layer, [{ frame, priority }]);
		}
		return groups;
	}, [shownPageFrames, worldViewport, zoom]);
	const objectPreview =
		hasSelection && transform && selectedPreview !== emptySelection
			? selectedPreview
			: undefined;
	const objectsByLayer = useMemo(() => {
		const sameItems = <T,>(a: readonly T[], b: readonly T[]) =>
			a.length === b.length && a.every((item, index) => item === b[index]);
		const groups = new Map<string, Required<InkSelection>>();
		if (!worldOverscanBounds) return groups;
		const group = (kind: "notes" | "pdf" | "cards", id: LayerId) => {
			const key = `${kind}:${id}`;
			const existing = groups.get(key);
			if (existing) return existing;
			const next: Required<InkSelection> = {
				...emptySelection,
				notes: [],
				clips: [],
				docRefs: [],
				images: [],
			};
			groups.set(key, next);
			return next;
		};
		const visibleBounds = worldOverscanBounds;
		const noteKeep = new Set(selectedIds);
		if (noteId) noteKeep.add(noteId);
		const cardKeep = new Set(selectedIds);
		if (crop) cardKeep.add(crop.image.id);
		const docRefKeep = new Set(selectedIds);
		for (const id of activeGestureIds) {
			noteKeep.add(id);
			cardKeep.add(id);
			docRefKeep.add(id);
		}
		const pinnedBounds = focus?.bbox;
		const keepObjectsMounted = pickingLinkTarget || finite;
		const previous = prevObjectsByLayer.current;
		const keepIds = new Set<string>();
		if (!keepObjectsMounted)
			for (const layer of previous.values()) {
				for (const { id } of layer.notes) keepIds.add(id);
				for (const { id } of layer.clips) keepIds.add(id);
				for (const { id } of layer.docRefs) keepIds.add(id);
				for (const { id } of layer.images) keepIds.add(id);
			}
		const hysteresis = { keepIds, keepBounds: worldUnmountBounds };
		for (const item of cullCanvasObjects(
			objects.notes,
			visibleBounds,
			noteKeep,
			keepObjectsMounted,
			pinnedBounds,
			hysteresis,
		)) {
			group("notes", noteLayer(item)).notes.push(
				objectPreview?.notes.find(({ id }) => id === item.id) ?? item,
			);
		}
		for (const item of cullCanvasObjects(
			objects.clips,
			visibleBounds,
			cardKeep,
			keepObjectsMounted,
			pinnedBounds,
			hysteresis,
		)) {
			group("pdf", imageLayer(item)).clips.push(
				objectPreview?.clips.find(({ id }) => id === item.id) ?? item,
			);
		}
		for (const item of cullCanvasObjects(
			objects.docRefs,
			visibleBounds,
			docRefKeep,
			keepObjectsMounted,
			pinnedBounds,
			hysteresis,
		)) {
			group("cards", imageLayer(item)).docRefs.push(
				objectPreview?.docRefs?.find(({ id }) => id === item.id) ?? item,
			);
		}
		for (const item of cullCanvasObjects(
			objects.images,
			visibleBounds,
			cardKeep,
			keepObjectsMounted,
			pinnedBounds,
			hysteresis,
		)) {
			group("cards", imageLayer(item)).images.push(
				objectPreview?.images.find(({ id }) => id === item.id) ?? item,
			);
		}
		for (const [key, next] of groups) {
			const cached = previous.get(key);
			if (
				cached &&
				sameItems(cached.notes, next.notes) &&
				sameItems(cached.clips, next.clips) &&
				sameItems(cached.docRefs, next.docRefs) &&
				sameItems(cached.images, next.images)
			)
				groups.set(key, cached);
		}
		return groups;
	}, [
		objects,
		objectPreview,
		imageLayer,
		noteLayer,
		worldOverscanBounds,
		worldUnmountBounds,
		selectedIds,
		noteId,
		crop,
		activeGestureIds,
		focus?.bbox,
		pickingLinkTarget,
		finite,
	]);
	useLayoutEffect(() => {
		prevObjectsByLayer.current = objectsByLayer;
	}, [objectsByLayer]);
	const objectCamera = pendingCamera.current ? liveCamera.current : camera;
	const worldTransform = `translate(${objectCamera.x}px, ${objectCamera.y}px) scale(${objectCamera.zoom})`;
	const layerElements = useMemo(
		() =>
			stack.flatMap((entry, index) => {
				if (entry.kind === "ink") {
					const singleLayerId = entry.singleLayerId;
					const singleStyle =
						singleLayerId !== undefined
							? {
									opacity: layerOpacity.get(singleLayerId) ?? 1,
									...(visibleLayers.has(singleLayerId)
										? {}
										: { visibility: "hidden" as const }),
								}
							: undefined;
					const blendStyle = entry.highlighter
						? {
								mixBlendMode: (darkPaper ? "screen" : "multiply") as
									| "screen"
									| "multiply",
							}
						: undefined;
					const canvasStyle = {
						...blendStyle,
						...singleStyle,
						...finiteCanvasStyle,
					};
					return [
						<canvas
							key={entry.id}
							ref={(element) => {
								if (element) staticCanvases.current.set(entry.id, element);
								else staticCanvases.current.delete(entry.id);
							}}
							className="ink-static-canvas"
							data-layer-id={entry.highlighter ? "tool:highlighter" : undefined}
							style={canvasStyle}
							{...canvasProps}
						/>,
						...(index === lastInk
							? [
									<canvas
										key="live"
										ref={liveCanvas}
										className="ink-live-canvas"
										style={liveCanvasStyle}
									/>,
									<canvas
										key="active"
										ref={activeCanvas}
										className="ink-active-canvas"
										style={liveCanvasStyle}
									/>,
								]
							: []),
					];
				}
				const position =
					index < firstInk ? "under" : index > lastInk ? "over" : "between";
				const writable = canEdit(entry.id);
				const pdf = entry.kind === "pdf";
				const key = `${entry.kind}:${entry.id}`;
				return [
					<div
						key={key}
						className={`ink-object-world ink-object-world-${position}`}
						data-layer-id={entry.id}
						style={{ transform: worldTransform }}
					>
						{pdf && pageFramesByLayer.has(entry.id) && (
							<div
								className="ink-object-layer"
								style={{ opacity: layerOpacity.get(entry.id) }}
							>
								{pageFramesByLayer.get(entry.id)!.map(({ frame, priority }) => (
									<PageFrameCard
										key={frame.id}
										frame={frame}
										zoom={zoom}
										rasterPriority={priority}
										selected={hasSelection && selectedIds.has(frame.id)}
										snapshotSource={snapshotSources.get(frame.docId)}
									/>
								))}
							</div>
						)}
						<MarkdownNoteLayer
							objects={objectsByLayer.get(key) ?? emptySelection}
							opacity={layerOpacity.get(entry.id)}
							locked={!writable}
							readOnly={readOnly}
							zoom={zoom}
							paper={paper}
							selectedIds={hasSelection ? selectedIds : undefined}
							interactive={
								writable &&
								!disabled &&
								!brushKinds.has(tool) &&
								!isSelect(tool) &&
								tool !== "pan" &&
								!hasSelection &&
								!crop
							}
							notesInteractive={
								writable &&
								!disabled &&
								tool === "note" &&
								!hasSelection &&
								!crop
							}
							editNoteId={!disabled && writable ? noteId : null}
							onEditNote={setNoteId}
							onFinishNote={finishNote}
							onNoteUpdate={updateNote}
							onNoteDelete={deleteNote}
							onClipUpdate={updateClip}
							onDocRefUpdate={updateDocRef}
							onDocRefOpen={openDocRef}
							onImageUpdate={updateImage}
							onClipSource={onClipSource}
							onGestureActiveChange={handleGestureActiveChange}
						/>
					</div>,
				];
			}),
		[
			stack,
			firstInk,
			lastInk,
			layerOpacity,
			visibleLayers,
			darkPaper,
			canvasProps,
			finiteCanvasStyle,
			liveCanvasStyle,
			canEdit,
			worldTransform,
			zoom,
			pageFramesByLayer,
			hasSelection,
			selectedIds,
			snapshotSources,
			objectsByLayer,
			readOnly,
			paper,
			disabled,
			tool,
			crop,
			noteId,
			finishNote,
			updateNote,
			deleteNote,
			updateClip,
			updateDocRef,
			openDocRef,
			updateImage,
			onClipSource,
			handleGestureActiveChange,
		],
	);
	const showQuoteCards =
		!finite &&
		Boolean(
			linkContext?.resources.some((item) => item.blockDoc?.quoteCards.length),
		);
	const showSpatialLinks = Boolean(
		linkContext && !finite && viewport.width > 0,
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: These values control which world layers React mounts.
	useLayoutEffect(() => {
		refreshObjectWorldElements();
	}, [refreshObjectWorldElements, stack, showQuoteCards, showSpatialLinks]);
	const cropCorners =
		crop && objectCorners(crop.image).map((p) => screen(p, camera));
	const cropPolygon =
		crop &&
		objectCorners(crop.image).map((p, i, all) => {
			const a = all[0],
				b = all[1],
				d = all[3];
			const x = crop.region.x + (i === 1 || i === 2 ? crop.region.width : 0);
			const y = crop.region.y + (i >= 2 ? crop.region.height : 0);
			return screen(
				{
					x: a.x + (b.x - a.x) * x + (d.x - a.x) * y,
					y: a.y + (b.y - a.y) * x + (d.y - a.y) * y,
				},
				camera,
			);
		});
	const mathBubbleWidth = Math.min(560, Math.max(0, viewport.width - 16));
	const mathPosition =
		mathAnswer &&
		computeMathBubblePosition({
			kind: mathAnswer.kind,
			expressionBounds: mathAnswer.expressionBounds,
			equalsBounds: mathAnswer.equalsBounds,
			answerBounds:
				mathAnswer.kind === "resolved" ? mathAnswer.bounds : undefined,
			camera,
			viewport,
			bubbleWidth: mathBubbleWidth,
		});
	const mathWavePosition =
		pendingEquals && !mathAnswer && !offscreen
			? screen(
					{
						x: (pendingEquals.minX + pendingEquals.maxX) / 2,
						y: pendingEquals.maxY,
					},
					camera,
				)
			: null;
	const projectLinkBBox = useCallback(
		(bbox: BBox) => ({
			minX: camera.x + bbox.minX * zoom,
			minY: camera.y + bbox.minY * zoom,
			maxX: camera.x + bbox.maxX * zoom,
			maxY: camera.y + bbox.maxY * zoom,
		}),
		[camera.x, camera.y, zoom],
	);
	const getLiveZoom = useCallback(() => liveCamera.current.zoom, []);
	const jumpToLink = useCallback<
		NonNullable<React.ComponentProps<typeof SpatialLinkLayer>["onBadgeClick"]>
	>(
		(link, remoteAnchor) =>
			linkContext?.jumpToLink(link, remoteAnchor, targetId),
		[linkContext, targetId],
	);
	const linkableSelection = selection.pageFrames.length
		? { ...selection, pageFrames: noPageFrames }
		: selection;
	const linkableBounds = selection.pageFrames.length
		? getSpatialSelectionBounds(linkableSelection, selectedAnchors)
		: box;
	return (
		<div
			ref={root}
			className={`ink-canvas${tool === "pan" ? " ink-pan" : ""}${isSelect(tool) ? " ink-select-tool" : ""}${disabled ? " ink-canvas-disabled" : ""}${hasSelection ? " ink-selection-focus" : ""}${pickingLinkTarget ? " ink-link-picking" : ""}`}
			style={
				finiteWindow
					? {
							inset: "auto",
							left: finiteWindow.left,
							top: finiteWindow.top,
							width: finiteWindow.width,
							height: finiteWindow.height,
						}
					: undefined
			}
			data-target-id={targetId}
			data-time-machine-preview={
				timeMachinePreview
					? timeMachinePreview.showDiff
						? "diff"
						: "snapshot"
					: undefined
			}
			role="region"
			tabIndex={disabled ? -1 : 0}
			aria-label={t("canvas.inkRegion")}
			onPointerEnter={(e) => {
				trackZoomPointer(e);
				updateMaskHover(e);
			}}
			onPointerDownCapture={(e) => {
				if (selectionLift.current?.mouseHandoff) cancelSelectionLift();
				trackZoomPointer(e);
				if (e.pointerType === "pen") {
					stylusHintTracker.current.penSeen = true;
					stylusHintTracker.current.resetBlockedAttempts();
					setStylusHint(null);
				}
				resetNibLocate(nibLocate.current);
				resetMaskHover();
				if (isOtherLassoActive(lassoOwner)) {
					e.preventDefault();
					e.stopPropagation();
					return;
				}
				flushCameraFrame();
				flushWheelTransform();
				if (e.target instanceof Element && e.target.closest(".ink-math-answer"))
					return;
				const secondTouch =
					e.pointerType === "touch" &&
					!palm.penActive &&
					pointerId.current !== null &&
					pointerId.current !== e.pointerId &&
					activeTouchPoint.current?.pointerId === pointerId.current;
				if (e.pointerType === "touch" && palm.penActive) {
					e.preventDefault();
					e.stopPropagation();
					return;
				}
				if (
					pointerId.current !== null &&
					pointerId.current !== e.pointerId &&
					!secondTouch
				) {
					const staleId = pointerId.current;
					const hasCapture =
						typeof root.current?.hasPointerCapture === "function"
							? root.current.hasPointerCapture(staleId)
							: false;
					const staleIsTouch =
						lastCanvasPointer.current?.id === staleId &&
						lastCanvasPointer.current.type === "touch";
					const singleDeviceSupersedes =
						(e.pointerType === "pen" || e.pointerType === "mouse") &&
						!staleIsTouch;
					if (!hasCapture || singleDeviceSupersedes) {
						recoverOrphanedPointer(false, false);
					} else {
						e.preventDefault();
						e.stopPropagation();
						return;
					}
				}
				if (secondTouch) return;
				activePointerDownButtons.current = e.buttons;
				const maskTool =
					tool === "shape" ||
					tool === "pan" ||
					isSelect(tool) ||
					(brushKinds.has(tool) && tool !== "eraser");
				const maskTarget =
					e.target === root.current ||
					(e.target instanceof Element &&
						e.target.matches(".ink-selection-interior"));
				const maskId =
					!editsBlocked &&
					maskTool &&
					maskTarget &&
					e.button === 0 &&
					!spaceHeld.current &&
					isValidCoalescedPoint(e.nativeEvent)
						? maskAt(world(local(e), liveCamera.current))?.id
						: undefined;
				lastCanvasPointer.current = {
					id: e.pointerId,
					type: e.pointerType,
					x: e.clientX,
					y: e.clientY,
					time: e.timeStamp,
					moved: false,
					maskId,
				};
				if (handleButtonLasso(e)) {
					e.preventDefault();
					e.stopPropagation();
					return;
				}
				if (
					detectStylusButton(e) ||
					(e.pointerType === "mouse" &&
						e.button === 1 &&
						e.target === root.current)
				)
					e.preventDefault();
				if (!disabled && e.target !== root.current) setActiveTarget(targetId);
			}}
			onPointerMoveCapture={(e) => {
				trackZoomPointer(e);
				if (isOtherLassoActive(lassoOwner) && pointerId.current === null) {
					resetMaskHover();
					e.stopPropagation();
					return;
				}
				if (e.buttons) trackCanvasPointerMovement(e);
				if (
					(e.pointerType === "touch" && palm.penActive) ||
					handleButtonLasso(e)
				) {
					resetMaskHover();
					e.preventDefault();
					e.stopPropagation();
					return;
				}
				updateMaskHover(e);
			}}
			onPointerUpCapture={(e) => {
				trackZoomPointer(e);
				trackCanvasPointerMovement(e);
				if (activeTouchPoint.current?.pointerId === e.pointerId)
					activeTouchPoint.current = null;
			}}
			onPointerCancelCapture={(e) => {
				trackZoomPointer(e, false);
				if (maskHover.current?.pointerId === e.pointerId) resetMaskHover();
				const pointer = lastCanvasPointer.current;
				if (pointer?.id === e.pointerId) pointer.moved = true;
			}}
			onPointerDown={down}
			onPointerMove={move}
			onPointerUp={up}
			onPointerCancel={(e) => up(e, true)}
			onLostPointerCapture={(e) => up(e, true)}
			onPointerLeave={(e) => {
				trackZoomPointer(e, false);
				resetNibLocate(nibLocate.current);
				if (maskHover.current?.pointerId === e.pointerId) resetMaskHover();
				if (pointerId.current !== null) return;
				sendCursorLeave();
				lastPointer.current = null;
				if (motion.current?.event.pointerId === e.pointerId)
					motion.current = null;
				setNibVisible(false);
				if (activeSideButtonRef.current?.pointerId === e.pointerId) {
					activeSideButtonRef.current = null;
					if (sidePill.current) sidePill.current.hidden = true;
				}
			}}
			onContextMenuCapture={(e) => {
				if (e.target instanceof Element && e.target.closest(".spatial-badge"))
					return;
				if (!selectionLifted && !isNativeSelectionDragActive()) return;
				e.preventDefault();
				e.stopPropagation();
			}}
			onAuxClickCapture={(e) => {
				e.preventDefault();
				e.stopPropagation();
			}}
			onKeyDown={(e) => {
				if (
					[
						"ArrowDown",
						"ArrowUp",
						"ArrowLeft",
						"ArrowRight",
						"PageDown",
						"PageUp",
						"Home",
						"End",
						" ",
						"+",
						"-",
						"=",
						"0",
					].includes(e.key)
				) {
					cameraMotionRef.current?.cancel();
				}
				if (
					e.key === "Escape" &&
					(mathAnswerRef.current || mathRequest.current)
				) {
					e.preventDefault();
					e.stopPropagation();
					if (editingMath) setEditingMath(false);
					else dismissMathAnswer();
				} else if (
					(e.key === "Tab" || e.key === "Enter") &&
					e.target === e.currentTarget &&
					!editingMath &&
					!e.shiftKey &&
					!e.ctrlKey &&
					!e.altKey &&
					!e.metaKey &&
					mathAnswerRef.current?.kind === "resolved"
				) {
					e.preventDefault();
					e.stopPropagation();
					acceptMathAnswer(mathAnswerRef.current);
				} else if (e.key === "Tab" && mathAnswerRef.current)
					e.stopPropagation();
			}}
			onDoubleClickCapture={(e) => {
				const pointer = lastCanvasPointer.current;
				if (
					disabled ||
					(pointer && (pointer.type !== "mouse" || pointer.moved)) ||
					gesture.current
				) {
					e.stopPropagation();
					return;
				}
				const fromRoot = e.target === root.current;
				const fromSelection =
					e.target instanceof Element &&
					e.target.matches(".ink-selection-interior");
				let pointHits:
					| ReturnType<CanvasEntitySpatialIndex["queryPoint"]>
					| undefined;
				const getPointHits = (at: Point) =>
					(pointHits ??= entityIndex.queryPoint(at));
				if ((fromRoot || fromSelection) && !pickingLinkTarget) {
					const at = world(local(e), liveCamera.current);
					const hits = getPointHits(at);
					const hit = topObject(
						backgroundCardsInPaintOrder(hits),
						at,
						imageLayer,
					);
					if (hit && "w" in hit && !topObject(hits.notes, at, noteLayer)) {
						e.preventDefault();
						e.stopPropagation();
						openPageFrame(hit);
						return;
					}
				}
				if (editsBlocked) {
					e.stopPropagation();
					return;
				}
				if (e.target !== root.current) return;
				const at = world(local(e), liveCamera.current);
				const editableNotes = getPointHits(at).notes.filter((note) =>
					canEdit(noteLayer(note)),
				);
				const hitNote = [...editableNotes]
					.reverse()
					.find((note) => pointInPolygon(at, objectCorners(note)));
				if (hitNote) setNoteId(hitNote.id);
				else makeNote(at);
			}}
			onDragOver={(e) => {
				if (isNativeSelectionDragActive()) return;
				if (
					!editsBlocked &&
					!finite &&
					linkContext &&
					e.dataTransfer.types.includes(PDF_PAGE_FRAME_MIME)
				) {
					e.preventDefault();
					e.dataTransfer.dropEffect = "copy";
				}
				if (
					e.dataTransfer.types.includes("Files") ||
					(!editsBlocked && e.dataTransfer.types.includes(DOC_REF_MIME))
				)
					e.preventDefault();
			}}
			onDrop={drop}
		>
			{paper && (
				<canvas
					ref={paperCanvas}
					className="ink-paper-canvas"
					style={finiteCanvasStyle}
					{...canvasProps}
				/>
			)}
			{layerElements}
			{showQuoteCards && worldOverscanBounds && (
				<div className="ink-object-world" style={{ transform: worldTransform }}>
					<BlockQuoteLayer
						targetId={targetId}
						paneId={paneId}
						zoom={zoom}
						readOnly={editsBlocked || guest}
						worldBounds={worldOverscanBounds}
						includeAll={pickingLinkTarget}
						pinnedBounds={focus?.bbox}
					/>
				</div>
			)}
			{roomConnected && (
				<CollabOverlay
					targetId={targetId}
					camera={objectCamera}
					pendingCamera={pendingOverlayCamera}
					viewport={viewport}
					darkPaper={darkPaper}
				/>
			)}
			{palmRejectionHintVisible && palmRejectionEnabled && !readOnly && (
				<LiquidSurface
					tier="control"
					bucket="lg-refract-pill-sm"
					className="ink-palm-rejection-hint"
					role="status"
					data-palm-rejection-hint="true"
					onPointerDown={(event) => event.stopPropagation()}
					onPointerUp={(event) => event.stopPropagation()}
				>
					<span className="ink-palm-rejection-hint-text">
						{t("canvas.palmHint")}
					</span>
					<button
						type="button"
						className="ink-palm-rejection-hint-action"
						onClick={() => {
							useInkStore
								.getState()
								.setStylusSettings({ palmRejection: false });
							hidePalmRejectionHint();
						}}
					>
						{t("canvas.palmHintAction")}
					</button>
					<button
						type="button"
						className="ink-palm-rejection-hint-close"
						aria-label={t("canvas.palmHintClose")}
						title={t("canvas.palmHintClose")}
						onClick={() => {
							palmHint.dismiss();
							hidePalmRejectionHint();
						}}
					>
						×
					</button>
				</LiquidSurface>
			)}
			{stylusHint && (
				<LiquidSurface
					tier="control"
					bucket="lg-refract-pill-sm"
					className="ink-stylus-hint"
					role="status"
				>
					<span>
						{stylusHint === "ink-hint"
							? WINDOWS_INK_HINT
							: `鼠标绘制已关闭。${WINDOWS_INK_HINT}`}
					</span>
					{stylusHint === "allow-hint" && (
						<button
							type="button"
							onPointerDown={(event) => event.stopPropagation()}
							onClick={() => {
								useInkStore
									.getState()
									.setStylusSettings({ allowMouseAndTouchDraw: true });
								setStylusHint(null);
							}}
						>
							允许鼠标绘制
						</button>
					)}
					<button
						type="button"
						onPointerDown={(event) => event.stopPropagation()}
						onClick={() => {
							permanentlyDismissStylusHint();
							stylusHintPreference.current =
								readStylusHintPreference(localStorage);
							setStylusHint(null);
						}}
					>
						不再提醒
					</button>
					<button
						type="button"
						aria-label="暂不处理"
						title="暂不处理"
						onPointerDown={(event) => event.stopPropagation()}
						onClick={() => {
							const key =
								stylusHint === "allow-hint"
									? STYLUS_ALLOW_HINT_STORAGE_KEY
									: undefined;
							coolDownStylusHint(Date.now(), localStorage, key);
							if (key)
								allowHintPreference.current = readStylusHintPreference(
									localStorage,
									key,
								);
							else
								stylusHintPreference.current =
									readStylusHintPreference(localStorage);
							setStylusHint(null);
						}}
					>
						暂不处理
					</button>
					<button
						type="button"
						aria-label="关闭"
						title="关闭"
						onPointerDown={(event) => event.stopPropagation()}
						onClick={() => {
							const key =
								stylusHint === "allow-hint"
									? STYLUS_ALLOW_HINT_STORAGE_KEY
									: undefined;
							coolDownStylusHint(Date.now(), localStorage, key);
							if (key)
								allowHintPreference.current = readStylusHintPreference(
									localStorage,
									key,
								);
							else
								stylusHintPreference.current =
									readStylusHintPreference(localStorage);
							setStylusHint(null);
						}}
					>
						×
					</button>
				</LiquidSurface>
			)}
			{hasSelection && (
				<canvas
					ref={selectionCanvas}
					className="ink-static-canvas ink-selected-strokes"
					style={finiteCanvasStyle ? ({
						"--selected-ink-viewport-width": `${finiteCanvasStyle.width}px`,
						"--selected-ink-viewport-height": `${finiteCanvasStyle.height}px`,
					} as React.CSSProperties) : undefined}
					aria-hidden="true"
				/>
			)}
			{focus?.bbox && (
				<div
					key={focus.nonce}
					className="ink-search-focus"
					aria-hidden="true"
					style={{
						left: camera.x + focus.bbox.minX * zoom - 3,
						top: camera.y + focus.bbox.minY * zoom - 3,
						width: (focus.bbox.maxX - focus.bbox.minX) * zoom + 6,
						height: (focus.bbox.maxY - focus.bbox.minY) * zoom + 6,
					}}
					onAnimationEnd={() => clearSearchFocus(focus.nonce)}
				/>
			)}
			{linkContext && showSpatialLinks && worldOverscanBounds && (
				<div className="ink-object-world" style={{ transform: worldTransform }}>
					<SpatialLinkLayer
						targetId={targetId}
						workspaceId={linkContext.workspaceId}
						resources={linkContext.resources}
						allDocs={linkContext.allDocs}
						frameWidth={viewport.width}
						frameHeight={viewport.height}
						zoom={zoom}
						worldSpace
						viewportCull
						worldBounds={worldOverscanBounds}
						getLiveZoom={getLiveZoom}
						hideClipLinks
						onBadgeClick={jumpToLink}
						previewTransforms={anchorPreview}
						editable={!editsBlocked}
					/>
				</div>
			)}
			{pickingLinkTarget && (
				<div
					className="ink-link-pick-overlay"
					data-link-pick-target={targetId}
					aria-label={reboxMode ? "重框选关联范围" : "选择关联目标区域"}
					onPointerDown={(e) => {
						if (e.button !== 0 || linkPick) return;
						e.preventDefault();
						e.stopPropagation();
						capturePointerSafely(e.currentTarget, e.pointerId);
						const p = local(e);
						setLinkPick({ start: p, end: p, pointerId: e.pointerId });
					}}
					onPointerMove={(e) => {
						if (linkPick?.pointerId === e.pointerId)
							setLinkPick({ ...linkPick, end: local(e) });
					}}
					onPointerUp={(e) => {
						if (!linkPick || linkPick.pointerId !== e.pointerId) return;
						e.stopPropagation();
						setLinkPick(null);
						const end = local(e);
						const a = world(linkPick.start, liveCamera.current);
						const b = world(end, liveCamera.current);
						const dragged =
							Math.hypot(end.x - linkPick.start.x, end.y - linkPick.start.y) >=
							6;
						if (reboxMode) {
							if (
								dragged &&
								Math.abs(a.x - b.x) > 0 &&
								Math.abs(a.y - b.y) > 0 &&
								useInkStore
									.getState()
									.commitSpatialLinkRebox(targetId, computePointsBBox([a, b]))
							)
								notify("已更新关联范围");
							return;
						}
						if (!linkContext) return;
						const bbox = dragged
							? computePointsBBox([a, b])
							: regionAroundPoint(
									a.x,
									a.y,
									LINK_CLICK_SIZE.width,
									LINK_CLICK_SIZE.height,
								);
						const anchor = {
							docId: documentIdForTarget(targetId),
							targetId,
							bbox,
							kind: "canvas-selection" as const,
						};
						linkContext.linkRegion(
							anchor,
							formatSpatialAnchorLabel(
								anchor,
								linkContext.resources,
								linkContext.allDocs,
							),
						);
					}}
					onPointerCancel={() => setLinkPick(null)}
					onLostPointerCapture={() => setLinkPick(null)}
				>
					{linkPick && (
						<div
							className="ink-link-pick-rect"
							style={{
								left: Math.min(linkPick.start.x, linkPick.end.x),
								top: Math.min(linkPick.start.y, linkPick.end.y),
								width: Math.abs(linkPick.end.x - linkPick.start.x),
								height: Math.abs(linkPick.end.y - linkPick.start.y),
							}}
						/>
					)}
				</div>
			)}
			<div className="ink-nib" ref={nib} />
			<div
				className="lg-control ink-canvas-pill ink-side-pill"
				ref={sidePill}
				aria-hidden="true"
				hidden
			/>
			<div
				className="lg-control ink-canvas-pill ink-snap-pill"
				ref={snapPill}
				aria-hidden="true"
				hidden
			/>
			{blockedLayerNotice && (
				<div
					className="lg-control ink-layer-block-notice"
					role="status"
					data-layer-block-notice="true"
					onPointerDown={(event) => event.stopPropagation()}
					onPointerUp={(event) => event.stopPropagation()}
				>
					<span className="ink-layer-block-notice-text">
						{`「${blockedLayerNotice.layerName}」图层${
							!blockedLayerNotice.visible && blockedLayerNotice.locked
								? "已隐藏并锁定"
								: blockedLayerNotice.locked
									? "已锁定"
									: "已隐藏"
						}，无法书写`}
					</span>
					<button
						type="button"
						className="ink-layer-block-notice-action"
						data-layer-restore-btn="true"
						onClick={() => {
							const restored = useInkStore
								.getState()
								.restoreLayerWritable(
									blockedLayerNotice.layerId,
									blockedLayerNotice.docId,
								);
							setBlockedLayerNotice(null);
							if (restored)
								notify(`已恢复「${blockedLayerNotice.layerName}」图层`);
						}}
					>
						{!blockedLayerNotice.visible && blockedLayerNotice.locked
							? "显示并解锁"
							: blockedLayerNotice.locked
								? "解锁图层"
								: "显示图层"}
					</button>
					<button
						type="button"
						className="ink-layer-block-notice-close"
						aria-label="关闭提示"
						onClick={() => setBlockedLayerNotice(null)}
					>
						×
					</button>
				</div>
			)}
			{mathWavePosition && (
				<div
					className="ink-math-wave-bar"
					role="status"
					aria-label="正在识别算式"
					style={{ left: mathWavePosition.x, top: mathWavePosition.y + 5 }}
				/>
			)}
			{mathAnswer && mathPosition && (
				<LiquidSurface
					tier="control"
					bucket="lg-refract-pill-sm"
					className="ink-canvas-pill ink-math-answer ink-math-bubble"
					role="group"
					aria-label="手写算式答案"
					data-kind={mathAnswer.kind}
					data-placement={mathPosition.placement}
					data-editing={editingMath || undefined}
					style={{
						maxWidth:
							mathPosition.placement === "right"
								? Math.min(mathBubbleWidth, viewport.width - mathPosition.left)
								: mathBubbleWidth,
						left: mathPosition.left,
						top: mathPosition.top,
					}}
					onPointerDown={(e) => e.stopPropagation()}
				>
					{editingMath ? (
						<>
							<MathAnswerEditor
								expression={
									mathAnswer.kind === "resolved"
										? mathAnswer.expression
										: (mathAnswer.recognizedExpression ?? "")
								}
								onResolve={(evaluation) => {
									if (
										mathAnswerRef.current === mathAnswer &&
										mathInputIsCurrent(mathAnswer.input, mathAnswer.layerId)
									) {
										resolveMathAnswer(mathAnswer, evaluation);
									}
								}}
							/>
							<DismissMathAnswerButton onDismiss={dismissMathAnswer} />
						</>
					) : (
						<MathAnswerConfirmation
							answer={mathAnswer}
							onToggle={toggleMathAnswerFormat}
							onAccept={acceptMathAnswer}
							onEdit={() => setEditingMath(true)}
							onDismiss={dismissMathAnswer}
						/>
					)}
				</LiquidSurface>
			)}
			{liftGhostUrl && selectionLift.current?.preview && (
				<div ref={liftGhost} className="ink-lift-ghost" aria-hidden="true">
					<img
						src={liftGhostUrl}
						alt=""
						draggable={false}
						onError={cancelSelectionLift}
						onLoad={(event) => {
							const image = event.currentTarget;
							if (image.naturalWidth && image.naturalHeight)
								image.parentElement?.style.setProperty(
									"aspect-ratio",
									image.naturalWidth + " / " + image.naturalHeight,
								);
							const session = selectionLift.current;
							if (session && isSelectionLiftCurrent(session))
								positionLiftGhost(session.point.x, session.point.y);
						}}
					/>
				</div>
			)}
			{hasSelection && box && (
				<SelectionBox
					box={box}
					targetId={targetId}
					camera={camera}
					preview={transform?.matrix ?? identity}
					snapGuides={transform?.snapGuides}
					toolbarTop={!finite && workspaceId ? 146 : undefined}
					anchors={selectedAnchors}
					selection={selection}
					rotationDegrees={transform?.angle ?? null}
					isTransforming={Boolean(transform)}
					scalePercent={
						transform?.scale == null ? null : Math.round(transform.scale * 100)
					}
					onStart={startTransform}
					viewport={viewport}
					lockStrokeWidth={selectionLockStrokeWidth}
					onToggleLockStrokeWidth={() =>
						useInkStore
							.getState()
							.setSelectionLockStrokeWidth(!selectionLockStrokeWidth)
					}
					onFlipHorizontal={() => flipSelection("horizontal")}
					onFlipVertical={() => flipSelection("vertical")}
					brushDraft={brushDraft}
					onBrushPreview={setBrushDraft}
					onBrushChange={(patch) => {
						setBrushDraft(null);
						useInkStore.getState().updateSelectedStrokesBrush(
							targetId,
							reportedStrokes.map((stroke) => stroke.id),
							patch,
						);
					}}
					onCrop={() =>
						setCrop({ image: selection.images[0], region: fullCrop })
					}
					onDuplicate={duplicate}
					onCopy={copy}
					onCut={selectedAnchors.length ? undefined : cut}
					onDelete={remove}
					lifted={selectionLifted}
					onEditNote={(id) => {
						setSelectionIds([], { recordHistory: false });
						setNoteId(id);
					}}
					onDocRefUpdate={updateDocRef}
					onKeepForeground={() => {
						setSelectionIds(foregroundSelectionIds(selection));
						root.current?.focus({ preventScroll: true });
					}}
					onEmbedBlock={
						!finite && workspaceId && !guest
							? () => {
									void embedCanvasSelection(workspaceId, targetId, box).then(
										() => setSelectionIds([], { recordHistory: false }),
										() => notify("无法嵌入块文档"),
									);
								}
							: undefined
					}
					onTransfer={transfer}
					onLink={
						linkContext && linkableBounds
							? () => {
									const elementIds = selectedElementIds(linkableSelection);
									const source = {
										docId: documentIdForTarget(targetId),
										targetId,
										bbox: linkableBounds,
										kind: "canvas-selection" as const,
										elementIds,
									};
									useInkStore
										.getState()
										.startLinkingDraft({
											workspaceId: linkContext.workspaceId,
											source,
											suggestedLabel: formatSpatialAnchorLabel(
												source,
												linkContext.resources,
												linkContext.allDocs,
											),
										});
									setSelectionIds([], { recordHistory: false });
								}
							: undefined
					}
				/>
			)}
			{crop && cropCorners && cropPolygon && (
				<div className="ink-crop">
					<svg
						aria-label="裁剪区域"
						onPointerDown={(e) => {
							e.stopPropagation();
							cropStart.current = cropPoint(
								crop.image,
								world(local(e), liveCamera.current),
							);
							capturePointerSafely(e.currentTarget, e.pointerId);
						}}
						onPointerMove={(e) => {
							if (!cropStart.current) return;
							const bounds = computePointsBBox([
								cropStart.current,
								cropPoint(crop.image, world(local(e), liveCamera.current)),
							]);
							if (
								bounds.maxX - bounds.minX > 0.01 &&
								bounds.maxY - bounds.minY > 0.01
							) {
								setCrop({
									...crop,
									region: {
										x: bounds.minX,
										y: bounds.minY,
										width: bounds.maxX - bounds.minX,
										height: bounds.maxY - bounds.minY,
									},
								});
							}
						}}
						onPointerUp={() => {
							cropStart.current = null;
						}}
						onLostPointerCapture={() => {
							cropStart.current = null;
						}}
					>
						<polygon
							points={cropCorners.map((p) => `${p.x},${p.y}`).join(" ")}
							className="ink-crop-source"
						/>
						<polygon
							points={cropPolygon.map((p) => `${p.x},${p.y}`).join(" ")}
							className="ink-crop-region"
						/>
					</svg>
					<LiquidSurface
						tier="control"
						bucket="lg-refract-pill-sm"
						className="ink-selection-actions"
						style={{
							left: viewport.width / 2,
							top: clampCropActionBarTop(
								Math.min(...cropCorners.map((p) => p.y)) - 10,
								viewport.height,
							),
						}}
					>
						<button type="button" onClick={applyCrop}>
							应用裁剪
						</button>
						<button type="button" onClick={() => setCrop(null)}>
							取消
						</button>
					</LiquidSurface>
				</div>
			)}
		</div>
	);
}
