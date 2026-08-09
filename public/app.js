const canvas = document.getElementById('map');
const ctx = canvas.getContext('2d');
const compassEl = document.getElementById('compass');
let layerData = null;
let dpr = 1;

// View: PDF point (x, y) maps to UNROTATED device px (tx + scale*x, ty + scale*(pdfH - y)),
// then rotated by `rotation` radians (CW visually) around the canvas center.
const view = { scale: 1, tx: 0, ty: 0, rotation: 0, initialized: false };

// BRC's 12:00 axis is roughly 45° west of true north, so the 10:30↔4:30 diagonal
// lies on the true N-S line. To put north up, rotate the rendered map 45° CW
// (so 10:30 — true north — moves from the top-left to straight up).
const BRC_NORTH_ROTATION = Math.PI / 4;

// Hit-test data for Camp Outlines (built once after fetch).
let campOutlines = [];          // [{ path: Path2D, bbox, cmds, name, matched }]
let callouts = [];              // [{ aX, aY, bX, bY }] — leader lines from Listed Name Callouts
let canonicalByKey = new Map(); // normalizedKey -> original camps.json name
let campDataByKey = new Map();  // normalizedKey -> { name, location_string, dimensions, exact_location }
let hoveredIdx = -1;
let hoveredName = '';
let lastClientX = 0, lastClientY = 0;

// Interactive mode (single mode at a time): 'unclosed' fixes geometry, then
// 'unmatched' assigns names. 'unmatched' is offered only after all unclosed
// polygons have been resolved.
let interactiveMode = null;        // null | 'unclosed' | 'unmatched'

// Polygon-closing mode state
let unclosedList = [];             // [{ pathItems: [...], bbox, key }] — deduped by polygonKey
let currentUnclosedIdx = 0;
let pendingCorrection = null;      // { type, pathItems, key, originalCmdsPerItem? }

// Unmatched-camp-naming mode state
let unmatchedList = [];            // [{ co }] — campOutlines entries with no matched name yet
let currentUnmatchedIdx = 0;
let unmatchedNameInput = '';       // current text in the input field

// Polygon drawing-mode state (shared by REDRAW of an unclosed polygon and
// ADD of a brand-new polygon — drawingPurpose tells the two apart).
let drawingMode = false;
let drawingPurpose = null;         // 'redraw' | 'addNew'
let drawingTargetEntry = null;     // unclosedList entry whose polygon is being redrawn (null for addNew)
let drawingPoints = [];            // [[x, y], ...] in PDF user space
let drawingCursorPdf = null;       // [x, y] last cursor pos in PDF user space (rubber-band)
                                   //  — already snapped if a snap target is active
let drawingSnapCandidates = [];    // [[x, y], ...] vertices of all camp polygons in PDF user space
let drawingSnapHit = null;         // [x, y] of the currently-active snap target, or null
const SNAP_THRESHOLD_PX = 5;       // device pixels

// Add-polygon step state. The user is prompted once (after fixing unclosed
// polygons) to add any camps missing from the PDF. Once they've added at
// least one polygon (recorded as `add_polygon` in corrections.json) or
// explicitly clicked DONE on the prompt (recorded as `add_polygons_done`),
// the prompt is skipped on subsequent loads.
let addPolygonsStepDone = false;
let polygonsAddedThisSession = 0;

// Golden Spike state. Persisted as a `golden_spike` correction with
// { type, point: [x, y] }. If none present on load, prompt the user before
// any other interactive step.
let goldenSpike = null;            // { x, y } in PDF user space (the saved location)
let goldenSpikeMode = null;        // null | 'prompt' | 'picking' | 'pending'
let goldenSpikePending = null;     // { x, y } picked point waiting for accept/reject

// Custom cursor used during golden-spike picking — small hollow circle so the
// three bold red rays drawn from the cursor visibly converge on its center.
const CIRCLE_CURSOR_SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6' fill='none' stroke='black' stroke-width='1.2'/></svg>";
const CIRCLE_CURSOR = `url("data:image/svg+xml;utf8,${CIRCLE_CURSOR_SVG}") 8 8, crosshair`;

// Map-scale calibration. `mapScale` is PDF user units per real-world foot,
// persisted as a `map_scale` correction. Calibration runs after the golden
// spike is set so we have a center for the BRC concentric streets used as
// the visual reference.
let mapScale = null;               // PDF units per foot, null until calibrated
let scaleMode = null;              // null | 'prompt' | 'adjusting'
let scaleStep = 0.1;               // fractional step (10% by default; < / > refine / coarsen)

// BRC concentric streets, as [inner-edge-from-spike, width] in feet.
// Spec: Esplanade centerline at 2500'; Esplanade→Atwood block is 400' deep;
// Atwood→Ishiguro blocks are 250' (except the Ellison↔Farmer mid-city double
// block at 450'); Ishiguro→Kilgore blocks are 150'. Esplanade and Ellison are
// 40' wide; Kilgore is 50'; all other annular streets are 30'.
// Cross-check: Kilgore centerline at 5755' → 11,510' diameter, matching spec.
const SCALE_RINGS = [
  [2480, 40], // Esplanade
  [2920, 30], // A (Atwood)
  [3200, 30], // B
  [3480, 30], // C
  [3760, 30], // D
  [4040, 40], // E (Ellison)
  [4530, 30], // F (Farmer)
  [4810, 30], // G
  [5090, 30], // H
  [5370, 30], // I (Ishiguro)
  [5550, 30], // J
  [5730, 50], // K (Kilgore)
];

// Radial streets, as { hour, widthFt, fromFt, toFt }. Three sets:
//   - clockface-numbered avenues every half hour from 2:00 to 10:00 inclusive,
//     40' wide, running from Esplanade inner (2480') to Kilgore outer (5780');
//   - Community Paths between Farmer and Kilgore at 3:45 / 4:15 / 4:45 / 5:15 /
//     6:45 / 7:15 / 7:45 / 8:15, 20' wide;
//   - 40'-wide outer radials between Farmer and Kilgore at the remaining :15
//     and :45 positions not occupied by a Community Path: 2:15 / 2:45 / 3:15 /
//     5:45 / 6:15 / 8:45 / 9:15 / 9:45.
const SCALE_RADIALS = (() => {
  const arr = [];
  for (let h = 2; h <= 10 + 1e-9; h += 0.5) {
    arr.push({ hour: h, widthFt: 40, fromFt: 2480, toFt: 5780 });
  }
  for (const h of [3.75, 4.25, 4.75, 5.25, 6.75, 7.25, 7.75, 8.25]) {
    arr.push({ hour: h, widthFt: 20, fromFt: 4560, toFt: 5730 });
  }
  for (const h of [2.25, 2.75, 3.25, 5.75, 6.25, 8.75, 9.25, 9.75]) {
    arr.push({ hour: h, widthFt: 40, fromFt: 4560, toFt: 5730 });
  }
  return arr;
})();

// Geographic location of the Golden Spike. Persisted as a `spike_lat_lon`
// correction once the user enters it. Prompted as the third calibration step
// after the spike location and map scale are both set.
let spikeLatLon = null;            // { lat, lon } in decimal degrees, null until entered
let latLonMode = null;             // null | 'entering'
let latLonInput = '';              // current text in the input field

function normalizeName(s) {
  return String(s)
    .toLowerCase()
    .replace(/&/g, 'and') // map "Foo & Bar" → "fooandbar" so it matches "Foo and Bar"
    .replace(/[^a-z0-9]/g, '');
}

function sizeCanvas() {
  dpr = window.devicePixelRatio || 1;
  canvas.width  = Math.floor(window.innerWidth  * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
  canvas.style.width  = window.innerWidth  + 'px';
  canvas.style.height = window.innerHeight + 'px';
}

function fitToWindow() {
  if (!layerData) return;
  const { width, height } = layerData;
  const margin = 16 * dpr;
  // Rotated bounding box of an axis-aligned W×H rectangle by angle θ:
  //   W' = W|cos θ| + H|sin θ|,  H' = W|sin θ| + H|cos θ|
  const ca = Math.abs(Math.cos(view.rotation));
  const sa = Math.abs(Math.sin(view.rotation));
  const wRot = width * ca + height * sa;
  const hRot = width * sa + height * ca;
  const sx = (canvas.width  - 2 * margin) / wRot;
  const sy = (canvas.height - 2 * margin) / hRot;
  const s = Math.min(sx, sy);
  view.scale = s;
  // tx/ty are pre-rotation; centering the PDF in unrotated frame puts the PDF
  // center at canvas center, which is rotation-invariant (rotation around that
  // same center fixes it in place).
  view.tx = (canvas.width  - width  * s) / 2;
  view.ty = (canvas.height - height * s) / 2;
  view.initialized = true;
}

function isUnclosedCampOutline(item) {
  if (item.layer !== 'Camp Outlines') return false;
  if (!item.cmds.length) return false;
  // We treat a path as unclosed iff its last cmd is not Z. That's the artist's
  // explicit closePath; an Illustrator polygon drawn via "close path" emits Z.
  return item.cmds[item.cmds.length - 1][0] !== 'Z';
}

function addCmdsToCurrentPath(cmds) {
  let cx = 0, cy = 0;
  for (const c of cmds) {
    switch (c[0]) {
      case 'M': ctx.moveTo(c[1], c[2]); cx = c[1]; cy = c[2]; break;
      case 'L': ctx.lineTo(c[1], c[2]); cx = c[1]; cy = c[2]; break;
      case 'C':
        ctx.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
        cx = c[5]; cy = c[6]; break;
      case 'V':
        ctx.bezierCurveTo(cx, cy, c[1], c[2], c[3], c[4]);
        cx = c[3]; cy = c[4]; break;
      case 'Y':
        ctx.bezierCurveTo(c[1], c[2], c[3], c[4], c[3], c[4]);
        cx = c[3]; cy = c[4]; break;
      case 'Z': ctx.closePath(); break;
    }
  }
}

// Lightweight bbox of a cmd list — same coordinate set as buildPath2D's tracked
// extent (control points included for curves), so the resulting key matches.
function computeCmdsBbox(cmds) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const see = (x, y) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  for (const c of cmds) {
    switch (c[0]) {
      case 'M': case 'L': see(c[1], c[2]); break;
      case 'C': see(c[1], c[2]); see(c[3], c[4]); see(c[5], c[6]); break;
      case 'V': see(c[1], c[2]); see(c[3], c[4]); break;
      case 'Y': see(c[1], c[2]); see(c[3], c[4]); break;
    }
  }
  return [minX, minY, maxX, maxY];
}

// Stable identifier for a Camp Outlines polygon. Same formula as buildHitTest's
// dedup key (eps=0.5 PDF units), so a single polygonKey matches both artboard
// duplicates and survives across PDF re-extractions.
const POLYGON_KEY_EPS = 0.5;
function polygonKeyFromBbox(bbox) {
  return [
    Math.round(bbox[0] / POLYGON_KEY_EPS),
    Math.round(bbox[1] / POLYGON_KEY_EPS),
    Math.round(bbox[2] / POLYGON_KEY_EPS),
    Math.round(bbox[3] / POLYGON_KEY_EPS),
  ].join(',');
}

// Mutate `layerData.paths` in place to apply each correction. Runs before
// buildHitTest so all downstream logic sees the corrected geometry.
// Corrections are applied in document order — a redraw changes a polygon's
// key, so any later correction targeting that polygon must use the new key.
function applyCorrections(layerData, corrections) {
  if (!Array.isArray(corrections) || !corrections.length) return;
  for (const c of corrections) {
    if (!c) continue;
    // `add_polygon` and `add_polygons_done` have no polygonKey; all others do.
    const needsKey = c.type !== 'add_polygon' && c.type !== 'add_polygons_done';
    if (needsKey && typeof c.polygonKey !== 'string') continue;
    if (c.type === 'delete_polygon') {
      layerData.paths = layerData.paths.filter(item => {
        if (item.layer !== 'Camp Outlines') return true;
        return polygonKeyFromBbox(computeCmdsBbox(item.cmds)) !== c.polygonKey;
      });
    } else if (c.type === 'close_polygon') {
      for (const item of layerData.paths) {
        if (item.layer !== 'Camp Outlines') continue;
        if (polygonKeyFromBbox(computeCmdsBbox(item.cmds)) !== c.polygonKey) continue;
        if (item.cmds.length && item.cmds[item.cmds.length - 1][0] !== 'Z') {
          item.cmds.push(['Z']);
        }
      }
    } else if (c.type === 'redraw_polygon' && Array.isArray(c.newCmds)) {
      for (const item of layerData.paths) {
        if (item.layer !== 'Camp Outlines') continue;
        if (polygonKeyFromBbox(computeCmdsBbox(item.cmds)) !== c.polygonKey) continue;
        // Deep-ish copy: shallow copy of the cmds array; each cmd is itself
        // an array but we never mutate cmd elements, only the cmds list.
        item.cmds = c.newCmds.map(cmd => cmd.slice());
      }
    } else if (c.type === 'add_polygon' && Array.isArray(c.newCmds)) {
      // The user drew a polygon for a camp missing from the PDF. Append as a
      // regular Camp Outlines path so buildHitTest picks it up like any other.
      layerData.paths.push({
        layer: 'Camp Outlines',
        cmds: c.newCmds.map(cmd => cmd.slice()),
      });
    }
    // `add_polygons_done` is a marker correction with no path effect; it's
    // read separately in the load chain to gate the add-polygon prompt.
  }
}

// ---- Interactive Polygon Closing Mode ----

function buildUnclosedList() {
  unclosedList = [];
  if (!layerData) return;
  // Group still-unclosed Camp Outline paths by polygonKey so artboard duplicates
  // become a single navigable entry.
  const byKey = new Map();
  for (const item of layerData.paths) {
    if (!isUnclosedCampOutline(item)) continue;
    const bbox = computeCmdsBbox(item.cmds);
    const key = polygonKeyFromBbox(bbox);
    if (!byKey.has(key)) byKey.set(key, { pathItems: [], bbox, key });
    byKey.get(key).pathItems.push(item);
  }
  unclosedList = [...byKey.values()];
  // Stable order: top-down (high PDF Y first), then left-to-right.
  unclosedList.sort((a, b) =>
    (b.bbox[3] - a.bbox[3]) || (a.bbox[0] - b.bbox[0])
  );
}

// Find the single campOutlines entry whose ORIGINAL bbox key matches `key`.
// Artboard duplicates collapse to one entry during buildHitTest, so this is
// always 0 or 1 result. Match against the entry's current bbox via key.
function findCampOutlineByKey(key) {
  for (const co of campOutlines) {
    if (polygonKeyFromBbox(co.bbox) === key) return co;
  }
  return null;
}

function sortCampOutlinesByArea() {
  campOutlines.sort((a, b) => {
    const aA = (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]);
    const bA = (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]);
    return aA - bA;
  });
}

// Update the single hit-test entry to reflect a pending preview, so hover /
// yellow-fill match what the user sees. Returns a saved-state record for
// later restore on REJECT.
//   type 'close' / 'redraw': rebuild path/bbox from the (already-mutated) cmds.
//   type 'delete': mark the entry hidden from hover and exclude from the
//   yellow-fill render.
function applyHitTestPreview(entry, type) {
  const co = findCampOutlineByKey(entry.key);
  if (!co) return null;
  const saved = { co, path: co.path, bbox: co.bbox, cmds: co.cmds, hidden: !!co.previewHidden };
  if (type === 'delete') {
    co.previewHidden = true;
  } else {
    // Both close and redraw: cmds were already updated on the pathItems; the
    // campOutline.cmds may also have been (close case mutates the same array)
    // or may now be stale (redraw replaced cmds). Refresh from pathItems[0].
    const fresh = buildPath2D(entry.pathItems[0].cmds);
    co.path = fresh.path;
    co.bbox = fresh.bbox;
    co.cmds = entry.pathItems[0].cmds;
  }
  // Bbox may have shifted (especially after redraw); preserve the
  // smallest-area-wins hover semantics.
  sortCampOutlinesByArea();
  hoveredIdx = -1;
  hoveredName = '';
  return saved;
}

function restoreHitTestPreview(saved) {
  if (!saved) return;
  const { co } = saved;
  co.path = saved.path;
  co.bbox = saved.bbox;
  co.cmds = saved.cmds;
  if (saved.hidden) co.previewHidden = true; else delete co.previewHidden;
  sortCampOutlinesByArea();
  hoveredIdx = -1;
  hoveredName = '';
}

function commitHitTestPreview(saved, type) {
  if (!saved) return;
  const { co } = saved;
  delete co.previewHidden;
  if (type === 'delete') {
    const idx = campOutlines.indexOf(co);
    if (idx >= 0) campOutlines.splice(idx, 1);
  }
}

// Snap-zoom so the bbox occupies ~50% of the smaller window dimension, centered.
function zoomToBbox(bbox) {
  if (!layerData) return;
  const [x1, y1, x2, y2] = bbox;
  const w = x2 - x1, h = y2 - y1;
  if (!isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) return;
  const target = 0.5 * Math.min(canvas.width, canvas.height);
  const s = target / Math.max(w, h);
  view.scale = Math.max(0.001, Math.min(200, s));
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  view.tx = canvas.width  / 2 - view.scale * cx;
  view.ty = canvas.height / 2 - view.scale * (layerData.height - cy);
  view.initialized = true;
  updateHoverFromCursor();
}

function discardPendingCorrection() {
  if (!pendingCorrection) return;
  // Both `close` and `redraw` mutate cmds during preview. `delete` is
  // preview-only (paths aren't spliced until ACCEPT), so nothing to restore
  // from cmds — but its hit-test entry was hidden, which we do undo.
  // `addNew` lives entirely in fresh entries we appended; we splice them out.
  if (pendingCorrection.type === 'addNew') {
    const { newCo, pathItems } = pendingCorrection;
    if (newCo) {
      const idx = campOutlines.indexOf(newCo);
      if (idx >= 0) campOutlines.splice(idx, 1);
    }
    if (layerData && pathItems) {
      const removeSet = new Set(pathItems);
      layerData.paths = layerData.paths.filter(p => !removeSet.has(p));
    }
    sortCampOutlinesByArea();
    hoveredIdx = -1;
  } else if ((pendingCorrection.type === 'close' || pendingCorrection.type === 'redraw')
      && pendingCorrection.originalCmdsPerItem) {
    const { pathItems, originalCmdsPerItem } = pendingCorrection;
    for (let i = 0; i < pathItems.length; i++) pathItems[i].cmds = originalCmdsPerItem[i];
  }
  restoreHitTestPreview(pendingCorrection.savedHit);
  pendingCorrection = null;
}

function enterInteractiveMode(mode) {
  if (mode === 'unclosed') {
    if (!unclosedList.length) return;
    interactiveMode = 'unclosed';
    currentUnclosedIdx = 0;
    discardPendingCorrection();
    zoomToBbox(unclosedList[0].bbox);
  } else if (mode === 'unmatched') {
    if (!unmatchedList.length) return;
    interactiveMode = 'unmatched';
    currentUnmatchedIdx = 0;
    unmatchedNameInput = unmatchedList[0].co.name || '';
    zoomToBbox(unmatchedList[0].co.bbox);
  } else {
    return;
  }
  renderStatusBar();
  requestDraw();
}

function exitInteractiveMode() {
  if (drawingMode) cancelDrawing();
  discardPendingCorrection();
  interactiveMode = null;
  unmatchedNameInput = '';
  renderStatusBar();
  requestDraw();
}

function goToUnclosed(idx) {
  if (idx < 0 || idx >= unclosedList.length) return;
  if (drawingMode) cancelDrawing();
  discardPendingCorrection();
  currentUnclosedIdx = idx;
  zoomToBbox(unclosedList[idx].bbox);
  renderStatusBar();
  requestDraw();
}

function goToUnmatched(idx) {
  if (idx < 0 || idx >= unmatchedList.length) return;
  currentUnmatchedIdx = idx;
  unmatchedNameInput = unmatchedList[idx].co.name || '';
  zoomToBbox(unmatchedList[idx].co.bbox);
  renderStatusBar();
  requestDraw();
}

function acceptUnmatchedName() {
  const name = unmatchedNameInput.trim();
  if (!name) return; // ignore empty submissions
  const entry = unmatchedList[currentUnmatchedIdx];
  if (!entry) return;
  const co = entry.co;
  const polygonKey = polygonKeyFromBbox(co.bbox);

  // Apply locally so the camp leaves the unmatched state immediately.
  co.name = name;
  co.userNamed = true;
  co.matched = canonicalByKey.size > 0 && canonicalByKey.has(normalizeName(name));

  fetch('/corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'name_override', polygonKey, name }),
  }).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
  }).catch(err => {
    console.warn('Failed to persist name override:', err);
  });

  unmatchedList.splice(currentUnmatchedIdx, 1);
  if (unmatchedList.length === 0) {
    interactiveMode = null;
    unmatchedNameInput = '';
    updateHoverFromCursor();
  } else {
    if (currentUnmatchedIdx >= unmatchedList.length) currentUnmatchedIdx = unmatchedList.length - 1;
    // Pre-fill with the next camp's auto-extracted name, matching the
    // PREVIOUS/NEXT navigation behavior.
    unmatchedNameInput = unmatchedList[currentUnmatchedIdx].co.name || '';
    zoomToBbox(unmatchedList[currentUnmatchedIdx].co.bbox);
  }
  renderStatusBar();
  requestDraw();
}

function buildUnmatchedList() {
  unmatchedList = campOutlines
    .filter(co => !co.matched && !co.userNamed)
    .map(co => ({ co }));
  unmatchedList.sort((a, b) =>
    (b.co.bbox[3] - a.co.bbox[3]) || (a.co.bbox[0] - b.co.bbox[0])
  );
}

// Apply golden_spike corrections. Iterates in document order so the latest
// recorded location wins (the user can re-determine the spike).
function applyGoldenSpike(corrections) {
  if (!Array.isArray(corrections)) return;
  for (const c of corrections) {
    if (!c || c.type !== 'golden_spike') continue;
    if (!Array.isArray(c.point) || c.point.length !== 2) continue;
    const [x, y] = c.point;
    if (!isFinite(x) || !isFinite(y)) continue;
    goldenSpike = { x, y };
  }
}

function startGoldenSpikePick() {
  goldenSpikeMode = 'picking';
  goldenSpikePending = null;
  canvas.style.cursor = CIRCLE_CURSOR;
  renderStatusBar();
  requestDraw();
}

// SKIP just dismisses for this session — nothing persisted, so the prompt
// reappears next load until the user accepts a location.
function skipGoldenSpike() {
  goldenSpikeMode = null;
  canvas.style.cursor = 'grab';
  renderStatusBar();
  requestDraw();
}

function proposeGoldenSpike() {
  if (goldenSpikeMode !== 'picking' || !layerData) return;
  const [x, y] = deviceToPdf(lastClientX * dpr, lastClientY * dpr);
  goldenSpikePending = { x, y };
  goldenSpikeMode = 'pending';
  canvas.style.cursor = 'grab';
  renderStatusBar();
  requestDraw();
}

function acceptGoldenSpike() {
  if (goldenSpikeMode !== 'pending' || !goldenSpikePending) return;
  goldenSpike = goldenSpikePending;
  goldenSpikePending = null;
  goldenSpikeMode = null;
  fetch('/corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'golden_spike', point: [goldenSpike.x, goldenSpike.y] }),
  }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); })
    .catch(err => console.warn('Failed to persist golden_spike (local change kept):', err));
  // Now that the spike is set, the rings have a center — offer scale calibration.
  if (!mapScale) scaleMode = 'prompt';
  renderStatusBar();
  requestDraw();
}

// REJECT returns the user to picking mode so they can try again.
function rejectGoldenSpike() {
  if (goldenSpikeMode !== 'pending') return;
  goldenSpikePending = null;
  goldenSpikeMode = 'picking';
  canvas.style.cursor = CIRCLE_CURSOR;
  renderStatusBar();
  requestDraw();
}

function applyMapScale(corrections) {
  if (!Array.isArray(corrections)) return;
  for (const c of corrections) {
    if (!c || c.type !== 'map_scale') continue;
    const v = Number(c.unitsPerFoot);
    if (!isFinite(v) || v <= 0) continue;
    mapScale = v;
  }
}

// Empirically-determined starting point — close enough that the user usually
// only needs fine refinements once the rings are visible.
const DEFAULT_UNITS_PER_FOOT = 0.35814710758352436;

function startScaleAdjust() {
  scaleMode = 'adjusting';
  if (!mapScale) mapScale = DEFAULT_UNITS_PER_FOOT;
  scaleStep = 0.1;
  renderStatusBar();
  requestDraw();
}

function skipScale() {
  scaleMode = null;
  renderStatusBar();
  requestDraw();
}

function acceptScale() {
  if (scaleMode !== 'adjusting' || !mapScale) return;
  scaleMode = null;
  fetch('/corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'map_scale', unitsPerFoot: mapScale }),
  }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); })
    .catch(err => console.warn('Failed to persist map_scale (local change kept):', err));
  // Third calibration step: geographic location of the spike.
  if (!spikeLatLon) latLonMode = 'entering';
  renderStatusBar();
  requestDraw();
}

function bumpScale(direction) {
  if (scaleMode !== 'adjusting' || !mapScale) return;
  // Multiplicative so visual change is proportional regardless of magnitude.
  if (direction > 0) mapScale = mapScale * (1 + scaleStep);
  else               mapScale = mapScale / (1 + scaleStep);
  renderStatusBar();
  requestDraw();
}

function applySpikeLatLon(corrections) {
  if (!Array.isArray(corrections)) return;
  for (const c of corrections) {
    if (!c || c.type !== 'spike_lat_lon') continue;
    const lat = Number(c.lat), lon = Number(c.lon);
    if (!isFinite(lat) || !isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    spikeLatLon = { lat, lon };
  }
}

// Parse "40.786958, -119.202994" (whitespace and sign permissive). Returns
// { lat, lon } or null if the input doesn't look like a valid decimal pair.
function parseLatLon(s) {
  if (typeof s !== 'string') return null;
  const parts = s.split(',').map(t => t.trim()).filter(Boolean);
  if (parts.length !== 2) return null;
  const lat = parseFloat(parts[0]);
  const lon = parseFloat(parts[1]);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

function startLatLonEntry() {
  latLonMode = 'entering';
  latLonInput = '';
  renderStatusBar();
}

function skipLatLon() {
  latLonMode = null;
  renderStatusBar();
}

function acceptLatLon() {
  if (latLonMode !== 'entering') return;
  const parsed = parseLatLon(latLonInput);
  if (!parsed) {
    // Briefly flash the input as a rejection cue instead of an alert.
    const el = document.getElementById('latlon-input');
    if (el) {
      el.style.background = '#fdd';
      setTimeout(() => { if (el) el.style.background = ''; }, 400);
      el.focus();
    }
    return;
  }
  spikeLatLon = parsed;
  latLonMode = null;
  latLonInput = '';
  fetch('/corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'spike_lat_lon', lat: parsed.lat, lon: parsed.lon }),
  }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); })
    .catch(err => console.warn('Failed to persist spike_lat_lon (local change kept):', err));
  renderStatusBar();
}

function bumpScaleStep(direction) {
  if (scaleMode !== 'adjusting') return;
  // > makes step rougher (×10), < makes it finer (÷10). Bounded so the user
  // can't get stuck at unusable extremes.
  if (direction > 0) scaleStep = Math.min(1, scaleStep * 10);
  else               scaleStep = Math.max(1e-6, scaleStep / 10);
  renderStatusBar();
}

// Apply name_override corrections to campOutlines. Runs after precomputeNames
// so the override has the last word over the auto-extracted name.
function applyNameOverrides(corrections) {
  if (!Array.isArray(corrections)) return;
  for (const c of corrections) {
    if (!c || c.type !== 'name_override') continue;
    if (typeof c.polygonKey !== 'string' || typeof c.name !== 'string') continue;
    for (const co of campOutlines) {
      if (polygonKeyFromBbox(co.bbox) !== c.polygonKey) continue;
      co.name = c.name;
      co.userNamed = true;
      co.matched = canonicalByKey.size > 0 && canonicalByKey.has(normalizeName(c.name));
    }
  }
}

function startCloseProposal() {
  const entry = unclosedList[currentUnclosedIdx];
  if (!entry) return;
  // Mutate every artboard copy together so the preview is consistent.
  const originalCmdsPerItem = entry.pathItems.map(p => p.cmds.slice());
  for (const p of entry.pathItems) {
    if (p.cmds.length && p.cmds[p.cmds.length - 1][0] !== 'Z') p.cmds.push(['Z']);
  }
  const savedHit = applyHitTestPreview(entry, 'close');
  pendingCorrection = {
    type: 'close', pathItems: entry.pathItems, key: entry.key,
    originalCmdsPerItem, savedHit,
  };
  renderStatusBar();
  requestDraw();
}

function startDeleteProposal() {
  const entry = unclosedList[currentUnclosedIdx];
  if (!entry) return;
  // Don't mutate layerData.paths during preview — the renderer will draw the
  // pending pathItems in a "marked for deletion" style; ACCEPT does the splice.
  const savedHit = applyHitTestPreview(entry, 'delete');
  pendingCorrection = { type: 'delete', pathItems: entry.pathItems, key: entry.key, savedHit };
  renderStatusBar();
  requestDraw();
}

// Collect every camp-polygon vertex (M plus each L/C/V/Y endpoint) so the
// user's drawing can snap to them. Includes the redraw target's own vertices
// — useful when redrawing to align with the original outline.
function buildDrawingSnapCandidates() {
  drawingSnapCandidates = [];
  if (!layerData) return;
  for (const item of layerData.paths) {
    if (item.layer !== 'Camp Outlines') continue;
    for (const c of item.cmds) {
      switch (c[0]) {
        case 'M': case 'L': drawingSnapCandidates.push([c[1], c[2]]); break;
        case 'C': drawingSnapCandidates.push([c[5], c[6]]); break;
        case 'V': case 'Y': drawingSnapCandidates.push([c[3], c[4]]); break;
        // Z returns to the M point we already captured.
      }
    }
  }
}

// Find a snap target within SNAP_THRESHOLD_PX device pixels of the cursor.
// The first vertex of the in-progress polygon is also a snap target so that
// closing the polygon by clicking the start is effortless.
function findSnapPoint(pdfX, pdfY) {
  const thresholdPdf = (SNAP_THRESHOLD_PX * dpr) / view.scale;
  const t2 = thresholdPdf * thresholdPdf;
  let best = null;
  let bestD2 = Infinity;
  for (const [x, y] of drawingSnapCandidates) {
    const dx = x - pdfX, dy = y - pdfY;
    const d2 = dx*dx + dy*dy;
    if (d2 < t2 && d2 < bestD2) { bestD2 = d2; best = [x, y]; }
  }
  if (drawingPoints.length >= 1) {
    const [x, y] = drawingPoints[0];
    const dx = x - pdfX, dy = y - pdfY;
    const d2 = dx*dx + dy*dy;
    if (d2 < t2 && d2 < bestD2) { bestD2 = d2; best = [x, y]; }
  }
  return best;
}

// Enter polygon-drawing mode. The user clicks vertices; the original polygon
// stays visible (red) as a reference. Click the first vertex (or press Enter)
// to close, which transitions to a redraw preview (green) with ACCEPT/REJECT.
function startRedrawProposal() {
  const entry = unclosedList[currentUnclosedIdx];
  if (!entry) return;
  drawingMode = true;
  drawingPurpose = 'redraw';
  drawingTargetEntry = entry;
  drawingPoints = [];
  drawingCursorPdf = null;
  drawingSnapHit = null;
  buildDrawingSnapCandidates();
  canvas.style.cursor = 'crosshair';
  renderStatusBar();
  requestDraw();
}

// Enter polygon-drawing mode to ADD a brand-new polygon (a camp missing from
// the PDF entirely). Shares the same drawing flow as REDRAW; finalizeDrawing
// branches on drawingPurpose to either replace an existing polygon or
// create a fresh one.
function startAddPolygon() {
  drawingMode = true;
  drawingPurpose = 'addNew';
  drawingTargetEntry = null;
  drawingPoints = [];
  drawingCursorPdf = null;
  drawingSnapHit = null;
  buildDrawingSnapCandidates();
  canvas.style.cursor = 'crosshair';
  renderStatusBar();
  requestDraw();
}

// User explicitly clicked DONE on the add-polygon prompt. If they didn't add
// anything in this session, persist an `add_polygons_done` marker so they
// aren't re-prompted on future loads.
function finishAddPolygonsStep() {
  if (polygonsAddedThisSession === 0) {
    fetch('/corrections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'add_polygons_done' }),
    }).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
    }).catch(err => console.warn('Failed to persist add_polygons_done:', err));
  }
  addPolygonsStepDone = true;
  renderStatusBar();
  requestDraw();
}

function cancelDrawing() {
  drawingMode = false;
  drawingPurpose = null;
  drawingTargetEntry = null;
  drawingPoints = [];
  drawingCursorPdf = null;
  drawingSnapHit = null;
  drawingSnapCandidates = [];
  canvas.style.cursor = 'grab';
  renderStatusBar();
  requestDraw();
}

// Convert (clientX, clientY) in CSS pixels to PDF user space. Returns null
// if no layer data yet.
function clientToPdf(clientX, clientY) {
  if (!layerData) return null;
  return deviceToPdf(clientX * dpr, clientY * dpr);
}

// Distance in device pixels from (clientX, clientY) to the device-space
// projection of a PDF point.
function clientToPdfPointDistDev(clientX, clientY, pdfPt) {
  const devX = clientX * dpr, devY = clientY * dpr;
  const [projX, projY] = pdfToDevice(pdfPt[0], pdfPt[1]);
  return Math.hypot(devX - projX, devY - projY);
}

function handleDrawingClick(clientX, clientY) {
  if (!drawingMode || !layerData) return;
  // If the cursor is currently snapped to the first vertex (and we have ≥3
  // points), close the polygon — this is the snap-aware close path.
  if (drawingPoints.length >= 3 && drawingSnapHit) {
    const fx = drawingPoints[0][0], fy = drawingPoints[0][1];
    if (drawingSnapHit[0] === fx && drawingSnapHit[1] === fy) {
      finalizeDrawing();
      return;
    }
  }
  // Backstop: also close on a near-miss click within 8 device px of the first
  // vertex (catches clicks that didn't quite trigger snap).
  if (drawingPoints.length >= 3) {
    const distDev = clientToPdfPointDistDev(clientX, clientY, drawingPoints[0]);
    if (distDev <= 8 * dpr) {
      finalizeDrawing();
      return;
    }
  }
  // Otherwise place a vertex at the (possibly snapped) cursor position.
  const p = drawingSnapHit ? drawingSnapHit.slice() : clientToPdf(clientX, clientY);
  if (!p) return;
  drawingPoints.push(p);
  renderStatusBar();
  requestDraw();
}

function finalizeDrawing() {
  if (!drawingMode) return;
  if (drawingPoints.length < 3) return;
  // Build a closed cmds array from the accumulated vertices.
  const cmds = [['M', drawingPoints[0][0], drawingPoints[0][1]]];
  for (let i = 1; i < drawingPoints.length; i++) {
    cmds.push(['L', drawingPoints[i][0], drawingPoints[i][1]]);
  }
  cmds.push(['Z']);

  if (drawingPurpose === 'redraw') {
    if (!drawingTargetEntry) return;
    const entry = drawingTargetEntry;
    const originalCmdsPerItem = entry.pathItems.map(p => p.cmds.slice());
    for (const p of entry.pathItems) p.cmds = cmds.map(c => c.slice());
    const savedHit = applyHitTestPreview(entry, 'redraw');
    pendingCorrection = {
      type: 'redraw',
      pathItems: entry.pathItems,
      key: entry.key,
      originalCmdsPerItem,
      newCmds: cmds,
      savedHit,
    };
  } else if (drawingPurpose === 'addNew') {
    // Create a brand-new path + campOutline entry. Live-attach to the world
    // immediately so the green preview's hit-test/hover works in place;
    // discardPendingCorrection will unwind if the user rejects.
    const newPathItem = {
      layer: 'Camp Outlines',
      cmds: cmds.map(c => c.slice()),
    };
    layerData.paths.push(newPathItem);
    const { path, bbox } = buildPath2D(newPathItem.cmds);
    const newCo = { path, bbox, cmds: newPathItem.cmds };
    // Resolve any name that happens to lie inside (or callout-pointing-into)
    // the new polygon so the preview already shows the right HUD on hover.
    campOutlines.push(newCo);
    const name = (findCalloutNameForPath(newCo) || findCampNameForPath(newCo)) || '';
    newCo.name = name;
    const k = name ? normalizeName(name) : '';
    newCo.matched = !!(name && canonicalByKey.size && canonicalByKey.has(k));
    newCo.userNamed = false;
    sortCampOutlinesByArea();
    hoveredIdx = -1;
    pendingCorrection = {
      type: 'addNew',
      pathItems: [newPathItem],
      newCo,
      newCmds: cmds,
    };
  }

  drawingMode = false;
  drawingPurpose = null;
  drawingTargetEntry = null;
  drawingPoints = [];
  drawingCursorPdf = null;
  drawingSnapHit = null;
  drawingSnapCandidates = [];
  canvas.style.cursor = 'grab';
  renderStatusBar();
  requestDraw();
}

function rejectCorrection() {
  discardPendingCorrection();
  renderStatusBar();
  requestDraw();
}

function acceptCorrection() {
  if (!pendingCorrection) return;
  const { type, key, pathItems, newCmds, savedHit, newCo } = pendingCorrection;
  pendingCorrection = null;
  commitHitTestPreview(savedHit, type);
  // For `delete`, actually remove the matching paths from layerData.paths now
  // (preview state didn't touch them). For `close`/`redraw`/`addNew`, the
  // path mutations / additions were already applied during preview.
  if (type === 'delete' && layerData) {
    const removeSet = new Set(pathItems);
    layerData.paths = layerData.paths.filter(p => !removeSet.has(p));
  }
  if (type === 'addNew') {
    // If the new polygon's auto-extracted name didn't match a canonical entry,
    // surface it in the unmatched list so the user can name it next.
    if (newCo && !newCo.matched && !newCo.userNamed) {
      unmatchedList.push({ co: newCo });
      unmatchedList.sort((a, b) =>
        (b.co.bbox[3] - a.co.bbox[3]) || (a.co.bbox[0] - b.co.bbox[0])
      );
    }
    polygonsAddedThisSession++;
    // Note: don't set addPolygonsStepDone here. The user can keep adding more
    // in this session; the prompt only goes away when they click DONE. The
    // recorded add_polygon makes the step "done" on future loads.
  }
  // Build the persisted payload.
  const persistType =
    type === 'delete' ? 'delete_polygon' :
    type === 'redraw' ? 'redraw_polygon' :
    type === 'addNew' ? 'add_polygon' :
    'close_polygon';
  let payload;
  if (type === 'addNew') {
    payload = { type: persistType, newCmds };
  } else {
    payload = { type: persistType, polygonKey: key };
    if (type === 'redraw') payload.newCmds = newCmds;
  }
  fetch('/corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
  }).catch(err => {
    console.warn('Failed to persist correction (local change kept):', err);
  });
  // Routing after accept. `addNew` returns to the ADD/DONE prompt so the user
  // can keep adding more polygons. The unclosed-list types splice + advance.
  if (type === 'addNew') {
    renderStatusBar();
    requestDraw();
    return;
  }
  unclosedList.splice(currentUnclosedIdx, 1);
  if (unclosedList.length === 0) {
    interactiveMode = null;
  } else {
    if (currentUnclosedIdx >= unclosedList.length) currentUnclosedIdx = unclosedList.length - 1;
    zoomToBbox(unclosedList[currentUnclosedIdx].bbox);
  }
  renderStatusBar();
  requestDraw();
}

function renderStatusBar() {
  const bar = document.getElementById('status-bar');
  if (!bar) return;
  bar.textContent = '';
  const mkBtn = (label, onClick, opts = {}) => {
    const b = document.createElement('button');
    b.textContent = label;
    if (opts.disabled) b.disabled = true;
    if (opts.title) b.title = opts.title;
    b.addEventListener('click', onClick);
    bar.appendChild(b);
    return b;
  };

  // Golden Spike flow — gates every other interactive step on first load.
  if (goldenSpikeMode === 'prompt') {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent = 'Golden Spike not determined. Set now?';
    bar.appendChild(span);
    mkBtn('YES', startGoldenSpikePick);
    mkBtn('SKIP', skipGoldenSpike);
    return;
  }
  if (goldenSpikeMode === 'picking') {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent = 'Point to the Golden Spike and hit enter';
    bar.appendChild(span);
    return;
  }
  if (goldenSpikeMode === 'pending') {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent = 'Set Golden Spike here?';
    bar.appendChild(span);
    mkBtn('ACCEPT', acceptGoldenSpike);
    mkBtn('REJECT', rejectGoldenSpike);
    return;
  }

  // Map-scale calibration — gated on the spike (we need a center for the rings).
  if (scaleMode === 'prompt') {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent = 'Map scale not set. Calibrate now?';
    bar.appendChild(span);
    mkBtn('YES', startScaleAdjust);
    mkBtn('SKIP', skipScale);
    return;
  }
  if (scaleMode === 'adjusting') {
    bar.style.display = 'block';
    const span = document.createElement('span');
    const scaleTxt = mapScale.toPrecision(6);
    const stepTxt = (scaleStep * 100).toPrecision(2) + '%';
    span.textContent = `Scale: ${scaleTxt} u/ft  ·  step ${stepTxt}  ·  + / − adjust,  < / > step,  Enter to accept`;
    bar.appendChild(span);
    mkBtn('ACCEPT', acceptScale);
    return;
  }

  if (latLonMode === 'entering') {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent = 'Golden Spike location (lat, lon):';
    bar.appendChild(span);

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'latlon-input';
    input.setAttribute('autocomplete', 'off');
    input.placeholder = 'e.g. 40.786958, -119.202994';
    input.value = latLonInput;
    input.style.font = 'inherit';
    input.style.padding = '2px 6px';
    input.style.minWidth = '260px';
    input.addEventListener('input', e => { latLonInput = e.target.value; });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); acceptLatLon(); }
    });
    bar.appendChild(input);

    mkBtn('SAVE', acceptLatLon);
    mkBtn('SKIP', skipLatLon);

    setTimeout(() => {
      const el = document.getElementById('latlon-input');
      if (el) el.focus();
    }, 0);
    return;
  }

  // Drawing in progress (REDRAW or ADD) — shared UI.
  if (drawingMode) {
    bar.style.display = 'block';
    const span = document.createElement('span');
    const n = drawingPoints.length;
    const hint = n < 3
      ? `Drawing: ${n} point${n === 1 ? '' : 's'} — click to add (need ≥3)`
      : `Drawing: ${n} points — click first vertex or press Enter to close · Esc to cancel`;
    span.textContent = hint;
    bar.appendChild(span);
    mkBtn('CANCEL', cancelDrawing);
    return;
  }

  // Preview of a pending correction (close/delete/redraw/addNew) — shared UI.
  if (pendingCorrection) {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent =
      pendingCorrection.type === 'addNew'
        ? 'Add this polygon?'
        : `Polygon ${currentUnclosedIdx + 1} of ${unclosedList.length}`;
    bar.appendChild(span);
    mkBtn('ACCEPT', acceptCorrection);
    mkBtn('REJECT', rejectCorrection);
    if (pendingCorrection.type !== 'addNew') {
      // Same exit-from-interactive-mode affordance as the navigation state.
      const exit = mkBtn('✕', exitInteractiveMode, { title: 'Exit interactive mode' });
      exit.style.marginLeft = '12px';
    }
    return;
  }

  if (interactiveMode === 'unclosed') {
    bar.style.display = 'block';
    const counter = document.createElement('span');
    counter.textContent = `Polygon ${currentUnclosedIdx + 1} of ${unclosedList.length}`;
    bar.appendChild(counter);
    mkBtn('PREVIOUS', () => goToUnclosed(currentUnclosedIdx - 1), { disabled: currentUnclosedIdx === 0 });
    mkBtn('CLOSE AUTOMATICALLY', startCloseProposal);
    mkBtn('DELETE', startDeleteProposal);
    mkBtn('REDRAW', startRedrawProposal);
    mkBtn('NEXT', () => goToUnclosed(currentUnclosedIdx + 1), { disabled: currentUnclosedIdx >= unclosedList.length - 1 });
    const exit = mkBtn('✕', exitInteractiveMode, { title: 'Exit interactive mode' });
    exit.style.marginLeft = '12px';
    return;
  }

  if (interactiveMode === 'unmatched') {
    bar.style.display = 'block';
    const counter = document.createElement('span');
    counter.textContent = `Camp ${currentUnmatchedIdx + 1} of ${unmatchedList.length}: `;
    bar.appendChild(counter);

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'unmatched-input';
    input.setAttribute('list', 'unmatched-suggestions');
    input.setAttribute('autocomplete', 'off');
    input.placeholder = 'Type camp name…';
    input.value = unmatchedNameInput;
    input.style.font = 'inherit';
    input.style.padding = '2px 6px';
    input.style.minWidth = '260px';
    input.addEventListener('input', e => { unmatchedNameInput = e.target.value; });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        acceptUnmatchedName();
      }
    });
    bar.appendChild(input);

    // Datalist of canonical names that aren't already matched on the map.
    const datalist = document.createElement('datalist');
    datalist.id = 'unmatched-suggestions';
    const taken = new Set();
    for (const co of campOutlines) {
      if (co.matched && co.name) taken.add(normalizeName(co.name));
    }
    for (const [key, original] of canonicalByKey) {
      if (taken.has(key)) continue;
      const opt = document.createElement('option');
      opt.value = original;
      datalist.appendChild(opt);
    }
    bar.appendChild(datalist);

    mkBtn('ACCEPT', acceptUnmatchedName);
    mkBtn('PREVIOUS', () => goToUnmatched(currentUnmatchedIdx - 1), { disabled: currentUnmatchedIdx === 0 });
    mkBtn('NEXT', () => goToUnmatched(currentUnmatchedIdx + 1), { disabled: currentUnmatchedIdx >= unmatchedList.length - 1 });
    const exit = mkBtn('✕', exitInteractiveMode, { title: 'Exit interactive mode' });
    exit.style.marginLeft = '12px';

    // Auto-focus + select all so the user can ACCEPT if the prefilled
    // auto-extracted name is right, or just start typing to replace it.
    setTimeout(() => {
      const el = document.getElementById('unmatched-input');
      if (el) { el.focus(); el.select(); }
    }, 0);
    return;
  }

  // Default state — pick which step's prompt to show. Each step is gated on
  // the previous: unclosed polygons first, then add-missing-polygons (once),
  // then unmatched-camp naming.
  if (unclosedList.length > 0) {
    bar.style.display = 'block';
    const span = document.createElement('span');
    const n = unclosedList.length;
    span.textContent = `${n} unclosed polygon${n === 1 ? '' : 's'}`;
    bar.appendChild(span);
    mkBtn('FIX', () => enterInteractiveMode('unclosed'));
    return;
  }
  if (!addPolygonsStepDone) {
    bar.style.display = 'block';
    const span = document.createElement('span');
    span.textContent = 'Add any missing polygons:';
    bar.appendChild(span);
    mkBtn('ADD', startAddPolygon);
    mkBtn('DONE', finishAddPolygonsStep);
    return;
  }
  if (unmatchedList.length > 0) {
    bar.style.display = 'block';
    const span = document.createElement('span');
    const n = unmatchedList.length;
    span.textContent = `${n} unmatched camp${n === 1 ? '' : 's'}`;
    bar.appendChild(span);
    mkBtn('FIX', () => enterInteractiveMode('unmatched'));
    return;
  }
  // Mapping is complete — hide the status bar and emit camps-geocoded.json.
  bar.style.display = 'none';
  emitGeocodedOutput();
}

function mappingComplete() {
  if (!layerData) return false;
  if (!goldenSpike || !mapScale || !spikeLatLon) return false;
  if (unclosedList.length) return false;
  if (!addPolygonsStepDone) return false;
  if (unmatchedList.length) return false;
  return true;
}

// Serialized payload of the last successful emission. Re-emit only when the
// data actually changes, so repeated renderStatusBar calls in the done state
// don't hit the disk.
let lastGeocodedEmitted = null;

function emitGeocodedOutput() {
  if (!mappingComplete()) { lastGeocodedEmitted = null; return; }
  const coords = {};
  const borders = {};
  for (const co of campOutlines) {
    if (!co || co.previewHidden) continue;
    if (!co.name) continue;
    const key = normalizeName(co.name);
    const c = polygonCentroid(co.cmds);
    if (c) {
      const ll = pdfToLatLon(c.x, c.y);
      if (ll) coords[key] = { type: 'Point', coordinates: [ll.longitude, ll.latitude] };
    }
    const ring = polygonToLatLngRing(co.cmds);
    if (ring) borders[key] = { type: 'Polygon', coordinates: [ring] };
  }
  const payload = JSON.stringify({ coords, borders });
  if (payload === lastGeocodedEmitted) return;
  lastGeocodedEmitted = payload;
  fetch('/camps-geocoded', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  }).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(res => {
    console.log(
      `Wrote camps-geocoded.json (${res.geocoded}/${res.total} centroids) and ` +
      `camps-geocoded-with-borders.json (${res.withBorders} borders)`
    );
  }).catch(err => {
    lastGeocodedEmitted = null; // retry on next opportunity
    console.warn('Failed to write geocoded output:', err.message);
  });
}

function buildPath2D(cmds) {
  const path = new Path2D();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let cx = 0, cy = 0;
  const see = (x, y) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  for (const c of cmds) {
    switch (c[0]) {
      case 'M': path.moveTo(c[1], c[2]); see(c[1], c[2]); cx = c[1]; cy = c[2]; break;
      case 'L': path.lineTo(c[1], c[2]); see(c[1], c[2]); cx = c[1]; cy = c[2]; break;
      case 'C':
        path.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
        see(c[1], c[2]); see(c[3], c[4]); see(c[5], c[6]);
        cx = c[5]; cy = c[6]; break;
      case 'V':
        path.bezierCurveTo(cx, cy, c[1], c[2], c[3], c[4]);
        see(c[1], c[2]); see(c[3], c[4]);
        cx = c[3]; cy = c[4]; break;
      case 'Y':
        path.bezierCurveTo(c[1], c[2], c[3], c[4], c[3], c[4]);
        see(c[1], c[2]); see(c[3], c[4]);
        cx = c[3]; cy = c[4]; break;
      case 'Z': path.closePath(); break;
    }
  }
  return { path, bbox: [minX, minY, maxX, maxY] };
}

// Some years' PDFs carry the camp labels as outlined artwork rather than text
// (see ocr.js). The server reads those glyphs and hands us both: text items for
// matching, and the glyphs themselves so the map can show the artist's own
// lettering — which stays legible even where the OCR didn't. Baked into one
// Path2D at load because there are tens of thousands of them.
let campNameArtwork = null;
let campNameArtworkSize = 0;    // typical glyph height, for the legibility cutoff

function buildCampNameArtwork() {
  campNameArtwork = null;
  campNameArtworkSize = 0;
  if (!layerData) return;
  const { width: W, height: H } = layerData;
  const path = new Path2D();
  const heights = [];
  for (const item of layerData.paths) {
    if (item.layer !== 'Camp Names') continue;
    const { path: glyph, bbox } = buildPath2D(item.cmds);
    // Every layer carries the page-sized artboard clip rect. Stroked it was
    // invisible at the edge of the map; filled, it would black out the world.
    if (bbox[2] - bbox[0] >= W * 0.99 && bbox[3] - bbox[1] >= H * 0.99) continue;
    path.addPath(glyph);
    heights.push(bbox[3] - bbox[1]);
  }
  if (!heights.length) return;
  heights.sort((a, b) => a - b);
  campNameArtwork = path;
  campNameArtworkSize = heights[Math.floor(heights.length / 2)];
  console.log(`Camp labels drawn from ${heights.length} glyph outlines in the PDF`);
}

function buildHitTest() {
  campOutlines = [];
  if (!layerData) return;
  const { width: W, height: H } = layerData;
  for (const item of layerData.paths) {
    if (item.layer !== 'Camp Outlines') continue;
    const { path, bbox } = buildPath2D(item.cmds);
    const w = bbox[2] - bbox[0], h = bbox[3] - bbox[1];
    // Skip the page-sized clip rect that comes through from each artboard.
    if (w >= W * 0.99 && h >= H * 0.99) continue;
    if (!isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) continue;
    campOutlines.push({ path, bbox, cmds: item.cmds });
  }
  // Dedupe artboard duplicates (identical polygons across the two OCG copies).
  const seenBbox = new Set();
  const eps = 0.5; // PDF user units; polygons quantized to this grid before keying.
  const unique = [];
  for (const o of campOutlines) {
    const key = [
      Math.round(o.bbox[0] / eps), Math.round(o.bbox[1] / eps),
      Math.round(o.bbox[2] / eps), Math.round(o.bbox[3] / eps),
    ].join(',');
    if (seenBbox.has(key)) continue;
    seenBbox.add(key);
    unique.push(o);
  }
  campOutlines = unique;

  // Sort by area asc — smallest containing polygon wins.
  campOutlines.sort((a, b) => {
    const aA = (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]);
    const bA = (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]);
    return aA - bA;
  });
}

function precomputeNames() {
  let matched = 0, unmatched = 0;
  for (const co of campOutlines) {
    const name = findCalloutNameForPath(co) || findCampNameForPath(co);
    co.name = name;
    const key = name ? normalizeName(name) : '';
    if (name && canonicalByKey.size && canonicalByKey.has(key)) {
      co.matched = true;
      matched++;
    } else {
      co.matched = false;
      unmatched++;
    }
  }
  if (canonicalByKey.size) {
    console.log(`Camp name matching: ${matched} matched, ${unmatched} unmatched ` +
                `(of ${campOutlines.length} unique outlines)`);
  } else {
    console.log(`Resolved names for ${campOutlines.length} unique outlines (no canonical list — all marked unmatched)`);
  }
}

// Angle tolerance for grouping a label's letters. Camp labels in this PDF are
// each set at a slightly different angle, so a tight tolerance distinguishes
// them; a tiny bit of slack absorbs floating-point wobble.
const ANG_TOL = 0.02; // ≈ 1.15°

function angleDiff(a, b) {
  let d = a - b;
  while (d >  Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

// Pick the angle whose ±ANG_TOL window contains the most items.
// Ties resolved by first occurrence — fine since either tied angle yields the
// same cluster after filtering.
function dominantAngle(items) {
  let bestAngle = items[0].angle, bestCount = -1;
  for (const a of items) {
    let count = 0;
    for (const b of items) if (angleDiff(a.angle, b.angle) <= ANG_TOL) count++;
    if (count > bestCount) { bestCount = count; bestAngle = a.angle; }
  }
  return bestAngle;
}

// Sort items into label reading order using the cluster's reference angle:
// top line first (perp axis desc), then left-to-right along the baseline.
// `getXY` returns [x, y] for a sort item — caller decides where the transform lives.
function sortLabelOrder(items, refAngle, getXY) {
  const cosA = Math.cos(refAngle), sinA = Math.sin(refAngle);
  items.sort((a, b) => {
    const [ax, ay] = getXY(a);
    const [bx, by] = getXY(b);
    const ap = -ax * sinA + ay * cosA;
    const bp = -bx * sinA + by * cosA;
    // Threshold well below a line height but well above FP wobble: items within
    // 0.5 PDF units on the perp axis are treated as the same line.
    if (Math.abs(ap - bp) > 0.5) return bp - ap;
    const al = ax * cosA + ay * sinA;
    const bl = bx * cosA + by * sinA;
    return al - bl;
  });
}

function buildCallouts() {
  callouts = [];
  if (!layerData) return;
  for (const item of layerData.paths) {
    if (item.layer !== 'Listed Name Callouts') continue;
    // Leader line = single moveTo + single lineTo. Anchor end (M) lands inside
    // the small camp; target end (L) lands near the camp-name text.
    if (item.cmds.length === 2 && item.cmds[0][0] === 'M' && item.cmds[1][0] === 'L') {
      callouts.push({
        aX: item.cmds[0][1], aY: item.cmds[0][2],
        bX: item.cmds[1][1], bY: item.cmds[1][2],
      });
    }
  }
}

// Given a point near a camp-name label, find the closest Camp Names text and
// then BFS outward — adding any same-font, same-angle item that's within ~1.5
// line heights perpendicular AND ~8 ems along the baseline of an existing
// cluster member. The per-step perpendicular limit lets multi-line labels
// chain together line-by-line but prevents jumping across a blank band into
// an unrelated label that happens to share font, angle and rough vicinity.
function findNameNearPoint(x, y) {
  let closest = null, bestD2 = Infinity;
  for (const t of layerData.texts) {
    if (t.layer !== 'Camp Names') continue;
    const dx = t.transform[4] - x, dy = t.transform[5] - y;
    const d2 = dx*dx + dy*dy;
    if (d2 < bestD2) { bestD2 = d2; closest = t; }
  }
  if (!closest) return '';
  const cs = Math.hypot(closest.transform[2], closest.transform[3]);
  if (Math.sqrt(bestD2) > cs * 4) return '';

  const cx = closest.transform[4], cy = closest.transform[5];
  const refAngle = Math.atan2(closest.transform[1], closest.transform[0]);
  const cosA = Math.cos(refAngle), sinA = Math.sin(refAngle);
  const sizeTol = Math.max(0.25, cs * 0.05);

  // Candidates: same font, same angle. Project each into label-local axes.
  const cands = [];
  let seedIdx = -1;
  for (const t of layerData.texts) {
    if (t.layer !== 'Camp Names') continue;
    const s = Math.hypot(t.transform[2], t.transform[3]);
    if (Math.abs(s - cs) > sizeTol) continue;
    const a = Math.atan2(t.transform[1], t.transform[0]);
    if (angleDiff(a, refAngle) > ANG_TOL) continue;
    const dx = t.transform[4] - cx, dy = t.transform[5] - cy;
    const u =  dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (t === closest) seedIdx = cands.length;
    cands.push({ t, u, v });
  }
  if (seedIdx < 0) return '';

  const PERP_STEP  = cs * 1.5;
  const ALONG_STEP = cs * 8;
  const linked = new Set([seedIdx]);
  const queue = [seedIdx];
  while (queue.length) {
    const i = queue.shift();
    const ci = cands[i];
    for (let j = 0; j < cands.length; j++) {
      if (linked.has(j)) continue;
      const cj = cands[j];
      if (Math.abs(cj.v - ci.v) > PERP_STEP) continue;
      if (Math.abs(cj.u - ci.u) > ALONG_STEP) continue;
      linked.add(j);
      queue.push(j);
    }
  }

  const items = [...linked].map(i => cands[i].t);
  sortLabelOrder(items, refAngle, t => [t.transform[4], t.transform[5]]);
  const seen = new Set();
  const parts = [];
  for (const t of items) {
    const key = t.str + '|' + Math.round(t.transform[4] * 2) + '|' + Math.round(t.transform[5] * 2);
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(t.str);
  }
  return parts.join(' ');
}

function findCalloutNameForPath(pi) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (const co of callouts) {
    // Anchor (M) lands inside the small camp's polygon; target (L) lands near
    // the camp's name text. The data here is consistent. We deliberately do
    // NOT also check "L inside polygon" — that would fire for any large camp
    // whose polygon happens to contain the target end of someone else's
    // leader line, and pull in the wrong neighbors.
    if (co.aX >= pi.bbox[0] && co.aX <= pi.bbox[2] && co.aY >= pi.bbox[1] && co.aY <= pi.bbox[3]
        && ctx.isPointInPath(pi.path, co.aX, co.aY)) {
      const name = findNameNearPoint(co.bX, co.bY);
      if (name) return name;
    }
  }
  return '';
}

function findCampNameForPath(pi) {
  // Texts with origin OR text-bbox center inside the polygon (in PDF user space).
  // Accepting the center catches labels where a glyph or so spills past the
  // polygon edge — origin sits just outside but most of the string is inside.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const inside = [];
  for (const t of layerData.texts) {
    if (t.layer !== 'Camp Names') continue;
    const m = t.transform;
    const e = m[4], f = m[5];
    // Approximate text bbox center: glyph-local (w/2, 0.5) where w ≈ str.length × 0.5 em.
    const wEm = t.str.length * 0.5;
    const cx = e + 0.5 * m[0] * wEm + 0.5 * m[2];
    const cy = f + 0.5 * m[1] * wEm + 0.5 * m[3];
    const eInBbox = e >= pi.bbox[0] && e <= pi.bbox[2] && f >= pi.bbox[1] && f <= pi.bbox[3];
    const cInBbox = cx >= pi.bbox[0] && cx <= pi.bbox[2] && cy >= pi.bbox[1] && cy <= pi.bbox[3];
    if (!eInBbox && !cInBbox) continue;
    const eInside = eInBbox && ctx.isPointInPath(pi.path, e, f);
    const cInside = cInBbox && ctx.isPointInPath(pi.path, cx, cy);
    if (!eInside && !cInside) continue;
    inside.push({
      t,
      size:  Math.hypot(m[2], m[3]),
      angle: Math.atan2(m[1], m[0]),
      cInside,  // used as a tiebreaker between equal-sized angle clusters
    });
  }
  if (!inside.length) return '';
  // Step 0: prefer text whose center actually lies inside the polygon. A
  // neighbor's label can have its baseline-origin graze this polygon by a
  // fraction of a unit while its center stays firmly in the neighbor — the
  // origin-only items are the typical intruder pattern. Half-glyph-spillover
  // labels (origin outside, center inside) are still kept as cInside items.
  // Fall back to the full inside set only if no item's center is inside.
  const centerInItems = inside.filter(it => it.cInside);
  const pool = centerInItems.length ? centerInItems : inside;
  // Step 1: keep only the largest-font items (small nested camp's label is
  // set in a smaller font).
  let maxSize = 0;
  for (const it of pool) if (it.size > maxSize) maxSize = it.size;
  const sizeTol = Math.max(0.25, maxSize * 0.05);
  let kept = pool.filter(it => it.size >= maxSize - sizeTol);
  // Step 2: keep only the dominant angle cluster. Score = (clusterSize,
  // centerInCount, totalChars). The centerInCount tiebreak handles the case
  // where two angle clusters have equal size but one cluster's items are
  // genuinely inside the polygon (center in) while the other's only graze it
  // (origin in but center outside) — typical of fragments of a neighboring
  // camp's label spilling across a concave polygon boundary.
  let refAngle = kept[0].angle;
  if (kept.length > 1) {
    let bestSize = -1, bestCenter = -1, bestChars = -1;
    for (const a of kept) {
      let n = 0, c = 0, ch = 0;
      for (const b of kept) {
        if (angleDiff(a.angle, b.angle) <= ANG_TOL) {
          n++;
          if (b.cInside) c++;
          ch += b.t.str.length;
        }
      }
      if (n > bestSize ||
          (n === bestSize && c > bestCenter) ||
          (n === bestSize && c === bestCenter && ch > bestChars)) {
        bestSize = n; bestCenter = c; bestChars = ch;
        refAngle = a.angle;
      }
    }
    kept = kept.filter(it => angleDiff(it.angle, refAngle) <= ANG_TOL);
  }
  // Sort in the label's own frame so rotated multi-line labels read top-to-bottom,
  // left-to-right correctly (raw PDF-Y sort fails for labels rotated > ~45°).
  sortLabelOrder(kept, refAngle, it => [it.t.transform[4], it.t.transform[5]]);
  // Dedupe artboard duplicates only: same string AT THE SAME POSITION. Repeated
  // words in a name (e.g. "Dome Sweet Dome") sit at distinct positions and stay.
  const seen = new Set();
  const parts = [];
  for (const it of kept) {
    const key = it.t.str + '|' + Math.round(it.t.transform[4] * 2) + '|' + Math.round(it.t.transform[5] * 2);
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(it.t.str);
  }
  return parts.join(' ');
}

// Inverse of the screen-space rotation around the canvas center.
function unrotateScreen(devX, devY) {
  if (!view.rotation) return [devX, devY];
  const cx = canvas.width / 2, cy = canvas.height / 2;
  const rx = devX - cx, ry = devY - cy;
  const c = Math.cos(-view.rotation), sn = Math.sin(-view.rotation);
  return [cx + rx * c - ry * sn, cy + rx * sn + ry * c];
}

// Forward screen-space rotation around the canvas center.
function rotateScreen(devX, devY) {
  if (!view.rotation) return [devX, devY];
  const cx = canvas.width / 2, cy = canvas.height / 2;
  const rx = devX - cx, ry = devY - cy;
  const c = Math.cos(view.rotation), sn = Math.sin(view.rotation);
  return [cx + rx * c - ry * sn, cy + rx * sn + ry * c];
}

function deviceToPdf(devX, devY) {
  const [ux, uy] = unrotateScreen(devX, devY);
  const x = (ux - view.tx) / view.scale;
  const y = layerData.height - (uy - view.ty) / view.scale;
  return [x, y];
}

function pdfToDevice(pdfX, pdfY) {
  const ux = view.tx + view.scale * pdfX;
  const uy = view.ty + view.scale * (layerData.height - pdfY);
  return rotateScreen(ux, uy);
}

function updateHoverFromCursor() {
  if (!layerData || !campOutlines.length) return;
  const devX = lastClientX * dpr;
  const devY = lastClientY * dpr;
  const [px, py] = deviceToPdf(devX, devY);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  let foundIdx = -1;
  for (let i = 0; i < campOutlines.length; i++) {
    const c = campOutlines[i];
    if (c.previewHidden) continue;
    if (px < c.bbox[0] || px > c.bbox[2] || py < c.bbox[1] || py > c.bbox[3]) continue;
    if (ctx.isPointInPath(c.path, px, py)) { foundIdx = i; break; }
  }
  if (foundIdx !== hoveredIdx) {
    hoveredIdx = foundIdx;
    hoveredName = foundIdx >= 0 ? (campOutlines[foundIdx].name || '') : '';
    requestDraw();
  }
}

let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}

// Reset the canvas transform to: screen-space rotation around the canvas center.
// Content drawn under this transform is positioned in unrotated screen pixels
// but appears rotated by view.rotation along with the rest of the map.
function applyRotatedScreenTransform() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (view.rotation) {
    const cx = canvas.width / 2, cy = canvas.height / 2;
    ctx.translate(cx, cy);
    ctx.rotate(view.rotation);
    ctx.translate(-cx, -cy);
  }
}

// Compose the rotated screen transform with the PDF user-space transform.
function applyWorldTransform() {
  applyRotatedScreenTransform();
  const { scale: s, tx, ty } = view;
  ctx.translate(tx, ty + layerData.height * s);
  ctx.scale(s, -s);
}

function draw() {
  if (!layerData) return;
  const { width, height, paths, texts = [] } = layerData;
  const { scale: s, tx, ty } = view;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // PDF user space (Y up) → rotated device.
  applyWorldTransform();

  // Pass 0: Base Map Things underlayer (streets, etc.). Drawn first so every
  // other pass — fills, polygon strokes, text — sits on top.
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#bbb';
  ctx.lineWidth = dpr / s;
  ctx.beginPath();
  for (const item of paths) {
    if (item.layer !== 'Base Map Things') continue;
    addCmdsToCurrentPath(item.cmds);
  }
  ctx.stroke();

  // During scale calibration the camp outlines (which don't always sit cleanly
  // on the street borders) become visual noise; hide them so the green street
  // rings are the only thing the user is comparing against.
  const hideCampOutlines = scaleMode === 'adjusting';

  // Diagnostic: any camp whose extracted name didn't match camps.json gets
  // a soft neon-pink fill so unidentified camps stand out.
  if (canonicalByKey.size && !hideCampOutlines) {
    ctx.fillStyle = 'rgba(255, 105, 180, 0.35)';
    for (const co of campOutlines) {
      if (co.matched) continue;
      if (co.userNamed) continue;     // user has explicitly named it → no longer unmatched
      if (co.previewHidden) continue; // pending-delete preview
      ctx.fill(co.path);
    }
  }

  // Highlight fill goes UNDER the strokes and text so labels remain on top.
  if (hoveredIdx >= 0 && hoveredIdx < campOutlines.length && !hideCampOutlines) {
    ctx.fillStyle = '#FFFF00'; // neon yellow
    ctx.fill(campOutlines[hoveredIdx].path);
  }

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const previewSet = pendingCorrection ? new Set(pendingCorrection.pathItems) : null;

  // Pass 1: everything except unclosed Camp Outlines and the preview, in thin black.
  // Base Map Things already rendered in Pass 0.
  ctx.strokeStyle = '#000';
  ctx.lineWidth = dpr / s; // ≈ 1 CSS pixel regardless of zoom
  ctx.beginPath();
  for (const item of paths) {
    if (item.layer === 'Base Map Things') continue;
    if (item.layer === 'Camp Names') continue;   // glyph artwork: filled, not stroked
    if (hideCampOutlines && item.layer === 'Camp Outlines') continue;
    if (isUnclosedCampOutline(item)) continue;
    if (previewSet && previewSet.has(item)) continue;
    addCmdsToCurrentPath(item.cmds);
  }
  ctx.stroke();

  // Camp labels that came as outlines: fill them as the letters they are, with
  // nonzero winding — a letterform is often several overlapping contours, and
  // even-odd would knock a white notch out of every overlap. Skipped when zoomed
  // out far enough that they'd be illegible mush, matching the text pass below.
  if (campNameArtwork && campNameArtworkSize * s >= 4) {
    ctx.fillStyle = '#000';
    ctx.fill(campNameArtwork);
  }

  // Hovered-camp frontage: orange double-width overlay on segments that line
  // up with an ideal street. Drawn after Pass 1 so it covers the black stroke.
  if (hoveredIdx >= 0 && hoveredIdx < campOutlines.length && !hideCampOutlines
      && goldenSpike && mapScale > 0) {
    const hoveredCmds = campOutlines[hoveredIdx].cmds;
    const hoveredFrontage = frontageSegments(hoveredCmds);
    drawFrontage(hoveredFrontage);
    const pin = pinLocation(hoveredCmds, hoveredFrontage);
    if (pin) drawPin(pin.x, pin.y);
  }

  // Pass 2: unclosed Camp Outline polygons in red, double-width — so the artist's
  // missing closePath stands out at a glance. Skip preview items; pass 3 styles them.
  if (!hideCampOutlines) {
    ctx.strokeStyle = '#FF0000';
    ctx.lineWidth = (dpr / s) * 2;
    ctx.beginPath();
    for (const item of paths) {
      if (!isUnclosedCampOutline(item)) continue;
      if (previewSet && previewSet.has(item)) continue;
      addCmdsToCurrentPath(item.cmds);
    }
    ctx.stroke();
  }

  // Pass 3: pending correction preview. Drawn last so it's clearly the
  // user's pending change rather than current geometry.
  // - close: solid green double-width (showing the proposed Z-closure)
  // - delete: dashed gray double-width (showing what would be removed)
  if (previewSet) {
    if (pendingCorrection.type === 'delete') {
      ctx.strokeStyle = '#888';
      ctx.lineWidth = (dpr / s) * 2;
      ctx.setLineDash([(dpr / s) * 8, (dpr / s) * 4]);
    } else {
      ctx.strokeStyle = '#00B000';
      ctx.lineWidth = (dpr / s) * 2;
    }
    ctx.beginPath();
    for (const item of pendingCorrection.pathItems) addCmdsToCurrentPath(item.cmds);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Map-scale calibration overlay: BRC concentric streets as translucent green
  // annular sectors centered on the spike. PDF-space transform still active.
  if (scaleMode === 'adjusting' && goldenSpike && mapScale > 0) {
    drawScaleRings();
  }

  // Text labels in device-pixel space, but under the rotated screen transform
  // so labels rotate together with the rest of the map.
  applyRotatedScreenTransform();
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const t of texts) {
    // Reconstructed from glyph outlines — those are already on screen, and the
    // artist's lettering beats our reading of it.
    if (t.fromGlyphs) continue;
    const m = t.transform;
    const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5];
    const fontSize = Math.hypot(c, d);
    if (fontSize <= 0) continue;
    const sizePx = fontSize * s;
    if (sizePx < 4) continue;
    const angle = -Math.atan2(b, a);
    const px = tx + s * e;
    const py = ty + s * (height - f);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(angle);
    ctx.font = sizePx + 'px sans-serif';
    ctx.fillText(t.str, 0, 0);
    ctx.restore();
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  // Bottom-center scale bar (Google-Maps style). Picks a "nice" round footage
  // close to ~100 CSS px and draws a labelled tick-bar.
  if (mapScale && view.initialized) drawScaleBar();

  // Bottom-right HUD: hovered camp name + (when available) the canonical
  // location_string / dimensions / exact_location pulled from camps.json.
  if (hoveredName) {
    const fontPx = 12 * dpr;
    const lineGap = 4 * dpr;
    const padX = 10 * dpr, padY = 8 * dpr, margin = 16 * dpr;
    const boldFont = 'bold ' + fontPx + 'px sans-serif';
    const plainFont = fontPx + 'px sans-serif';

    const camp = campDataByKey.get(normalizeName(hoveredName));
    const subLines = camp ? [
      camp.location_string,
      camp.dimensions,
      camp.exact_location,
    ].filter(s => typeof s === 'string' && s.length > 0) : [];

    // Measure widest line using the appropriate font for each.
    ctx.font = boldFont;
    let maxW = ctx.measureText(hoveredName).width;
    ctx.font = plainFont;
    for (const s of subLines) {
      const w = ctx.measureText(s).width;
      if (w > maxW) maxW = w;
    }

    const lineCount = 1 + subLines.length;
    const boxW = maxW + padX * 2;
    const boxH = padY * 2 + fontPx * lineCount + lineGap * (lineCount - 1);
    const boxX = canvas.width  - margin - boxW;
    const boxY = canvas.height - margin - boxH;

    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.strokeStyle = 'rgba(0,0,0,0.2)';
    ctx.lineWidth = 1 * dpr;
    ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1);

    ctx.fillStyle = '#000';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'right';
    const xRight = boxX + boxW - padX;
    let baseline = boxY + padY + fontPx;
    ctx.font = boldFont;
    ctx.fillText(hoveredName, xRight, baseline);
    ctx.font = plainFont;
    for (const s of subLines) {
      baseline += lineGap + fontPx;
      ctx.fillText(s, xRight, baseline);
    }
  }

  // Drawing-mode HUD: in-progress polygon overlay in device-pixel space, drawn
  // under the rotated screen transform so the polyline follows the map.
  if (drawingMode && drawingPoints.length > 0) {
    applyRotatedScreenTransform();
    const sx = view.scale, ttx = view.tx, tty = view.ty, H = layerData.height;
    const toDev = ([x, y]) => [ttx + sx * x, tty + sx * (H - y)];

    // Solid blue polyline through the points placed so far.
    ctx.strokeStyle = '#0066ff';
    ctx.lineWidth = 2 * dpr;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    {
      const [x0, y0] = toDev(drawingPoints[0]);
      ctx.moveTo(x0, y0);
      for (let i = 1; i < drawingPoints.length; i++) {
        const [x, y] = toDev(drawingPoints[i]);
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    // Dashed rubber-band from last point to current cursor position.
    if (drawingCursorPdf) {
      const [lx, ly] = toDev(drawingPoints[drawingPoints.length - 1]);
      const [cx2, cy2] = toDev(drawingCursorPdf);
      ctx.setLineDash([6 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(cx2, cy2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Vertex markers — first vertex slightly larger, with a ring once we have
    // enough points to close, so the user knows where the click target is.
    ctx.fillStyle = '#0066ff';
    for (let i = 0; i < drawingPoints.length; i++) {
      const [px, py] = toDev(drawingPoints[i]);
      const r = (i === 0 ? 4.5 : 3) * dpr;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (drawingPoints.length >= 3) {
      const [fx, fy] = toDev(drawingPoints[0]);
      ctx.strokeStyle = '#0066ff';
      ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath();
      ctx.arc(fx, fy, 8 * dpr, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Snap-target indicator — orange ring at the snap point so the user can
    // see "this click will land on this vertex" before committing.
    if (drawingSnapHit) {
      const [sxd, syd] = toDev(drawingSnapHit);
      ctx.strokeStyle = '#ff8800';
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.arc(sxd, syd, 7 * dpr, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Golden Spike overlay (always device-pixel space, drawn last so it sits on
  // top). Picking mode draws clock-face alignment guides from the cursor; an
  // existing or pending location draws a large +.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (goldenSpikeMode === 'picking') {
    // Cursor stays at its physical screen position, but the clock-face radials
    // emanating from it rotate with the map so 12:00 still points to PDF-up.
    drawGoldenSpikeGuides(lastClientX * dpr, lastClientY * dpr);
  } else if (goldenSpikeMode === 'pending' && goldenSpikePending) {
    const [devX, devY] = pdfToDevice(goldenSpikePending.x, goldenSpikePending.y);
    drawGoldenSpikeGuides(devX, devY);
  }
  if (goldenSpike) drawGoldenSpikeCross(goldenSpike.x, goldenSpike.y, '#E00000');
  if (goldenSpikePending) drawGoldenSpikeCross(goldenSpikePending.x, goldenSpikePending.y, '#00B000');
}

// Clock-face alignment guides. Half-hour radials in the range 2:00–10:00
// inclusive (light red), with 3/6/9 o'clock drawn bolder in saturated red —
// those are the cardinal BRC street axes the spike should sit on. (mxDev, myDev)
// is the origin in actual (rotated) screen pixels; angles are BRC-clock-face
// and rotate with view.rotation so 12:00 still points to PDF-up on screen.
function drawGoldenSpikeGuides(mxDev, myDev) {
  const len = canvas.width + canvas.height; // overshoots either edge
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';

  ctx.save();
  ctx.translate(mxDev, myDev);
  ctx.rotate(view.rotation);

  ctx.strokeStyle = '#FFB0B0';
  ctx.lineWidth = 1 * dpr;
  ctx.beginPath();
  for (let i = 4; i <= 20; i++) {       // i/2 = clock hour, 4 = 2:00, 20 = 10:00
    const h = i / 2;
    if (h === 3 || h === 6 || h === 9) continue;
    const a = h * Math.PI / 6;
    const dx = Math.sin(a), dy = -Math.cos(a);
    ctx.moveTo(0, 0);
    ctx.lineTo(dx * len, dy * len);
  }
  ctx.stroke();

  ctx.strokeStyle = '#E00000';
  ctx.lineWidth = 1 * dpr;
  ctx.beginPath();
  for (const h of [3, 6, 9]) {
    const a = h * Math.PI / 6;
    const dx = Math.sin(a), dy = -Math.cos(a);
    ctx.moveTo(0, 0);
    ctx.lineTo(dx * len, dy * len);
  }
  ctx.stroke();
  ctx.restore();
}

// Render BRC streets — concentric rings as annular sectors, plus radial
// avenues / Community Paths as oriented rectangles — into a single translucent
// green fill. All subpaths share the same winding direction (clockwise in math
// Y-up) so the nonzero fill rule keeps overlaps uniformly translucent.
function drawScaleRings() {
  const cx = goldenSpike.x, cy = goldenSpike.y;
  const u = mapScale;
  const N = 120; // arc segments — plenty smooth at any reasonable zoom
  ctx.fillStyle = 'rgba(0, 200, 0, 0.35)';
  ctx.beginPath();

  // Annular sectors: outer arc 2:00 → 10:00 (CW in math Y-up) then inner arc back.
  for (const [innerFt, widthFt] of SCALE_RINGS) {
    const r1 = innerFt * u;
    const r2 = (innerFt + widthFt) * u;
    for (let i = 0; i <= N; i++) {
      const h = 2 + 8 * (i / N);
      const a = h * Math.PI / 6;
      const x = cx + r2 * Math.sin(a);
      const y = cy + r2 * Math.cos(a);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    for (let i = N; i >= 0; i--) {
      const h = 2 + 8 * (i / N);
      const a = h * Math.PI / 6;
      ctx.lineTo(cx + r1 * Math.sin(a), cy + r1 * Math.cos(a));
    }
    ctx.closePath();
  }

  // Radial rectangles: traverse inner+perp → inner−perp → outer−perp → outer+perp
  // which is CW in math Y-up, matching the annular sectors so overlaps stay
  // filled (rather than carved out) under the nonzero rule.
  for (const { hour, widthFt, fromFt, toFt } of SCALE_RADIALS) {
    const a = hour * Math.PI / 6;
    const sx = Math.sin(a), sy = Math.cos(a);
    const px = Math.cos(a), py = -Math.sin(a);
    const hw = (widthFt * u) / 2;
    const r1 = fromFt * u, r2 = toFt * u;
    const ix = cx + r1 * sx, iy = cy + r1 * sy;
    const ox = cx + r2 * sx, oy = cy + r2 * sy;
    ctx.moveTo(ix + px * hw, iy + py * hw);
    ctx.lineTo(ix - px * hw, iy - py * hw);
    ctx.lineTo(ox - px * hw, oy - py * hw);
    ctx.lineTo(ox + px * hw, oy + py * hw);
    ctx.closePath();
  }

  ctx.fill();
}

// Scale bar at bottom-center. Width snaps to a 1/2/5 × 10^n number of feet
// closest to ~100 CSS px wide, so the labelled length is always a round value.
function drawScaleBar() {
  const pxPerFt = mapScale * view.scale;
  if (!isFinite(pxPerFt) || pxPerFt <= 0) return;
  const targetPx = 100 * dpr;
  const targetFt = targetPx / pxPerFt;
  const exp = Math.floor(Math.log10(targetFt));
  const base = Math.pow(10, exp);
  const mult = targetFt / base;
  const nice = (mult < 1.5 ? 1 : mult < 3.5 ? 2 : mult < 7.5 ? 5 : 10) * base;
  const widthPx = nice * pxPerFt;
  if (!isFinite(widthPx) || widthPx < 10) return;

  const cx = canvas.width / 2;
  const margin = 16 * dpr;
  const tickH = 6 * dpr;
  const fontPx = 11 * dpr;
  const padX = 10 * dpr, padY = 4 * dpr, gap = 3 * dpr;
  const label = nice.toLocaleString('en-US') + ' ft';

  ctx.font = fontPx + 'px sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  const textW = ctx.measureText(label).width;

  const boxW = Math.max(widthPx, textW) + padX * 2;
  const boxH = fontPx + gap + tickH + padY * 2;
  const boxX = cx - boxW / 2;
  const boxY = canvas.height - margin - boxH;

  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  ctx.fillRect(boxX, boxY, boxW, boxH);
  ctx.strokeStyle = 'rgba(0,0,0,0.2)';
  ctx.lineWidth = 1 * dpr;
  ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1);

  const barY = boxY + boxH - padY;
  const x1 = cx - widthPx / 2, x2 = cx + widthPx / 2;
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 1.5 * dpr;
  ctx.beginPath();
  ctx.moveTo(x1, barY); ctx.lineTo(x2, barY);
  ctx.moveTo(x1, barY - tickH); ctx.lineTo(x1, barY);
  ctx.moveTo(x2, barY - tickH); ctx.lineTo(x2, barY);
  ctx.stroke();

  ctx.fillStyle = '#000';
  ctx.fillText(label, cx, barY - tickH - gap);
}

// Detect "frontage": polygon segments that lie along a real BRC street, either
// an annular ring curb (inner or outer edge) or a radial avenue / Community
// Path curb. Requires the spike + scale to be calibrated; tolerates a 5'
// fudge factor since hand-traced polygons rarely sit exactly on the curb.
//
// Handles both straight segments (L, Z-implied close) and cubic curves (C, V,
// Y). The PDF typically approximates annular arcs with one or two beziers per
// quadrant, so curve-handling is essential to catch most annular frontage.
// Curves are checked for annular frontage only (radials are straight by
// definition); if matched, the original bezier is preserved for rendering so
// the orange overlay traces the actual arc rather than its chord.
const FRONTAGE_CURVE_SAMPLES = 9; // t=0,0.125,…,1 — enough to catch any deviation from a curb arc
// Discard segments with visible extent below this many PDF units. Z-closes
// frequently produce a zero-length L when the polygon's last drawn point
// already matches the M anchor; without this filter those phantom segments
// pass the curb test (a point trivially lies along its own distance to a
// curb), pollute edge grouping, and produce zero-vector tangents.
const FRONTAGE_MIN_SEG_LEN = 0.5;

function frontageSegments(cmds) {
  if (!goldenSpike || !(mapScale > 0)) return [];
  const fudge = 5 * mapScale;
  const sx = goldenSpike.x, sy = goldenSpike.y;

  const annularRadii = [];
  for (const [innerFt, widthFt] of SCALE_RINGS) {
    annularRadii.push(innerFt * mapScale);
    annularRadii.push((innerFt + widthFt) * mapScale);
  }

  const distToSpike = (x, y) => Math.hypot(x - sx, y - sy);

  const isLineAlongAnnular = (x1, y1, x2, y2) => {
    const d1 = distToSpike(x1, y1), d2 = distToSpike(x2, y2);
    for (const r of annularRadii) {
      if (Math.abs(d1 - r) < fudge && Math.abs(d2 - r) < fudge) return true;
    }
    return false;
  };

  const isLineAlongRadial = (x1, y1, x2, y2) => {
    const dx1 = x1 - sx, dy1 = y1 - sy;
    const dx2 = x2 - sx, dy2 = y2 - sy;
    for (const { hour, widthFt, fromFt, toFt } of SCALE_RADIALS) {
      const a = hour * Math.PI / 6;
      const dirX = Math.sin(a), dirY = Math.cos(a);
      const perpX = Math.cos(a), perpY = -Math.sin(a);
      const along1 = dx1 * dirX + dy1 * dirY;
      const along2 = dx2 * dirX + dy2 * dirY;
      const fromPdf = fromFt * mapScale - fudge;
      const toPdf   = toFt   * mapScale + fudge;
      if (along1 < fromPdf || along1 > toPdf) continue;
      if (along2 < fromPdf || along2 > toPdf) continue;
      const perp1 = dx1 * perpX + dy1 * perpY;
      const perp2 = dx2 * perpX + dy2 * perpY;
      const hw = (widthFt / 2) * mapScale;
      if (Math.abs(perp1 - hw) < fudge && Math.abs(perp2 - hw) < fudge) return true;
      if (Math.abs(perp1 + hw) < fudge && Math.abs(perp2 + hw) < fudge) return true;
    }
    return false;
  };

  // Sample a cubic bezier at FRONTAGE_CURVE_SAMPLES points and check whether
  // all samples fall within `fudge` of the same annular curb radius. Tracks
  // min/max distance per radius — if (max - r) and (r - min) both stay under
  // fudge for some r, the curve hugs that curb.
  const isCurveAlongAnnular = (p0, p1, p2, p3) => {
    let minD = Infinity, maxD = -Infinity;
    for (let i = 0; i < FRONTAGE_CURVE_SAMPLES; i++) {
      const t = i / (FRONTAGE_CURVE_SAMPLES - 1);
      const u = 1 - t;
      const w0 = u*u*u, w1 = 3*u*u*t, w2 = 3*u*t*t, w3 = t*t*t;
      const x = w0*p0[0] + w1*p1[0] + w2*p2[0] + w3*p3[0];
      const y = w0*p0[1] + w1*p1[1] + w2*p2[1] + w3*p3[1];
      const d = distToSpike(x, y);
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
    for (const r of annularRadii) {
      if (maxD - r < fudge && r - minD < fudge) return true;
    }
    return false;
  };

  const tooShort = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1) < FRONTAGE_MIN_SEG_LEN;

  const out = [];
  let startX = 0, startY = 0, cx = 0, cy = 0;
  for (const c of cmds) {
    switch (c[0]) {
      case 'M':
        cx = c[1]; cy = c[2]; startX = cx; startY = cy;
        break;
      case 'L': {
        const x = c[1], y = c[2];
        if (!tooShort(cx, cy, x, y) &&
            (isLineAlongAnnular(cx, cy, x, y) || isLineAlongRadial(cx, cy, x, y))) {
          out.push({ t: 'L', x0: cx, y0: cy, x: x, y: y });
        }
        cx = x; cy = y;
        break;
      }
      case 'C': {
        // [_, ax, ay, bx, by, x, y] — standard cubic
        const ax = c[1], ay = c[2], bx = c[3], by = c[4], x = c[5], y = c[6];
        if (!tooShort(cx, cy, x, y) && isCurveAlongAnnular([cx, cy], [ax, ay], [bx, by], [x, y])) {
          out.push({ t: 'C', x0: cx, y0: cy, ax, ay, bx, by, x, y });
        }
        cx = x; cy = y;
        break;
      }
      case 'V': {
        // [_, bx, by, x, y] — first control implicit = current point
        const bx = c[1], by = c[2], x = c[3], y = c[4];
        if (!tooShort(cx, cy, x, y) && isCurveAlongAnnular([cx, cy], [cx, cy], [bx, by], [x, y])) {
          out.push({ t: 'C', x0: cx, y0: cy, ax: cx, ay: cy, bx, by, x, y });
        }
        cx = x; cy = y;
        break;
      }
      case 'Y': {
        // [_, ax, ay, x, y] — second control implicit = end point
        const ax = c[1], ay = c[2], x = c[3], y = c[4];
        if (!tooShort(cx, cy, x, y) && isCurveAlongAnnular([cx, cy], [ax, ay], [x, y], [x, y])) {
          out.push({ t: 'C', x0: cx, y0: cy, ax, ay, bx: x, by: y, x, y });
        }
        cx = x; cy = y;
        break;
      }
      case 'Z':
        if (!tooShort(cx, cy, startX, startY) &&
            (isLineAlongAnnular(cx, cy, startX, startY) || isLineAlongRadial(cx, cy, startX, startY))) {
          out.push({ t: 'L', x0: cx, y0: cy, x: startX, y: startY });
        }
        cx = startX; cy = startY;
        break;
    }
  }
  return out;
}

function drawFrontage(segments) {
  if (!segments.length) return;
  const s = view.scale;
  ctx.strokeStyle = '#FF8800'; // orange
  ctx.lineWidth = (dpr / s) * 4; // 4 CSS px — clearly thicker than the 1 px camp outline
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  for (const seg of segments) {
    ctx.moveTo(seg.x0, seg.y0);
    if (seg.t === 'L') {
      ctx.lineTo(seg.x, seg.y);
    } else {
      ctx.bezierCurveTo(seg.ax, seg.ay, seg.bx, seg.by, seg.x, seg.y);
    }
  }
  ctx.stroke();
}

// Pin location for a hovered camp. The frontage detector emits one segment
// per polygon cmd, so a single conceptual frontage edge along one street is
// commonly split into multiple segments — the artist will insert extra
// vertices, and curved annular frontages are split across two beziers by the
// PDF. We therefore *group* consecutive segments that share an endpoint into
// "edges" first, then classify:
//   1. Exactly one edge → arc-length midpoint of the whole edge chain.
//   2. Exactly two edges whose ends touch and meet at a tangent angle in
//      [80°, 100°] → that shared vertex (the L corner).
//   3. Anything else (no frontage, disjoint frontages on opposite block sides,
//      three+ edges, or a two-edge join outside the corner-angle window) →
//      polygon centroid.
const PIN_VERTEX_EPS = 0.5;            // PDF units — shared-endpoint tolerance
const PIN_CORNER_ANGLE_MIN_DEG = 80;
const PIN_CORNER_ANGLE_MAX_DEG = 100;
const PIN_CURVE_LEN_SAMPLES = 16;      // arc-length integration steps per cubic

// Direction the segment heads away from one of its endpoints. For an L this
// is just the chord; for a cubic it's the start/end tangent (with fallback
// when a control point coincides with its anchor — V/Y normalized segments).
function segmentOutwardTangent(seg, atStart) {
  if (seg.t === 'L') {
    return atStart
      ? [seg.x - seg.x0, seg.y - seg.y0]
      : [seg.x0 - seg.x, seg.y0 - seg.y];
  }
  const cands = atStart
    ? [[seg.ax - seg.x0, seg.ay - seg.y0],
       [seg.bx - seg.x0, seg.by - seg.y0],
       [seg.x  - seg.x0, seg.y  - seg.y0]]
    : [[seg.bx - seg.x, seg.by - seg.y],
       [seg.ax - seg.x, seg.ay - seg.y],
       [seg.x0 - seg.x, seg.y0 - seg.y]];
  for (const v of cands) {
    if (Math.hypot(v[0], v[1]) > 1e-9) return v;
  }
  return [0, 0];
}

function segmentLength(seg) {
  if (seg.t === 'L') return Math.hypot(seg.x - seg.x0, seg.y - seg.y0);
  let len = 0, px = seg.x0, py = seg.y0;
  for (let i = 1; i <= PIN_CURVE_LEN_SAMPLES; i++) {
    const t = i / PIN_CURVE_LEN_SAMPLES, u = 1 - t;
    const w0 = u*u*u, w1 = 3*u*u*t, w2 = 3*u*t*t, w3 = t*t*t;
    const x = w0*seg.x0 + w1*seg.ax + w2*seg.bx + w3*seg.x;
    const y = w0*seg.y0 + w1*seg.ay + w2*seg.by + w3*seg.y;
    len += Math.hypot(x - px, y - py);
    px = x; py = y;
  }
  return len;
}

// Point on a segment at the given arc-length distance from its start. For
// cubics, walks the sampled polyline and lerps between adjacent samples.
function segmentPointAtLength(seg, dist) {
  if (seg.t === 'L') {
    const total = Math.hypot(seg.x - seg.x0, seg.y - seg.y0);
    const f = total > 0 ? Math.max(0, Math.min(1, dist / total)) : 0;
    return { x: seg.x0 + f * (seg.x - seg.x0), y: seg.y0 + f * (seg.y - seg.y0) };
  }
  let accum = 0, px = seg.x0, py = seg.y0;
  for (let i = 1; i <= PIN_CURVE_LEN_SAMPLES; i++) {
    const t = i / PIN_CURVE_LEN_SAMPLES, u = 1 - t;
    const w0 = u*u*u, w1 = 3*u*u*t, w2 = 3*u*t*t, w3 = t*t*t;
    const x = w0*seg.x0 + w1*seg.ax + w2*seg.bx + w3*seg.x;
    const y = w0*seg.y0 + w1*seg.ay + w2*seg.by + w3*seg.y;
    const dl = Math.hypot(x - px, y - py);
    if (accum + dl >= dist) {
      const f = dl > 0 ? (dist - accum) / dl : 0;
      return { x: px + f * (x - px), y: py + f * (y - py) };
    }
    accum += dl; px = x; py = y;
  }
  return { x: px, y: py };
}

// Group segments into maximal contiguous chains where seg[i].end == seg[i+1].start.
function groupFrontageEdges(segments) {
  const edges = [];
  let cur = [];
  for (const seg of segments) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      if (Math.hypot(prev.x - seg.x0, prev.y - seg.y0) >= PIN_VERTEX_EPS) {
        edges.push(cur);
        cur = [];
      }
    }
    cur.push(seg);
  }
  if (cur.length) edges.push(cur);
  return edges;
}

// Arc-length midpoint of a chain of one or more segments.
function edgeMidpoint(edge) {
  const lens = edge.map(segmentLength);
  let total = 0;
  for (const l of lens) total += l;
  if (total === 0) return { x: edge[0].x0, y: edge[0].y0 };
  const target = total / 2;
  let accum = 0;
  for (let i = 0; i < edge.length; i++) {
    if (accum + lens[i] >= target) return segmentPointAtLength(edge[i], target - accum);
    accum += lens[i];
  }
  const last = edge[edge.length - 1];
  return { x: last.x, y: last.y };
}

function pinLocation(cmds, segments) {
  const edges = groupFrontageEdges(segments);
  if (edges.length === 1) return edgeMidpoint(edges[0]);
  if (edges.length === 2) {
    const e1 = edges[0], e2 = edges[1];
    const ends1 = [
      { x: e1[0].x0, y: e1[0].y0, atStart: true,  seg: e1[0] },
      { x: e1[e1.length-1].x, y: e1[e1.length-1].y, atStart: false, seg: e1[e1.length-1] },
    ];
    const ends2 = [
      { x: e2[0].x0, y: e2[0].y0, atStart: true,  seg: e2[0] },
      { x: e2[e2.length-1].x, y: e2[e2.length-1].y, atStart: false, seg: e2[e2.length-1] },
    ];
    let bestD = Infinity, bestA = null, bestB = null;
    for (const a of ends1) for (const b of ends2) {
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < bestD) { bestD = d; bestA = a; bestB = b; }
    }
    if (bestD < PIN_VERTEX_EPS) {
      const ta = segmentOutwardTangent(bestA.seg, bestA.atStart);
      const tb = segmentOutwardTangent(bestB.seg, bestB.atStart);
      const ma = Math.hypot(ta[0], ta[1]), mb = Math.hypot(tb[0], tb[1]);
      if (ma > 0 && mb > 0) {
        const cos = Math.max(-1, Math.min(1, (ta[0]*tb[0] + ta[1]*tb[1]) / (ma * mb)));
        const deg = Math.acos(cos) * 180 / Math.PI;
        if (deg >= PIN_CORNER_ANGLE_MIN_DEG && deg <= PIN_CORNER_ANGLE_MAX_DEG) {
          return { x: bestA.x, y: bestA.y };
        }
      }
    }
  }
  return polygonCentroid(cmds);
}

// Area-weighted centroid via the shoelace formula. Curves are flattened by
// sampling — accurate enough for camp polygons, which are nearly rectangular.
// Falls back to a vertex average if the polygon is degenerate (zero signed
// area), and to the bounding-box center if there are fewer than 3 vertices.
const PIN_CENTROID_CURVE_SAMPLES = 8;

// Convert a PDF user-space point to geographic (lat, lon) using the spike
// location + map scale + BRC orientation. The 4:30↔10:30 diagonal is the real-
// world N-S axis (10:30 = N, 4:30 = S), so 12:00 sits at azimuth 45° (NE):
//   PDF +Y (clock 12) → (east, north) = (cos45°,  cos45°)
//   PDF +X (clock 3)  → (east, north) = (cos45°, −cos45°)
// Flat-earth conversion suffices for the ~1.5-mile city footprint.
function pdfToLatLon(pdfX, pdfY) {
  if (!goldenSpike || !mapScale || !spikeLatLon) return null;
  const dxFt = (pdfX - goldenSpike.x) / mapScale;
  const dyFt = (pdfY - goldenSpike.y) / mapScale;
  const C = Math.SQRT1_2; // cos 45° = sin 45°
  const eastFt  = C * (dxFt + dyFt);
  const northFt = C * (dyFt - dxFt);
  const phi = spikeLatLon.lat * Math.PI / 180;
  const mPerDegLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mPerDegLon = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi) + 0.118 * Math.cos(5 * phi);
  const M_PER_FT = 0.3048;
  return {
    latitude:  spikeLatLon.lat + northFt * M_PER_FT / mPerDegLat,
    longitude: spikeLatLon.lon + eastFt  * M_PER_FT / mPerDegLon,
  };
}

// Walk `cmds` and emit a polyline of [x, y] PDF points. Curves are sampled at
// PIN_CENTROID_CURVE_SAMPLES per segment (cubic Bernstein basis); 'Z' resets
// the cursor to the start but does NOT push a closure point. Callers that
// need explicit ring closure (e.g. GeoJSON) append a copy of the first point
// themselves.
function flattenCmds(cmds) {
  const pts = [];
  let cx = 0, cy = 0, startX = 0, startY = 0;
  const sampleBezier = (p0, p1, p2, p3) => {
    for (let i = 1; i <= PIN_CENTROID_CURVE_SAMPLES; i++) {
      const t = i / PIN_CENTROID_CURVE_SAMPLES;
      const u = 1 - t;
      const w0 = u*u*u, w1 = 3*u*u*t, w2 = 3*u*t*t, w3 = t*t*t;
      pts.push([
        w0*p0[0] + w1*p1[0] + w2*p2[0] + w3*p3[0],
        w0*p0[1] + w1*p1[1] + w2*p2[1] + w3*p3[1],
      ]);
    }
  };
  for (const c of cmds) {
    switch (c[0]) {
      case 'M': cx = c[1]; cy = c[2]; startX = cx; startY = cy; pts.push([cx, cy]); break;
      case 'L': cx = c[1]; cy = c[2]; pts.push([cx, cy]); break;
      case 'C':
        sampleBezier([cx, cy], [c[1], c[2]], [c[3], c[4]], [c[5], c[6]]);
        cx = c[5]; cy = c[6]; break;
      case 'V':
        sampleBezier([cx, cy], [cx, cy], [c[1], c[2]], [c[3], c[4]]);
        cx = c[3]; cy = c[4]; break;
      case 'Y':
        sampleBezier([cx, cy], [c[1], c[2]], [c[3], c[4]], [c[3], c[4]]);
        cx = c[3]; cy = c[4]; break;
      case 'Z': cx = startX; cy = startY; break;
    }
  }
  return pts;
}

function polygonCentroid(cmds) {
  const pts = flattenCmds(cmds);
  if (pts.length < 3) {
    if (!pts.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  }
  let area2 = 0, accX = 0, accY = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    const cross = pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1];
    area2 += cross;
    accX += (pts[i][0] + pts[j][0]) * cross;
    accY += (pts[i][1] + pts[j][1]) * cross;
  }
  if (Math.abs(area2) < 1e-9) {
    let sx = 0, sy = 0;
    for (const [x, y] of pts) { sx += x; sy += y; }
    return { x: sx / pts.length, y: sy / pts.length };
  }
  return { x: accX / (3 * area2), y: accY / (3 * area2) };
}

// Build a GeoJSON Polygon outer ring (array of [longitude, latitude] pairs) in
// true geographic coordinates for one Camp Outlines path. Curves are flattened
// at the same density as the centroid. Ring is explicitly closed (last == first).
// Returns null if the polygon is degenerate or geocoding is unavailable.
function polygonToLatLngRing(cmds) {
  const pts = flattenCmds(cmds);
  if (pts.length < 3) return null;
  const ring = [];
  for (const [x, y] of pts) {
    const ll = pdfToLatLon(x, y);
    if (!ll) return null;
    ring.push([ll.longitude, ll.latitude]);
  }
  const first = ring[0], last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    ring.push([first[0], first[1]]);
  }
  return ring;
}

// Google-Maps-style location pin: red teardrop with a white inset dot. Drawn
// in screen space so the pin is a constant size regardless of zoom; the tip
// sits exactly on (pdfX, pdfY).
function drawPin(pdfX, pdfY) {
  if (!layerData) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const [devX, devY] = pdfToDevice(pdfX, pdfY);

  const r = 9 * dpr;
  const h = 26 * dpr;
  const cx = devX;
  const cy = devY - h + r;
  const dy = devY - cy;

  // Tangent-point geometry from the tip to the head circle. dy > r always
  // holds here (r=9, h=26 → dy=17), so sinA is well-defined.
  const sinA = r / dy;
  const cosA = Math.sqrt(Math.max(0, 1 - sinA * sinA));
  const angL = Math.PI - Math.asin(sinA);
  const angR = Math.asin(sinA);

  ctx.beginPath();
  ctx.moveTo(devX, devY);
  ctx.lineTo(cx - r * cosA, cy + r * sinA);
  // anticlockwise=false → canvas traces increasing angle; with end < start it
  // adds 2π, so the arc goes over the top of the head (visually clockwise).
  ctx.arc(cx, cy, r, angL, angR, false);
  ctx.closePath();

  ctx.fillStyle = '#E53935';
  ctx.fill();
  ctx.strokeStyle = '#7A1A18';
  ctx.lineWidth = 1.5 * dpr;
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.42, 0, 2 * Math.PI);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();

  ctx.restore();
}

function drawGoldenSpikeCross(pdfX, pdfY, color) {
  if (!layerData) return;
  const [devX, devY] = pdfToDevice(pdfX, pdfY);
  const armPx = 30 * dpr;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2 * dpr;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(devX - armPx, devY);
  ctx.lineTo(devX + armPx, devY);
  ctx.moveTo(devX, devY - armPx);
  ctx.lineTo(devX, devY + armPx);
  ctx.stroke();
}

// Zoom about a point given in actual (rotated) screen device pixels, preserving
// the PDF coord under that point. tx/ty live in the unrotated frame, so we
// inverse-rotate the anchor before applying the standard zoom adjustment.
function zoomAt(devX, devY, factor) {
  const minS = 0.001, maxS = 200;
  const [ax, ay] = unrotateScreen(devX, devY);
  const newScale = Math.max(minS, Math.min(maxS, view.scale * factor));
  const eff = newScale / view.scale;
  view.scale = newScale;
  view.tx = ax + (view.tx - ax) * eff;
  view.ty = ay + (view.ty - ay) * eff;
  updateHoverFromCursor();
  requestDraw();
}

// Translate the view by a delta given in actual (rotated) screen device pixels.
// tx/ty live in the unrotated frame, so the delta is inverse-rotated first.
function panByScreen(dxDev, dyDev) {
  if (!view.rotation) {
    view.tx += dxDev;
    view.ty += dyDev;
    return;
  }
  const c = Math.cos(view.rotation), sn = Math.sin(view.rotation);
  view.tx += dxDev * c + dyDev * sn;
  view.ty += -dxDev * sn + dyDev * c;
}

// Wheel: zoom (mouse wheel + macOS trackpad pinch via wheel + ctrlKey)
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = Math.exp(-e.deltaY * 0.002);
  zoomAt(e.clientX * dpr, e.clientY * dpr, factor);
}, { passive: false });

// Drag-to-pan, with click-vs-drag detection so drawing-mode can use clicks
// to add vertices while still allowing the user to pan around mid-draw.
let dragging = false;
let dragLastX = 0, dragLastY = 0;
let dragStartX = 0, dragStartY = 0;
const CLICK_MOVE_THRESHOLD = 4; // CSS pixels; below this we treat mouseup as a click

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  dragging = true;
  dragLastX = e.clientX;
  dragLastY = e.clientY;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  canvas.style.cursor = drawingMode
    ? 'crosshair'
    : (goldenSpikeMode === 'picking' ? CIRCLE_CURSOR : 'grabbing');
});
window.addEventListener('mousemove', (e) => {
  lastClientX = e.clientX;
  lastClientY = e.clientY;
  if (goldenSpikeMode === 'picking') requestDraw();
  if (drawingMode && layerData) {
    const raw = deviceToPdf(e.clientX * dpr, e.clientY * dpr);
    const snap = findSnapPoint(raw[0], raw[1]);
    if (snap) {
      drawingCursorPdf = snap;
      drawingSnapHit = snap;
    } else {
      drawingCursorPdf = raw;
      drawingSnapHit = null;
    }
    requestDraw();
  }
  if (dragging) {
    panByScreen((e.clientX - dragLastX) * dpr, (e.clientY - dragLastY) * dpr);
    dragLastX = e.clientX;
    dragLastY = e.clientY;
    requestDraw();
  } else if (!drawingMode) {
    updateHoverFromCursor();
  }
});
window.addEventListener('mouseup', (e) => {
  if (!dragging) return;
  dragging = false;
  const totalMove = Math.abs(e.clientX - dragStartX) + Math.abs(e.clientY - dragStartY);
  if (drawingMode) {
    canvas.style.cursor = 'crosshair';
    if (totalMove < CLICK_MOVE_THRESHOLD) handleDrawingClick(e.clientX, e.clientY);
  } else {
    canvas.style.cursor = goldenSpikeMode === 'picking' ? CIRCLE_CURSOR : 'grab';
    updateHoverFromCursor();
  }
});
canvas.addEventListener('mouseleave', () => {
  if (hoveredIdx !== -1) {
    hoveredIdx = -1;
    hoveredName = '';
    requestDraw();
  }
});

// Touch: 1 finger = pan, 2 fingers = pinch + pan
let touchState = null;
canvas.addEventListener('touchstart', (e) => {
  if (e.touches.length === 1) {
    touchState = { mode: 'pan', x: e.touches[0].clientX, y: e.touches[0].clientY };
  } else if (e.touches.length === 2) {
    const [a, b] = e.touches;
    touchState = {
      mode: 'pinch',
      d: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
      cx: (a.clientX + b.clientX) / 2,
      cy: (a.clientY + b.clientY) / 2,
    };
  } else {
    touchState = null;
  }
}, { passive: false });
canvas.addEventListener('touchmove', (e) => {
  if (!touchState) return;
  e.preventDefault();
  if (touchState.mode === 'pan' && e.touches.length === 1) {
    const t = e.touches[0];
    panByScreen((t.clientX - touchState.x) * dpr, (t.clientY - touchState.y) * dpr);
    touchState.x = t.clientX;
    touchState.y = t.clientY;
    requestDraw();
  } else if (touchState.mode === 'pinch' && e.touches.length === 2) {
    const [a, b] = e.touches;
    const d  = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    const cx = (a.clientX + b.clientX) / 2;
    const cy = (a.clientY + b.clientY) / 2;
    zoomAt(cx * dpr, cy * dpr, d / touchState.d);
    panByScreen((cx - touchState.cx) * dpr, (cy - touchState.cy) * dpr);
    touchState.d = d;
    touchState.cx = cx;
    touchState.cy = cy;
    requestDraw();
  }
}, { passive: false });
canvas.addEventListener('touchend', () => { touchState = null; });
canvas.addEventListener('touchcancel', () => { touchState = null; });

// Compass: click toggles between "12:00 up" (PDF-native) and "north up". The
// needle inside the icon always points at true north on screen, so it tilts
// in the 12:00-up mode and points straight up in north-up mode.
function updateCompassIcon() {
  const svg = compassEl.querySelector('svg');
  if (!svg) return;
  // Needle rotation (CW from screen-up) = angle of true north on screen.
  // True north sits at PDF-clock-face 10:30 = -45° (CCW) from 12:00; map
  // rotation θ moves 12:00 to (θ CW from up); thus N is at (θ - 45°) CW from up.
  const deg = (view.rotation * 180 / Math.PI) - 45;
  svg.style.transform = `rotate(${deg}deg)`;
}

function setMapRotation(rad) {
  if (view.rotation === rad) return;
  // Pivot around the golden spike if it's known, so it stays put on screen
  // across the toggle. Otherwise the canvas center is the rotation fixed point,
  // so no tx/ty change is needed.
  if (goldenSpike && layerData) {
    const [sx, sy] = pdfToDevice(goldenSpike.x, goldenSpike.y); // with OLD rotation
    view.rotation = rad;
    const [ux, uy] = unrotateScreen(sx, sy);                    // with NEW rotation
    view.tx = ux - view.scale * goldenSpike.x;
    view.ty = uy - view.scale * (layerData.height - goldenSpike.y);
  } else {
    view.rotation = rad;
  }
  updateHoverFromCursor();
  updateCompassIcon();
  requestDraw();
}

compassEl.addEventListener('click', () => {
  const target = view.rotation === 0 ? BRC_NORTH_ROTATION : 0;
  setMapRotation(target);
});

updateCompassIcon();

function onResize() {
  if (!layerData || !view.initialized) {
    sizeCanvas();
    if (layerData) fitToWindow();
    requestDraw();
    return;
  }
  const oldCxDev = canvas.width  / 2;
  const oldCyDev = canvas.height / 2;
  const pdfH = layerData.height;
  const pdfCx = (oldCxDev - view.tx) / view.scale;
  const pdfCy = pdfH - (oldCyDev - view.ty) / view.scale;
  sizeCanvas();
  view.tx = canvas.width  / 2 - view.scale * pdfCx;
  view.ty = canvas.height / 2 - view.scale * (pdfH - pdfCy);
  requestDraw();
}
window.addEventListener('resize', onResize);

window.addEventListener('keydown', (e) => {
  if (goldenSpikeMode === 'picking' && e.key === 'Enter') {
    e.preventDefault();
    proposeGoldenSpike();
    return;
  }
  if (scaleMode === 'adjusting') {
    if (e.key === '+' || e.key === '=') { e.preventDefault(); bumpScale(+1); return; }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); bumpScale(-1); return; }
    if (e.key === '>' || e.key === '.') { e.preventDefault(); bumpScaleStep(+1); return; }
    if (e.key === '<' || e.key === ',') { e.preventDefault(); bumpScaleStep(-1); return; }
    if (e.key === 'Enter')              { e.preventDefault(); acceptScale(); return; }
  }
  if (drawingMode) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (drawingPoints.length >= 3) finalizeDrawing();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelDrawing();
      return;
    }
  }
  if (e.key === '0' || e.key.toLowerCase() === 'f') {
    fitToWindow();
    updateHoverFromCursor();
    requestDraw();
  }
});

canvas.style.cursor = 'grab';
sizeCanvas();

Promise.all([
  fetch('/layers.json').then(r => r.json()),
  fetch('/camps.json').then(r => r.json()).catch(() => []),
  fetch('/corrections.json').then(r => r.json()).catch(() => ({ corrections: [] })),
]).then(([d, camps, correctionsDoc]) => {
  layerData = d;
  for (const c of (Array.isArray(camps) ? camps : [])) {
    if (!c || typeof c.name !== 'string') continue;
    const k = normalizeName(c.name);
    if (!k) continue;
    if (!canonicalByKey.has(k)) canonicalByKey.set(k, c.name);
    if (!campDataByKey.has(k)) campDataByKey.set(k, c);
  }
  // Apply persisted corrections to the in-memory layerData BEFORE buildHitTest /
  // unclosed-list / name precompute so all downstream logic sees the corrected geometry.
  const corrections = (correctionsDoc && correctionsDoc.corrections) || [];
  applyCorrections(layerData, corrections);
  // Step is "done" if the user has ever added a polygon or explicitly dismissed
  // the prompt — either way they aren't prompted again on future loads.
  addPolygonsStepDone = corrections.some(c =>
    c && (c.type === 'add_polygon' || c.type === 'add_polygons_done')
  );
  buildHitTest();
  buildCampNameArtwork();
  buildCallouts();
  buildUnclosedList();
  if (unclosedList.length) console.log(`Unclosed camp outlines (drawn red): ${unclosedList.length}`);
  precomputeNames();
  applyNameOverrides(corrections);
  applyGoldenSpike(corrections);
  applyMapScale(corrections);
  applySpikeLatLon(corrections);
  if (!goldenSpike) goldenSpikeMode = 'prompt';
  else if (!mapScale) scaleMode = 'prompt';
  else if (!spikeLatLon) latLonMode = 'entering';
  buildUnmatchedList();
  if (unmatchedList.length) console.log(`Unmatched camps: ${unmatchedList.length}`);
  fitToWindow();
  renderStatusBar();
  requestDraw();
}).catch(err => {
  console.error('Failed to load layers:', err);
  document.body.textContent = 'Failed to load /layers.json — see console.';
});
