import http from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { extractLayers } from './extract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PDF_PATH = path.join(__dirname, '2025', 'input.pdf');
const PORT = Number(process.env.PORT) || 3000;

const TARGET_LAYERS = [
  'Listed Name Callouts',
  'Camp Names',
  'Camp Outlines',
  'Base Map Things',
];

console.log(`Extracting layers from ${PDF_PATH}...`);
const t0 = Date.now();
const layerData = await extractLayers(PDF_PATH, TARGET_LAYERS);
console.log(
  `Extracted ${layerData.paths.length} subpaths from ${TARGET_LAYERS.length} layers ` +
  `(page ${layerData.width}x${layerData.height} pts) in ${Date.now() - t0} ms`
);

const layerJson = JSON.stringify(layerData);
const appJs = readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');

const CAMPS_PATH = path.join(__dirname, '2025', 'camps.json');
const GEOCODED_PATH = path.join(__dirname, '2025', 'camps-geocoded.json');
let campsJson = '[]';
try {
  const camps = JSON.parse(readFileSync(CAMPS_PATH, 'utf8'));
  const names = camps.map(c => c && c.name).filter(n => typeof n === 'string' && n.length);
  campsJson = JSON.stringify(names);
  console.log(`Loaded ${names.length} canonical camp names from camps.json`);
} catch (err) {
  console.warn(`Could not load camps.json (${err.message}); name matching disabled`);
}

// Same normalization the client uses so coord-map keys line up.
const normalizeCampName = s => String(s)
  .toLowerCase()
  .replace(/&/g, 'and')
  .replace(/[^a-z0-9]/g, '');

const CORRECTIONS_PATH = path.join(__dirname, '2025', 'corrections.json');
let correctionsData = { version: 1, corrections: [] };
try {
  const parsed = JSON.parse(readFileSync(CORRECTIONS_PATH, 'utf8'));
  if (parsed && Array.isArray(parsed.corrections)) {
    correctionsData = { version: parsed.version || 1, corrections: parsed.corrections };
    console.log(`Loaded ${correctionsData.corrections.length} corrections from corrections.json`);
  }
} catch (err) {
  if (err.code !== 'ENOENT') console.warn(`Could not load corrections.json (${err.message}); starting empty`);
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>BRC Map Tools</title>
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #fff; }
  canvas { display: block; }
  #status-bar {
    position: absolute;
    bottom: 16px;
    left: 16px;
    background: rgba(255,255,255,0.92);
    border: 1px solid rgba(0,0,0,0.2);
    border-radius: 4px;
    padding: 8px 12px;
    font: 12px sans-serif;
    display: none;
    user-select: none;
  }
  #status-bar > * { vertical-align: middle; }
  #status-bar button {
    margin-left: 6px;
    font: inherit;
    padding: 2px 8px;
    cursor: pointer;
  }
  #status-bar button:disabled { cursor: default; opacity: 0.5; }
  #status-bar input {
    margin-left: 4px;
    margin-right: 4px;
    font: inherit;
    padding: 2px 6px;
  }
  #compass {
    position: absolute;
    top: 16px;
    right: 16px;
    width: 48px;
    height: 48px;
    background: rgba(255,255,255,0.92);
    border: 1px solid rgba(0,0,0,0.2);
    border-radius: 50%;
    cursor: pointer;
    user-select: none;
    box-shadow: 0 1px 3px rgba(0,0,0,0.15);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  #compass svg {
    width: 100%;
    height: 100%;
    transition: transform 250ms ease-out;
  }
</style>
</head>
<body>
  <canvas id="map"></canvas>
  <div id="status-bar"></div>
  <div id="compass" title="Toggle map orientation (12:00 up / North up)">
    <svg viewBox="-24 -24 48 48" xmlns="http://www.w3.org/2000/svg">
      <circle cx="0" cy="0" r="20" fill="none" stroke="#999" stroke-width="1"/>
      <polygon points="0,-10 5,1 0,0 -5,1" fill="#d32f2f" stroke="#7a1a18" stroke-width="0.6" stroke-linejoin="round"/>
      <polygon points="0,10 5,-1 0,0 -5,-1" fill="#dddddd" stroke="#666" stroke-width="0.6" stroke-linejoin="round"/>
      <text x="0" y="-12" text-anchor="middle" font-family="sans-serif" font-size="10" font-weight="bold" fill="#000">N</text>
    </svg>
  </div>
  <script src="/app.js"></script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } else if (url === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(appJs);
  } else if (url === '/layers.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(layerJson);
  } else if (url === '/camps.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(campsJson);
  } else if (url === '/corrections.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(correctionsData));
  } else if (url === '/corrections' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(body); }
      catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Invalid JSON'); return;
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad correction format'); return;
      }
      correctionsData.corrections.push(parsed);
      try {
        const tmp = CORRECTIONS_PATH + '.tmp';
        writeFileSync(tmp, JSON.stringify(correctionsData, null, 2));
        renameSync(tmp, CORRECTIONS_PATH);
      } catch (err) {
        console.warn('Failed to write corrections.json:', err.message);
        res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Could not write file'); return;
      }
      console.log(`Correction added (${parsed.type}); total ${correctionsData.corrections.length}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: correctionsData.corrections.length }));
    });
  } else if (url === '/camps-geocoded' && req.method === 'POST') {
    // Client posts { coords: { normalizedName: { latitude, longitude } } } once
    // mapping is complete. We merge against the on-disk camps.json so the
    // output preserves every field — only injecting `location.centroid`.
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 5e6) req.destroy(); });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(body); }
      catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Invalid JSON'); return;
      }
      const coords = parsed && parsed.coords;
      if (!coords || typeof coords !== 'object') {
        res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Missing coords'); return;
      }
      let camps;
      try { camps = JSON.parse(readFileSync(CAMPS_PATH, 'utf8')); }
      catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Could not read camps.json: ' + err.message);
        return;
      }
      if (!Array.isArray(camps)) {
        res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('camps.json is not an array'); return;
      }
      let geocodedCount = 0;
      const out = camps.map(c => {
        if (!c || typeof c !== 'object' || typeof c.name !== 'string') return c;
        const ll = coords[normalizeCampName(c.name)];
        if (!ll || !isFinite(ll.latitude) || !isFinite(ll.longitude)) return c;
        geocodedCount++;
        const location = Object.assign({}, c.location || {}, {
          centroid: { latitude: ll.latitude, longitude: ll.longitude },
        });
        return Object.assign({}, c, { location });
      });
      try {
        const tmp = GEOCODED_PATH + '.tmp';
        writeFileSync(tmp, JSON.stringify(out, null, 2));
        renameSync(tmp, GEOCODED_PATH);
      } catch (err) {
        console.warn('Failed to write camps-geocoded.json:', err.message);
        res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Could not write file'); return;
      }
      console.log(`Wrote camps-geocoded.json: ${out.length} camps, ${geocodedCount} with centroid`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ total: out.length, geocoded: geocodedCount }));
    });
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}`);
});
