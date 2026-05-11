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

let campsJson = '[]';
try {
  const camps = JSON.parse(readFileSync(path.join(__dirname, '2025', 'camps.json'), 'utf8'));
  const names = camps.map(c => c && c.name).filter(n => typeof n === 'string' && n.length);
  campsJson = JSON.stringify(names);
  console.log(`Loaded ${names.length} canonical camp names from camps.json`);
} catch (err) {
  console.warn(`Could not load camps.json (${err.message}); name matching disabled`);
}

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
</style>
</head>
<body>
  <canvas id="map"></canvas>
  <div id="status-bar"></div>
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
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}`);
});
