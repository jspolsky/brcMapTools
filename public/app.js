const canvas = document.getElementById('map');
const ctx = canvas.getContext('2d');
let layerData = null;
let dpr = 1;

// View: PDF point (x, y) maps to device px (tx + scale*x, ty + scale*(pdfH - y)).
const view = { scale: 1, tx: 0, ty: 0, initialized: false };

// Hit-test data for Camp Outlines (built once after fetch).
let campOutlines = [];          // [{ path: Path2D, bbox, cmds, name, matched }]
let callouts = [];              // [{ aX, aY, bX, bY }] — leader lines from Listed Name Callouts
let canonicalByKey = new Map(); // normalizedKey -> original camps.json name
let matchedKeys = new Set();    // normalizedKeys we did successfully match on the map
let hoveredIdx = -1;
let hoveredName = '';
let lastClientX = 0, lastClientY = 0;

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
  const sx = (canvas.width  - 2 * margin) / width;
  const sy = (canvas.height - 2 * margin) / height;
  const s = Math.min(sx, sy);
  view.scale = s;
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
  matchedKeys = new Set();
  let matched = 0, unmatched = 0;
  for (const co of campOutlines) {
    const name = findCalloutNameForPath(co) || findCampNameForPath(co);
    co.name = name;
    const key = name ? normalizeName(name) : '';
    if (name && canonicalByKey.size && canonicalByKey.has(key)) {
      co.matched = true;
      matchedKeys.add(key);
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

function postDiagnostics() {
  if (!canonicalByKey.size) return;
  // Canonical entries we never found on the map.
  const unmatchedCanonical = [];
  for (const [key, original] of canonicalByKey) {
    if (!matchedKeys.has(key)) unmatchedCanonical.push(original);
  }
  unmatchedCanonical.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  // Names we extracted from the map that don't resolve to anything in camps.json.
  // Dedupe by string but show how many polygons produced each (sometimes the same
  // wrong name comes out of multiple polygons — useful signal).
  const extractedCounts = new Map();
  for (const co of campOutlines) {
    if (co.matched || !co.name) continue;
    extractedCounts.set(co.name, (extractedCounts.get(co.name) || 0) + 1);
  }
  const unmatchedExtracted = [...extractedCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }))
    .map(([name, n]) => n > 1 ? `${name}\t(×${n})` : name);

  fetch('/diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unmatchedCanonical, unmatchedExtracted }),
  }).then(r => r.text()).then(t => console.log('Diagnostics written:', t.trim()))
    .catch(err => console.warn('Failed to POST diagnostics:', err));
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

function deviceToPdf(devX, devY) {
  const x = (devX - view.tx) / view.scale;
  const y = layerData.height - (devY - view.ty) / view.scale;
  return [x, y];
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

function draw() {
  if (!layerData) return;
  const { width, height, paths, texts = [] } = layerData;
  const { scale: s, tx, ty } = view;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // PDF user space (Y up) → device, with current view scale & offset.
  ctx.translate(tx, ty + height * s);
  ctx.scale(s, -s);

  // Diagnostic: any camp whose extracted name didn't match camps.json gets
  // a soft neon-pink fill so unidentified camps stand out.
  if (canonicalByKey.size) {
    ctx.fillStyle = 'rgba(255, 105, 180, 0.35)';
    for (const co of campOutlines) {
      if (co.matched) continue;
      ctx.fill(co.path);
    }
  }

  // Highlight fill goes UNDER the strokes and text so labels remain on top.
  if (hoveredIdx >= 0 && hoveredIdx < campOutlines.length) {
    ctx.fillStyle = '#FFFF00'; // neon yellow
    ctx.fill(campOutlines[hoveredIdx].path);
  }

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Pass 1: everything except unclosed Camp Outlines, in thin black.
  ctx.strokeStyle = '#000';
  ctx.lineWidth = dpr / s; // ≈ 1 CSS pixel regardless of zoom
  ctx.beginPath();
  for (const item of paths) {
    if (isUnclosedCampOutline(item)) continue;
    addCmdsToCurrentPath(item.cmds);
  }
  ctx.stroke();

  // Pass 2: unclosed Camp Outline polygons in red, double-width — so the artist's
  // missing closePath stands out at a glance.
  ctx.strokeStyle = '#FF0000';
  ctx.lineWidth = (dpr / s) * 2;
  ctx.beginPath();
  for (const item of paths) {
    if (!isUnclosedCampOutline(item)) continue;
    addCmdsToCurrentPath(item.cmds);
  }
  ctx.stroke();

  // Text labels in device-pixel space.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const t of texts) {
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

  // Bottom-right HUD: hovered camp name, 12pt sans-serif.
  if (hoveredName) {
    const fontPx = 12 * dpr;
    ctx.font = fontPx + 'px sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'right';
    const padX = 10 * dpr, padY = 8 * dpr, margin = 16 * dpr;
    const w = ctx.measureText(hoveredName).width;
    const boxW = w + padX * 2;
    const boxH = fontPx + padY * 2;
    const boxX = canvas.width  - margin - boxW;
    const boxY = canvas.height - margin - boxH;
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.strokeStyle = 'rgba(0,0,0,0.2)';
    ctx.lineWidth = 1 * dpr;
    ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1);
    ctx.fillStyle = '#000';
    ctx.fillText(hoveredName, boxX + boxW - padX, boxY + boxH - padY);
  }
}

// Zoom about a device-space point, preserving the PDF coord under that point.
function zoomAt(cx, cy, factor) {
  const minS = 0.001, maxS = 200;
  const newScale = Math.max(minS, Math.min(maxS, view.scale * factor));
  const eff = newScale / view.scale;
  view.scale = newScale;
  view.tx = cx + (view.tx - cx) * eff;
  view.ty = cy + (view.ty - cy) * eff;
  updateHoverFromCursor();
  requestDraw();
}

// Wheel: zoom (mouse wheel + macOS trackpad pinch via wheel + ctrlKey)
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = Math.exp(-e.deltaY * 0.002);
  zoomAt(e.clientX * dpr, e.clientY * dpr, factor);
}, { passive: false });

// Drag-to-pan
let dragging = false;
let dragLastX = 0, dragLastY = 0;
canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  dragging = true;
  dragLastX = e.clientX;
  dragLastY = e.clientY;
  canvas.style.cursor = 'grabbing';
});
window.addEventListener('mousemove', (e) => {
  lastClientX = e.clientX;
  lastClientY = e.clientY;
  if (dragging) {
    view.tx += (e.clientX - dragLastX) * dpr;
    view.ty += (e.clientY - dragLastY) * dpr;
    dragLastX = e.clientX;
    dragLastY = e.clientY;
    requestDraw();
  } else {
    updateHoverFromCursor();
  }
});
window.addEventListener('mouseup', () => {
  if (!dragging) return;
  dragging = false;
  canvas.style.cursor = 'grab';
  updateHoverFromCursor();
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
    view.tx += (t.clientX - touchState.x) * dpr;
    view.ty += (t.clientY - touchState.y) * dpr;
    touchState.x = t.clientX;
    touchState.y = t.clientY;
    requestDraw();
  } else if (touchState.mode === 'pinch' && e.touches.length === 2) {
    const [a, b] = e.touches;
    const d  = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    const cx = (a.clientX + b.clientX) / 2;
    const cy = (a.clientY + b.clientY) / 2;
    zoomAt(cx * dpr, cy * dpr, d / touchState.d);
    view.tx += (cx - touchState.cx) * dpr;
    view.ty += (cy - touchState.cy) * dpr;
    touchState.d = d;
    touchState.cx = cx;
    touchState.cy = cy;
    requestDraw();
  }
}, { passive: false });
canvas.addEventListener('touchend', () => { touchState = null; });
canvas.addEventListener('touchcancel', () => { touchState = null; });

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
]).then(([d, names]) => {
  layerData = d;
  for (const n of (Array.isArray(names) ? names : [])) {
    const k = normalizeName(n);
    if (k && !canonicalByKey.has(k)) canonicalByKey.set(k, n);
  }
  buildHitTest();
  buildCallouts();
  const unclosed = layerData.paths.filter(isUnclosedCampOutline).length;
  if (unclosed) console.log(`Unclosed camp outlines (drawn red): ${unclosed}`);
  precomputeNames();
  postDiagnostics();
  fitToWindow();
  requestDraw();
}).catch(err => {
  console.error('Failed to load layers:', err);
  document.body.textContent = 'Failed to load /layers.json — see console.';
});
