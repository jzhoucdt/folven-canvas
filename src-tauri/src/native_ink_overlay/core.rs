use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasher, RandomState};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    OnceLock,
};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectF {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayCamera {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
    pub dpr: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayBrushConfig {
    pub tool: String,
    pub color: String,
    pub size: f64,
    pub opacity: f64,
    pub pressure_gamma: f64,
    pub engine_version: u8,
    pub aspect: f64,
    pub nib_angle_deg: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayConfig {
    pub enabled: bool,
    pub window_focused: bool,
    pub modal_open: bool,
    pub space_held: bool,
    pub viewport: RectF,
    pub exclusion_rects: Vec<RectF>,
    pub camera: OverlayCamera,
    pub brush: OverlayBrushConfig,
    pub target_id: String,
    pub layer_id: String,
    pub dark_paper: bool,
    pub ack_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedPenPoint {
    pub x: f64,
    pub y: f64,
    pub pressure: f64,
    pub tilt_x: f64,
    pub tilt_y: f64,
    pub timestamp: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeInkStrokePayload {
    pub stroke_id: String,
    pub target_id: String,
    pub layer_id: String,
    pub brush: OverlayBrushConfig,
    pub camera: OverlayCamera,
    pub points: Vec<CapturedPenPoint>,
    pub cancelled: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    pub supported: bool,
    pub enabled: bool,
    pub active: bool,
    pub visible: bool,
    pub active_stroke_id: Option<String>,
    pub pending_ack_count: usize,
}

pub fn is_overlay_eligible(config: &OverlayConfig) -> bool {
    config.enabled
        && config.window_focused
        && !config.modal_open
        && !config.space_held
        && config.viewport.width.is_finite()
        && config.viewport.width > 1.0
        && config.viewport.height.is_finite()
        && config.viewport.height > 1.0
        && config.camera.zoom.is_finite()
        && config.camera.zoom > 0.0
        && config.camera.dpr.is_finite()
        && config.camera.dpr > 0.0
        && matches!(
            config.brush.tool.as_str(),
            "fountain" | "gel" | "ballpoint" | "pencil"
        )
        && config.brush.opacity >= 0.99
}

/// Keep styles the software rasterizer cannot display on the WebView input path.
pub fn can_capture_ink(config: &OverlayConfig) -> bool {
    is_overlay_eligible(config)
        && [
            config.viewport.x,
            config.viewport.y,
            config.camera.x,
            config.camera.y,
        ]
        .into_iter()
        .all(f64::is_finite)
        && Nib::new(&config.brush, &config.camera, config.dark_paper).is_some()
}

const PEN_PROXIMITY_TIMEOUT: Duration = Duration::from_millis(400);
const NON_TIP_PEN_COOLDOWN: Duration = Duration::from_millis(500);

#[derive(Default)]
pub struct CatcherArming {
    can_capture_ink: bool,
    deadline: Option<Instant>,
    suppressed_until: Option<Instant>,
}

impl CatcherArming {
    pub fn set_can_capture_ink(&mut self, can_capture_ink: bool) {
        self.can_capture_ink = can_capture_ink;
        if !can_capture_ink {
            self.deadline = None;
        }
    }

    pub fn on_pen_proximity(&mut self, now: Instant) {
        if self.can_capture_ink && self.suppressed_until.is_none_or(|until| now >= until) {
            self.suppressed_until = None;
            self.deadline = Some(now + PEN_PROXIMITY_TIMEOUT);
        }
    }

    pub fn on_non_tip_pen_flag(&mut self, now: Instant) {
        self.deadline = None;
        self.suppressed_until = Some(now + NON_TIP_PEN_COOLDOWN);
    }

    pub fn on_non_pen_input(&mut self) {
        self.deadline = None;
    }

    pub fn on_pen_leave(&mut self) {
        self.deadline = None;
        self.suppressed_until = None;
    }

    pub fn on_proximity_timeout(&mut self, now: Instant, active_stroke: bool) {
        if self.deadline.is_some_and(|deadline| now >= deadline) {
            self.deadline = active_stroke.then(|| now + PEN_PROXIMITY_TIMEOUT);
        }
    }

    pub fn is_armed(&self) -> bool {
        self.deadline.is_some()
    }

    pub fn deadline(&self) -> Option<Instant> {
        self.deadline
    }
}

impl RectF {
    fn contains(self, x: f64, y: f64) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width && y < self.y + self.height
    }
}

pub fn is_point_in_active_viewport(x: f64, y: f64, viewport: &RectF, exclusions: &[RectF]) -> bool {
    viewport.contains(x, y) && !exclusions.iter().any(|rect| rect.contains(x, y))
}

pub fn client_to_world(x: f64, y: f64, viewport: &RectF, camera: &OverlayCamera) -> (f64, f64) {
    let local_x = x - viewport.x;
    let local_y = y - viewport.y;
    (
        (local_x - camera.x) / camera.zoom,
        (local_y - camera.y) / camera.zoom,
    )
}

pub fn world_to_local(x: f64, y: f64, camera: &OverlayCamera) -> (f64, f64) {
    (x * camera.zoom + camera.x, y * camera.zoom + camera.y)
}

pub fn world_to_physical(x: f64, y: f64, camera: &OverlayCamera) -> (f64, f64) {
    let (x, y) = world_to_local(x, y, camera);
    (x * camera.dpr, y * camera.dpr)
}

struct ActiveStroke {
    pointer_id: u32,
    payload: NativeInkStrokePayload,
}

struct PendingAck {
    payload: NativeInkStrokePayload,
    finished_at_ms: u64,
}

#[derive(Default)]
pub struct OverlayEngine {
    config: Option<OverlayConfig>,
    active: Option<ActiveStroke>,
    pending_acks: VecDeque<PendingAck>,
    surface: Option<SurfaceCursor>,
}

impl OverlayEngine {
    pub fn config(&self) -> Option<&OverlayConfig> {
        self.config.as_ref()
    }

    pub fn configure(&mut self, config: OverlayConfig) {
        let moved = self.config.as_ref().is_some_and(|previous| {
            previous.target_id != config.target_id
                || previous.viewport != config.viewport
                || camera_changed(previous.camera, config.camera)
        });
        let captured_camera_moved = self
            .active
            .iter()
            .map(|stroke| stroke.payload.camera)
            .chain(self.pending_acks.iter().map(|stroke| stroke.payload.camera))
            .any(|camera| camera_changed(camera, config.camera));
        if moved || captured_camera_moved || !can_capture_ink(&config) {
            self.cancel();
        } else if self.config.as_ref().is_some_and(|previous| {
            previous.exclusion_rects != config.exclusion_rects
                || previous.dark_paper != config.dark_paper
        }) {
            self.invalidate_surface();
        }
        self.config = Some(config);
    }

    pub fn begin_stroke(&mut self, pointer_id: u32, point: CapturedPenPoint, now_ms: u64) -> bool {
        let Some(config) = self
            .config
            .as_ref()
            .filter(|config| can_capture_ink(config))
        else {
            return false;
        };
        let Some(point) = normalized_point(point) else {
            return false;
        };
        if self.active.is_some() {
            return false;
        }
        self.active = Some(ActiveStroke {
            pointer_id,
            payload: NativeInkStrokePayload {
                stroke_id: next_stroke_id(now_ms),
                target_id: config.target_id.clone(),
                layer_id: config.layer_id.clone(),
                brush: config.brush.clone(),
                camera: config.camera,
                points: vec![point],
                cancelled: false,
            },
        });
        true
    }

    pub fn append_points(&mut self, pointer_id: u32, points: Vec<CapturedPenPoint>) {
        let Some(active) = self
            .active
            .as_mut()
            .filter(|active| active.pointer_id == pointer_id)
        else {
            return;
        };
        for point in points.into_iter().filter_map(normalized_point) {
            if active
                .payload
                .points
                .last()
                .is_none_or(|previous| point.timestamp >= previous.timestamp && point != *previous)
            {
                active.payload.points.push(point);
            }
        }
    }

    pub fn finish_stroke(
        &mut self,
        pointer_id: u32,
        final_points: Vec<CapturedPenPoint>,
        cancelled: bool,
        now_ms: u64,
    ) -> Option<NativeInkStrokePayload> {
        self.append_points(pointer_id, final_points);
        let active = self
            .active
            .take_if(|active| active.pointer_id == pointer_id)?;
        if cancelled || active.payload.points.is_empty() {
            self.invalidate_surface();
            return None;
        }
        let payload = active.payload.clone();
        self.pending_acks.push_back(PendingAck {
            payload: active.payload,
            finished_at_ms: now_ms,
        });
        Some(payload)
    }

    pub fn ack_stroke(&mut self, stroke_id: &str) -> bool {
        if let Some(index) = self
            .pending_acks
            .iter()
            .position(|pending| pending.payload.stroke_id == stroke_id)
        {
            self.pending_acks.remove(index);
            self.invalidate_surface();
        }
        !self.has_ink()
    }

    pub fn expire_stale_acks(&mut self, now_ms: u64) -> bool {
        let ack_timeout_ms = self.ack_timeout_ms();
        let before = self.pending_acks.len();
        self.pending_acks
            .retain(|pending| now_ms.saturating_sub(pending.finished_at_ms) < ack_timeout_ms);
        if self.pending_acks.len() == before {
            return false;
        }
        self.invalidate_surface();
        true
    }

    pub fn next_ack_deadline_ms(&self) -> Option<u64> {
        self.pending_acks
            .front()
            .map(|pending| pending.finished_at_ms.saturating_add(self.ack_timeout_ms()))
    }

    pub fn cancel(&mut self) {
        self.active = None;
        self.pending_acks.clear();
        self.invalidate_surface();
    }

    pub fn status(&self) -> OverlayStatus {
        OverlayStatus {
            supported: true,
            enabled: self.config.as_ref().is_some_and(|config| config.enabled),
            active: self.active.is_some(),
            visible: self.has_ink(),
            active_stroke_id: self
                .active
                .as_ref()
                .map(|active| active.payload.stroke_id.clone()),
            pending_ack_count: self.pending_acks.len(),
        }
    }

    pub fn invalidate_surface(&mut self) {
        self.surface = None;
    }

    pub fn render(&mut self, pixels: &mut [u8], width: usize, height: usize) -> bool {
        self.render_dirty(pixels, width, height).is_some()
    }

    /// Paints new capsules in place and returns (left, top, right, bottom) in physical pixels.
    /// The right and bottom edges are exclusive.
    /// Call invalidate_surface before pointing this engine at a new DIB.
    pub fn render_dirty(
        &mut self,
        pixels: &mut [u8],
        width: usize,
        height: usize,
    ) -> Option<(usize, usize, usize, usize)> {
        if width == 0
            || height == 0
            || width
                .checked_mul(height)
                .and_then(|area| area.checked_mul(4))
                != Some(pixels.len())
        {
            return None;
        }
        let reset = self
            .surface
            .as_ref()
            .is_none_or(|surface| surface.size != (width, height));
        let dirty = reset.then_some(PixelRect {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        });
        if reset {
            pixels.fill(0);
            self.surface = Some(SurfaceCursor {
                size: (width, height),
                last: None,
            });
        }
        let (Some(config), Some(surface)) = (&self.config, &mut self.surface) else {
            return dirty.map(PixelRect::bounds);
        };
        let latest = self
            .active
            .as_ref()
            .map(|stroke| &stroke.payload)
            .or_else(|| self.pending_acks.back().map(|stroke| &stroke.payload));
        if let (Some(stroke), Some(cursor)) = (latest, &surface.last) {
            if cursor.id == stroke.stroke_id && cursor.count == stroke.points.len() {
                return None;
            }
        }

        let exclusions = compute_physical_exclusion_rects(
            config.viewport,
            &config.exclusion_rects,
            config.camera.dpr,
            surface.size,
        );
        let strokes = self
            .pending_acks
            .iter()
            .map(|pending| &pending.payload)
            .chain(self.active.iter().map(|active| &active.payload));
        let skip = surface.last.as_ref().map_or(0, |last| {
            strokes
                .clone()
                .position(|stroke| stroke.stroke_id == last.id)
                .unwrap_or(0)
        });
        let mut target = PixelTarget {
            pixels,
            size: surface.size,
            exclusions: &exclusions,
            dirty,
        };
        for stroke in strokes.skip(skip) {
            if surface
                .last
                .as_ref()
                .is_none_or(|last| last.id != stroke.stroke_id)
            {
                surface.last = Some(StrokeCursor::new(
                    stroke.stroke_id.clone(),
                    surface.last.is_some(),
                ));
            }
            if let Some(cursor) = &mut surface.last {
                cursor.draw(stroke, config.dark_paper, &mut target);
            }
        }
        target.dirty.map(PixelRect::bounds)
    }

    fn ack_timeout_ms(&self) -> u64 {
        self.config
            .as_ref()
            .and_then(|config| config.ack_timeout_ms)
            .unwrap_or(500)
            .clamp(100, 5000)
    }

    pub fn has_ink(&self) -> bool {
        self.active.is_some() || !self.pending_acks.is_empty()
    }
}

fn camera_changed(a: OverlayCamera, b: OverlayCamera) -> bool {
    [(a.x, b.x), (a.y, b.y), (a.zoom, b.zoom), (a.dpr, b.dpr)]
        .into_iter()
        .any(|(old, new)| (old - new).abs() > 1e-4)
}

fn next_stroke_id(now_ms: u64) -> String {
    static IDS: AtomicU64 = AtomicU64::new(0);
    static SEED: OnceLock<RandomState> = OnceLock::new();
    let sequence = IDS.fetch_add(1, Ordering::Relaxed);
    let prefix = SEED.get_or_init(RandomState::new).hash_one(now_ms);
    format!("native-ink-{prefix:016x}-{sequence:x}")
}

fn normalized_point(mut point: CapturedPenPoint) -> Option<CapturedPenPoint> {
    if !(point.x.is_finite() && point.y.is_finite() && point.timestamp.is_finite()) {
        return None;
    }
    point.pressure = if point.pressure.is_finite() {
        point.pressure.clamp(0.0, 1.0)
    } else {
        0.5
    };
    point.tilt_x = if point.tilt_x.is_finite() {
        point.tilt_x.clamp(-90.0, 90.0)
    } else {
        0.0
    };
    point.tilt_y = if point.tilt_y.is_finite() {
        point.tilt_y.clamp(-90.0, 90.0)
    } else {
        0.0
    };
    Some(point)
}

struct SurfaceCursor {
    size: (usize, usize),
    last: Option<StrokeCursor>,
}

struct StrokeCursor {
    id: String,
    count: usize,
    last: Option<NibSample>,
    coverage: Coverage,
}

impl StrokeCursor {
    fn new(id: String, has_underlay: bool) -> Self {
        Self {
            id,
            count: 0,
            last: None,
            coverage: if has_underlay {
                Coverage::Over(HashMap::new())
            } else {
                Coverage::Transparent
            },
        }
    }

    fn draw(
        &mut self,
        stroke: &NativeInkStrokePayload,
        dark_paper: bool,
        target: &mut PixelTarget,
    ) {
        let Some(nib) = Nib::new(&stroke.brush, &stroke.camera, dark_paper) else {
            self.count = stroke.points.len();
            return;
        };
        for point in &stroke.points[self.count..] {
            let sample = nib.sample(*point, &stroke.camera, self.last);
            target.capsule(
                &nib,
                self.last.unwrap_or(sample),
                sample,
                &mut self.coverage,
            );
            self.last = Some(sample);
        }
        self.count = stroke.points.len();
    }
}

struct Nib {
    rgb: [u8; 3],
    opacity: f64,
    base_radius: f64,
    pressure_gamma: f64,
    thinning: f64,
    aspect: f64,
    sine: f64,
    cosine: f64,
}

#[derive(Clone, Copy)]
struct NibSample {
    x: f64,
    y: f64,
    radius: f64,
    pressure: f64,
    timestamp: f64,
}

impl Nib {
    fn new(brush: &OverlayBrushConfig, camera: &OverlayCamera, dark_paper: bool) -> Option<Self> {
        let mut rgb = parse_color(&brush.color)?;
        if dark_paper && brush.color.trim_start().starts_with('#') {
            rgb = adapt_dark_ink(rgb);
        }
        let (scale, thinning) = match brush.tool.as_str() {
            "fountain" => (1.02, 0.50),
            "gel" => (1.04, 0.24),
            "ballpoint" => (1.00, 0.10),
            _ => (1.00, 0.50),
        };
        let base_radius = brush.size * camera.zoom * camera.dpr * scale * 0.5;
        if !(base_radius.is_finite()
            && base_radius > 0.0
            && brush.nib_angle_deg.is_finite()
            && brush.aspect.is_finite()
            && brush.aspect > 0.0)
        {
            return None;
        }
        let (sine, cosine) = brush.nib_angle_deg.to_radians().sin_cos();
        Some(Self {
            rgb,
            opacity: brush.opacity.clamp(0.0, 1.0),
            base_radius,
            pressure_gamma: if brush.pressure_gamma.is_finite() && brush.pressure_gamma > 0.0 {
                brush.pressure_gamma
            } else {
                1.0
            },
            thinning,
            aspect: brush.aspect,
            sine,
            cosine,
        })
    }

    fn sample(
        &self,
        point: CapturedPenPoint,
        camera: &OverlayCamera,
        last: Option<NibSample>,
    ) -> NibSample {
        let pressure = last.map_or(point.pressure, |previous| {
            let elapsed = (point.timestamp - previous.timestamp).max(1.0);
            let response = -(-elapsed / 14.0).exp_m1();
            previous.pressure + (point.pressure - previous.pressure) * response
        });
        let adjusted_pressure = pressure.powf(self.pressure_gamma);
        let radius = self.base_radius * (1.0 + self.thinning * (2.0 * adjusted_pressure - 1.0));
        let (x, y) = world_to_physical(point.x, point.y, camera);
        NibSample {
            x,
            y,
            radius,
            pressure,
            timestamp: point.timestamp,
        }
    }

    // Same rotation and minor-axis scaling as buildEllipticalNibOutline.
    fn circularize(&self, x: f64, y: f64) -> (f64, f64) {
        (
            self.cosine * x + self.sine * y,
            (-self.sine * x + self.cosine * y) / self.aspect,
        )
    }
}

fn parse_color(color: &str) -> Option<[u8; 3]> {
    let color = color.trim();
    if let Some(hex) = color.strip_prefix('#').filter(|hex| hex.is_ascii()) {
        let hex = match hex.len() {
            4 if hex[3..].eq_ignore_ascii_case("f") => &hex[..3],
            8 if hex[6..].eq_ignore_ascii_case("ff") => &hex[..6],
            _ => hex,
        };
        return match hex.len() {
            3 => Some([
                u8::from_str_radix(&hex[0..1], 16).ok()? * 17,
                u8::from_str_radix(&hex[1..2], 16).ok()? * 17,
                u8::from_str_radix(&hex[2..3], 16).ok()? * 17,
            ]),
            6 => Some([
                u8::from_str_radix(&hex[0..2], 16).ok()?,
                u8::from_str_radix(&hex[2..4], 16).ok()?,
                u8::from_str_radix(&hex[4..6], 16).ok()?,
            ]),
            _ => None,
        };
    }
    let rgb = color.strip_prefix("rgb(")?.strip_suffix(')')?;
    let mut values = rgb.split(',');
    let mut channels = [0; 3];
    for channel in &mut channels {
        let value: f64 = values.next()?.trim().parse().ok()?;
        if !value.is_finite() {
            return None;
        }
        *channel = value.clamp(0.0, 255.0).round() as u8;
    }
    values.next().is_none().then_some(channels)
}

fn adapt_dark_ink(rgb: [u8; 3]) -> [u8; 3] {
    let [red, green, blue] = rgb.map(f64::from);
    let chroma = red.max(green).max(blue) - red.min(green).min(blue);
    let luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    if chroma > 32.0 || luminance >= 62.0 {
        return rgb;
    }
    // Match strokeRenderer.adaptStrokeColorForSurface for hex colors.
    let lift =
        |channel: f64, target: f64| (target - channel * 0.35).round().clamp(196.0, 248.0) as u8;
    [lift(red, 242.0), lift(green, 244.0), lift(blue, 247.0)]
}

/// Returns half-open physical pixel bounds relative to the viewport origin.
pub fn compute_physical_exclusion_rects(
    viewport: RectF,
    exclusions: &[RectF],
    dpr: f64,
    size: (usize, usize),
) -> Vec<PixelRect> {
    let origin = ((viewport.x * dpr).round(), (viewport.y * dpr).round());
    if !(dpr.is_finite() && dpr > 0.0 && origin.0.is_finite() && origin.1.is_finite()) {
        return Vec::new();
    }
    exclusions
        .iter()
        .filter_map(|&rect| PixelRect::from_exclusion(rect, origin, dpr, size))
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PixelRect {
    pub left: usize,
    pub top: usize,
    pub right: usize,
    pub bottom: usize,
}

impl PixelRect {
    fn from_bounds(
        left: f64,
        top: f64,
        right: f64,
        bottom: f64,
        (width, height): (usize, usize),
    ) -> Self {
        Self {
            left: (left.floor() as usize).min(width),
            top: (top.floor() as usize).min(height),
            right: (right.ceil() as usize).min(width),
            bottom: (bottom.ceil() as usize).min(height),
        }
    }

    fn from_exclusion(
        rect: RectF,
        (origin_x, origin_y): (f64, f64),
        dpr: f64,
        size: (usize, usize),
    ) -> Option<Self> {
        if !(rect.x.is_finite()
            && rect.y.is_finite()
            && rect.width.is_finite()
            && rect.width > 0.0
            && rect.height.is_finite()
            && rect.height > 0.0)
        {
            return None;
        }
        // Round relative to the same integer physical origin as the popup HWND.
        let clipped = Self::from_bounds(
            rect.x * dpr - origin_x,
            rect.y * dpr - origin_y,
            (rect.x + rect.width) * dpr - origin_x,
            (rect.y + rect.height) * dpr - origin_y,
            size,
        );
        (clipped.left < clipped.right && clipped.top < clipped.bottom).then_some(clipped)
    }

    fn contains(self, x: usize, y: usize) -> bool {
        x >= self.left && y >= self.top && x < self.right && y < self.bottom
    }

    fn union(self, other: Self) -> Self {
        Self {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }

    fn bounds(self) -> (usize, usize, usize, usize) {
        (self.left, self.top, self.right, self.bottom)
    }
}

struct PixelTarget<'a> {
    pixels: &'a mut [u8],
    size: (usize, usize),
    exclusions: &'a [PixelRect],
    dirty: Option<PixelRect>,
}

impl PixelTarget<'_> {
    fn capsule(&mut self, nib: &Nib, start: NibSample, end: NibSample, coverage: &mut Coverage) {
        let x_support = nib.cosine.hypot(nib.sine * nib.aspect);
        let y_support = nib.sine.hypot(nib.cosine * nib.aspect);
        let bounds = PixelRect::from_bounds(
            (start.x - start.radius * x_support).min(end.x - end.radius * x_support) - 0.5,
            (start.y - start.radius * y_support).min(end.y - end.radius * y_support) - 0.5,
            (start.x + start.radius * x_support).max(end.x + end.radius * x_support) + 0.5,
            (start.y + start.radius * y_support).max(end.y + end.radius * y_support) + 0.5,
            self.size,
        );
        let (dx, dy) = nib.circularize(end.x - start.x, end.y - start.y);
        let sweep = CircularSweep::new(dx, dy, start.radius, end.radius);
        let mut changed = false;
        for y in bounds.top..bounds.bottom {
            for x in bounds.left..bounds.right {
                if self.exclusions.iter().any(|rect| rect.contains(x, y)) {
                    continue;
                }
                let (px, py) = nib.circularize(x as f64 + 0.5 - start.x, y as f64 + 0.5 - start.y);
                let (normal_x, normal_y, radius) = sweep.nearest(px, py);
                let distance = normal_x.hypot(normal_y);
                // Convert circularized signed distance to coverage in physical pixels.
                let normal_scale = if distance > 0.0 {
                    normal_x.hypot(normal_y / nib.aspect) / distance
                } else {
                    1.0
                };
                let alpha = (0.5 + (radius - distance) / normal_scale).clamp(0.0, 1.0);
                let alpha = (alpha * nib.opacity * 255.0).round() as u8;
                if alpha > 0 {
                    let index = (self.size.0 * y + x) * 4;
                    changed |=
                        coverage.paint(&mut self.pixels[index..index + 4], x, y, alpha, nib.rgb);
                }
            }
        }
        if changed {
            self.dirty = Some(self.dirty.map_or(bounds, |dirty| dirty.union(bounds)));
        }
    }
}

enum CircularSweep {
    Dot {
        x: f64,
        y: f64,
        radius: f64,
    },
    Segment {
        length: f64,
        ux: f64,
        uy: f64,
        radius: f64,
        slope: f64,
        shift: f64,
    },
}

impl CircularSweep {
    fn new(dx: f64, dy: f64, start_radius: f64, end_radius: f64) -> Self {
        let length = dx.hypot(dy);
        let delta = end_radius - start_radius;
        if length <= delta.abs().max(1e-8) {
            return if delta <= 0.0 {
                Self::Dot {
                    x: 0.0,
                    y: 0.0,
                    radius: start_radius,
                }
            } else {
                Self::Dot {
                    x: dx,
                    y: dy,
                    radius: end_radius,
                }
            };
        }
        let slope = delta / length;
        Self::Segment {
            length,
            ux: dx / length,
            uy: dy / length,
            radius: start_radius,
            slope,
            shift: slope / (1.0 - slope * slope).sqrt(),
        }
    }

    fn nearest(&self, x: f64, y: f64) -> (f64, f64, f64) {
        match *self {
            Self::Dot {
                x: cx,
                y: cy,
                radius,
            } => (x - cx, y - cy, radius),
            Self::Segment {
                length,
                ux,
                uy,
                radius,
                slope,
                shift,
            } => {
                // Minimize distance to the center minus its interpolated radius.
                let along = x * ux + y * uy;
                let across = (y * ux - x * uy).abs();
                let s = (along + across * shift).clamp(0.0, length);
                (x - s * ux, y - s * uy, radius + slope * s)
            }
        }
    }
}

const TILE: usize = 16;

#[derive(Clone, Copy, Default)]
struct UnderlayPixel {
    bgra: [u8; 4],
    coverage: u8,
}

enum Coverage {
    Transparent,
    Over(HashMap<(usize, usize), Box<[UnderlayPixel; TILE * TILE]>>),
}

impl Coverage {
    fn paint(
        &mut self,
        dest: &mut [u8],
        x: usize,
        y: usize,
        alpha: u8,
        [r, g, b]: [u8; 3],
    ) -> bool {
        // Use the maximum coverage within a stroke so intersecting capsules do not darken its edges.
        let underlay = match self {
            Self::Transparent => {
                if alpha <= dest[3] {
                    return false;
                }
                [0; 4]
            }
            Self::Over(tiles) => {
                let tile = tiles
                    .entry((x / TILE, y / TILE))
                    .or_insert_with(|| Box::new([UnderlayPixel::default(); TILE * TILE]));
                let pixel = &mut tile[(y % TILE) * TILE + x % TILE];
                if alpha <= pixel.coverage {
                    return false;
                }
                if pixel.coverage == 0 {
                    pixel.bgra.copy_from_slice(dest);
                }
                pixel.coverage = alpha;
                pixel.bgra
            }
        };
        let a = u16::from(alpha);
        for (channel, (color, base)) in dest
            .iter_mut()
            .zip([b, g, r, 255].into_iter().zip(underlay))
        {
            *channel = ((u16::from(color) * a + u16::from(base) * (255 - a) + 127) / 255) as u8;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIZE: usize = 64;

    fn config() -> OverlayConfig {
        OverlayConfig {
            enabled: true,
            window_focused: true,
            modal_open: false,
            space_held: false,
            viewport: RectF {
                x: 10.0,
                y: 20.0,
                width: 64.0,
                height: 64.0,
            },
            exclusion_rects: Vec::new(),
            camera: OverlayCamera {
                x: 0.0,
                y: 0.0,
                zoom: 1.0,
                dpr: 1.0,
            },
            brush: OverlayBrushConfig {
                tool: "fountain".into(),
                color: "#c84".into(),
                size: 20.0,
                opacity: 1.0,
                pressure_gamma: 1.0,
                engine_version: 2,
                aspect: 0.78,
                nib_angle_deg: -27.0,
            },
            target_id: "target".into(),
            layer_id: "layer".into(),
            dark_paper: false,
            ack_timeout_ms: None,
        }
    }

    fn point(x: f64, y: f64, timestamp: f64) -> CapturedPenPoint {
        CapturedPenPoint {
            x,
            y,
            pressure: 0.5,
            tilt_x: 3.0,
            tilt_y: -2.0,
            timestamp,
        }
    }

    fn configured(config: OverlayConfig) -> OverlayEngine {
        let mut engine = OverlayEngine::default();
        engine.configure(config);
        engine
    }

    fn pixel(pixels: &[u8], x: usize, y: usize) -> &[u8] {
        let index = (y * SIZE + x) * 4;
        &pixels[index..index + 4]
    }

    #[test]
    fn pen_proximity_arms_only_when_eligible_and_refreshes_the_deadline() {
        let mut catcher = CatcherArming::default();
        let now = Instant::now();
        catcher.on_pen_proximity(now);
        assert!(!catcher.is_armed());

        catcher.set_can_capture_ink(can_capture_ink(&config()));
        catcher.on_pen_proximity(now);
        assert!(catcher.is_armed());
        assert_eq!(catcher.deadline(), Some(now + Duration::from_millis(400)));

        catcher.on_pen_proximity(now + Duration::from_millis(100));
        assert_eq!(catcher.deadline(), Some(now + Duration::from_millis(500)));
        catcher.on_proximity_timeout(now + Duration::from_millis(499), false);
        assert!(catcher.is_armed());
        catcher.on_proximity_timeout(now + Duration::from_millis(500), false);
        assert!(!catcher.is_armed());
    }

    #[test]
    fn proximity_timeout_keeps_an_active_stroke_armed() {
        let mut catcher = CatcherArming::default();
        let now = Instant::now();
        catcher.set_can_capture_ink(true);
        catcher.on_pen_proximity(now);
        catcher.on_proximity_timeout(now + Duration::from_millis(400), true);
        assert!(catcher.is_armed());
        assert_eq!(catcher.deadline(), Some(now + Duration::from_millis(800)));
        catcher.on_proximity_timeout(now + Duration::from_millis(800), false);
        assert!(!catcher.is_armed());
    }

    #[test]
    fn non_tip_pen_suppresses_arming_until_cooldown_or_leave() {
        let mut catcher = CatcherArming::default();
        let now = Instant::now();
        catcher.set_can_capture_ink(true);
        catcher.on_pen_proximity(now);
        catcher.on_non_tip_pen_flag(now);
        assert!(!catcher.is_armed());
        assert_eq!(catcher.deadline(), None);

        catcher.on_pen_proximity(now + Duration::from_millis(499));
        assert!(!catcher.is_armed());
        let cooldown_end = now + Duration::from_millis(500);
        catcher.on_pen_proximity(cooldown_end);
        assert!(catcher.is_armed());

        catcher.on_non_tip_pen_flag(cooldown_end);
        catcher.on_pen_leave();
        assert!(!catcher.is_armed());
        catcher.on_pen_proximity(cooldown_end + Duration::from_millis(1));
        assert!(catcher.is_armed());
        catcher.on_pen_leave();
        assert!(!catcher.is_armed());
    }

    #[test]
    fn non_pen_input_and_lost_eligibility_disarm_immediately() {
        let mut catcher = CatcherArming::default();
        let now = Instant::now();
        catcher.set_can_capture_ink(true);
        catcher.on_pen_proximity(now);
        catcher.on_non_pen_input();
        assert!(!catcher.is_armed());

        for ineligible in [
            OverlayConfig {
                enabled: false,
                ..config()
            },
            OverlayConfig {
                window_focused: false,
                ..config()
            },
            OverlayConfig {
                modal_open: true,
                ..config()
            },
            OverlayConfig {
                space_held: true,
                ..config()
            },
        ] {
            catcher.set_can_capture_ink(true);
            catcher.on_pen_proximity(now);
            catcher.set_can_capture_ink(can_capture_ink(&ineligible));
            assert!(!catcher.is_armed());
            catcher.on_pen_proximity(now);
            catcher.on_proximity_timeout(now + Duration::from_millis(400), true);
            assert!(!catcher.is_armed());
        }
    }

    #[test]
    fn physical_exclusions_round_outward_and_clip_to_the_viewport() {
        let viewport = RectF {
            x: 10.25,
            y: 20.5,
            width: 40.0,
            height: 30.0,
        };
        let rect = RectF {
            x: 12.5,
            y: 23.0,
            width: 4.5,
            height: 5.0,
        };
        let exclusions = [
            rect,
            RectF {
                x: 6.0,
                y: 18.0,
                ..rect
            },
            RectF {
                x: 47.0,
                y: 46.0,
                ..rect
            },
            RectF { x: 51.0, ..rect },
            RectF {
                height: 0.0,
                ..rect
            },
            RectF {
                width: f64::INFINITY,
                ..rect
            },
            RectF {
                x: f64::NAN,
                ..rect
            },
        ];

        assert_eq!(
            compute_physical_exclusion_rects(viewport, &exclusions, 1.5, (60, 45)),
            [
                PixelRect {
                    left: 3,
                    top: 3,
                    right: 11,
                    bottom: 11
                },
                PixelRect {
                    left: 0,
                    top: 0,
                    right: 1,
                    bottom: 4
                },
                PixelRect {
                    left: 55,
                    top: 38,
                    right: 60,
                    bottom: 45
                },
            ]
        );
        assert!(compute_physical_exclusion_rects(viewport, &exclusions, 1.5, (60, 0)).is_empty());
        assert!(
            compute_physical_exclusion_rects(viewport, &exclusions, f64::NAN, (60, 45)).is_empty()
        );
    }

    #[test]
    fn stroke_remains_visible_until_its_ack() {
        let mut engine = configured(config());
        assert!(!engine.status().visible);
        let start = point(18.5, 18.5, 10.0);
        let end = point(28.5, 27.5, 20.0);
        assert!(engine.begin_stroke(7, start, 10));
        assert!(engine.status().active && engine.status().visible);
        let id = engine.status().active_stroke_id.unwrap();
        engine.append_points(99, vec![end]);
        let payload = engine.finish_stroke(7, vec![end], false, 20).unwrap();
        assert_eq!(payload.stroke_id, id);
        assert_eq!(payload.points, [start, end]);
        assert!(!engine.status().active && engine.status().visible);
        assert_eq!(engine.status().pending_ack_count, 1);
        assert!(!engine.ack_stroke("unrelated"));
        assert!(engine.ack_stroke(&id));
        assert_eq!(engine.status().pending_ack_count, 0);
        assert!(!engine.status().visible);
    }

    #[test]
    fn pending_ack_deadline_defaults_to_500_ms_and_is_clamped() {
        for (configured_timeout, effective_timeout) in [
            (None, 500),
            (Some(7), 100),
            (Some(701), 701),
            (Some(6000), 5000),
        ] {
            let mut engine = configured(OverlayConfig {
                ack_timeout_ms: configured_timeout,
                ..config()
            });
            assert!(engine.begin_stroke(7, point(18.5, 18.5, 10.0), 10));
            engine.finish_stroke(7, vec![], false, 20).unwrap();
            assert_eq!(engine.next_ack_deadline_ms(), Some(20 + effective_timeout));
            assert!(!engine.expire_stale_acks(19 + effective_timeout));
            assert!(engine.status().visible);
            assert!(engine.expire_stale_acks(20 + effective_timeout));
            assert!(engine.next_ack_deadline_ms().is_none());
            assert!(!engine.status().visible);
        }
    }

    #[test]
    fn overlapping_strokes_remain_independently_visible_and_redraw() {
        let mut engine = configured(config());
        let mut bgra = vec![0; SIZE * SIZE * 4];
        assert!(engine.begin_stroke(7, point(15.5, 25.5, 10.0), 10));
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        let a = engine
            .finish_stroke(7, vec![point(30.5, 25.5, 20.0)], false, 20)
            .unwrap();
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        let mut next_config = config();
        next_config.brush.color = "rgb(255, 0, 0)".into();
        engine.configure(next_config);
        assert!(engine.begin_stroke(8, point(35.5, 25.5, 30.0), 30));
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        assert_eq!(pixel(&bgra, 15, 25), [68, 136, 204, 255]);
        assert_eq!(pixel(&bgra, 35, 25), [0, 0, 255, 255]);
        assert_ne!(a.stroke_id, engine.status().active_stroke_id.unwrap());
        assert_eq!(engine.status().pending_ack_count, 1);
        let incremental = bgra.clone();
        engine.invalidate_surface();
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        assert_eq!(bgra, incremental);
        assert!(!engine.ack_stroke(&a.stroke_id));
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        assert_eq!(pixel(&bgra, 15, 25), [0, 0, 0, 0]);
        assert_eq!(pixel(&bgra, 35, 25), [0, 0, 255, 255]);
        let b = engine.finish_stroke(8, vec![], false, 40).unwrap();
        assert!(engine.status().visible);
        assert!(engine.ack_stroke(&b.stroke_id));
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        assert!(bgra.iter().all(|&byte| byte == 0));
    }

    #[test]
    fn ignores_cancelled_strokes_and_rejects_mismatched_pointer_events() {
        let mut engine = configured(config());
        assert!(engine.begin_stroke(7, point(20.0, 20.0, 10.0), 10));
        assert!(!engine.begin_stroke(8, point(12.0, 20.0, 12.0), 12));
        assert!(engine.finish_stroke(8, vec![], false, 20).is_none());
        assert!(engine.status().active);
        assert!(engine.finish_stroke(7, vec![], true, 20).is_none());
        assert!(!engine.status().visible);
        assert_eq!(engine.status().pending_ack_count, 0);
    }

    #[test]
    fn eligibility_is_limited_to_focused_opaque_writing() {
        let mut acceptable = config();
        for tool in ["fountain", "gel", "ballpoint", "pencil"] {
            acceptable.brush.tool = tool.into();
            acceptable.brush.opacity = 0.99;
            assert!(is_overlay_eligible(&acceptable), "{tool}");
        }
        for tool in [
            "highlighter",
            "neon",
            "eraser",
            "lasso",
            "select-lasso",
            "select-rect",
            "laser",
            "mask-tape",
            "pan",
            "shape",
            "note",
            "clip",
            "engineering",
            "",
        ] {
            let mut rejected = config();
            rejected.brush.tool = tool.into();
            assert!(!is_overlay_eligible(&rejected), "{tool}");
        }
        let mut translucent = config();
        translucent.brush.opacity = 0.9899;
        for rejected in [
            translucent,
            OverlayConfig {
                modal_open: true,
                ..config()
            },
            OverlayConfig {
                space_held: true,
                ..config()
            },
            OverlayConfig {
                window_focused: false,
                ..config()
            },
            OverlayConfig {
                enabled: false,
                ..config()
            },
            OverlayConfig {
                viewport: RectF {
                    width: 1.0,
                    ..config().viewport
                },
                ..config()
            },
            OverlayConfig {
                viewport: RectF {
                    height: f64::INFINITY,
                    ..config().viewport
                },
                ..config()
            },
            OverlayConfig {
                camera: OverlayCamera {
                    zoom: f64::NAN,
                    ..config().camera
                },
                ..config()
            },
            OverlayConfig {
                camera: OverlayCamera {
                    dpr: 0.0,
                    ..config().camera
                },
                ..config()
            },
        ] {
            assert!(!is_overlay_eligible(&rejected), "{rejected:?}");
        }
    }

    #[test]
    fn exclusions_reject_pen_down_and_clip_every_covered_pixel() {
        let viewport = RectF {
            x: 150.0,
            y: 80.0,
            width: 32.0,
            height: 32.0,
        };
        let exclusion = RectF {
            x: 160.25,
            y: 90.25,
            width: 8.5,
            height: 11.0,
        };
        let config = OverlayConfig {
            viewport,
            exclusion_rects: vec![exclusion],
            camera: OverlayCamera {
                dpr: 2.0,
                ..config().camera
            },
            ..config()
        };
        assert!(is_point_in_active_viewport(
            150.0,
            80.0,
            &viewport,
            &[exclusion]
        ));
        assert!(!is_point_in_active_viewport(
            182.0,
            80.0,
            &viewport,
            &[exclusion]
        ));
        assert!(!is_point_in_active_viewport(
            159.0,
            112.0,
            &viewport,
            &[exclusion]
        ));
        assert!(!is_point_in_active_viewport(
            160.25,
            92.0,
            &viewport,
            &[exclusion]
        ));
        assert!(is_point_in_active_viewport(
            168.75,
            92.0,
            &viewport,
            &[exclusion]
        ));

        let mut bgra = vec![0; SIZE * SIZE * 4];
        let mut engine = configured(config.clone());
        assert!(engine.begin_stroke(1, point(5.0, 15.0, 10.0), 10));
        engine.append_points(1, vec![point(30.0, 15.0, 15.0)]);
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        for y in 20..43 {
            for x in 20..38 {
                assert_eq!(pixel(&bgra, x, y), [0, 0, 0, 0]);
            }
        }
        assert_eq!(pixel(&bgra, 19, 30)[3], 255);
        assert_eq!(pixel(&bgra, 38, 30)[3], 255);
        engine.configure(OverlayConfig {
            exclusion_rects: vec![],
            ..config
        });
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        assert_eq!(pixel(&bgra, 25, 30)[3], 255);
    }

    #[test]
    fn geometry_changes_or_lost_eligibility_clear_retained_ink() {
        for update in [
            OverlayConfig {
                camera: OverlayCamera {
                    x: 0.01,
                    ..config().camera
                },
                ..config()
            },
            OverlayConfig {
                camera: OverlayCamera {
                    dpr: 1.001,
                    ..config().camera
                },
                ..config()
            },
            OverlayConfig {
                target_id: "next".into(),
                ..config()
            },
            OverlayConfig {
                viewport: RectF {
                    x: -10.0,
                    ..config().viewport
                },
                ..config()
            },
            OverlayConfig {
                window_focused: false,
                ..config()
            },
        ] {
            let mut engine = configured(config());
            assert!(engine.begin_stroke(7, point(20.0, 20.0, 10.0), 10));
            engine.finish_stroke(7, vec![], false, 11).unwrap();
            assert!(engine.begin_stroke(8, point(7.0, 7.0, 12.0), 12));
            engine.configure(update);
            assert!(engine.finish_stroke(8, vec![], false, 13).is_none());
            assert_eq!(engine.status().pending_ack_count, 0);
            assert!(!engine.status().visible);
        }
    }

    #[test]
    fn coordinate_transforms_match_canvas_and_physical_overlay_origins() {
        let viewport = RectF {
            x: 110.0,
            y: 45.0,
            width: 640.0,
            height: 480.0,
        };
        let camera = OverlayCamera {
            x: 20.0,
            y: -12.0,
            zoom: 2.0,
            dpr: 1.5,
        };
        assert_eq!(
            client_to_world(170.0, 93.0, &viewport, &camera),
            (20.0, 30.0)
        );
        assert_eq!(world_to_local(20.0, 30.0, &camera), (60.0, 48.0));
        assert_eq!(world_to_physical(20.0, 30.0, &camera), (90.0, 72.0));
    }

    #[test]
    fn fountain_dot_has_the_v2_ellipse_orientation_and_antialiased_premultiplied_edges() {
        let mut engine = configured(config());
        assert!(engine.begin_stroke(7, point(32.5, 32.5, 10.0), 10));
        let mut bgra = vec![0; SIZE * SIZE * 4];
        assert!(engine.render(&mut bgra, SIZE, SIZE));
        assert_eq!(pixel(&bgra, 32, 32), [68, 136, 204, 255]);
        // Equal distance from the center along the rotated major and minor axes.
        assert_eq!(pixel(&bgra, 40, 28)[3], 255);
        assert_eq!(pixel(&bgra, 36, 40)[3], 0);
        let (pixels, _) = bgra.as_chunks::<4>();
        assert!(pixels.iter().any(|color| (1..255).contains(&color[3])));
        assert!(pixels
            .iter()
            .all(|color| color[..3].iter().all(|&channel| channel <= color[3])));
    }

    #[test]
    fn incremental_render_reports_only_the_affected_physical_pixel_bounds() {
        let mut engine = configured(config());
        let mut bgra = vec![0; SIZE * SIZE * 4];
        assert!(engine.begin_stroke(7, point(24.5, 24.5, 10.0), 10));
        assert_eq!(
            engine.render_dirty(&mut bgra, SIZE, SIZE),
            Some((0, 0, SIZE, SIZE))
        );
        assert_eq!(engine.render_dirty(&mut bgra, SIZE, SIZE), None);
        let before = bgra.clone();
        engine.append_points(7, vec![point(38.5, 25.5, 20.0)]);
        let (left, top, right, bottom) = engine.render_dirty(&mut bgra, SIZE, SIZE).unwrap();
        assert!(left > 0 && top > 0 && right < SIZE && bottom < SIZE);
        assert_ne!(bgra, before);
        for y in 0..SIZE {
            for x in 0..SIZE {
                if x < left || x >= right || y < top || y >= bottom {
                    assert_eq!(pixel(&bgra, x, y), pixel(&before, x, y));
                }
            }
        }
    }

    #[test]
    fn parses_supported_css_colors_and_matches_dark_paper_ink() {
        assert_eq!(parse_color("#12AB3f"), Some([18, 171, 63]));
        assert_eq!(parse_color(" #abc "), Some([170, 187, 204]));
        assert_eq!(parse_color("#abcF"), Some([170, 187, 204]));
        assert_eq!(parse_color("#12AB3f7F"), None);
        assert_eq!(parse_color("rgb(10, 127, 255)"), Some([10, 127, 255]));
        assert_eq!(parse_color("rgb(10, 127)"), None);
        assert_eq!(parse_color("#中"), None);
        assert_eq!(adapt_dark_ink([0, 0, 0]), [242, 244, 247]);
        assert_eq!(adapt_dark_ink([0, 0, 128]), [0, 0, 128]);
    }
}
