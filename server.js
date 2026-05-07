import http from 'node:http';
import { readFileSync } from 'node:fs';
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

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>BRC Map Tools</title>
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #fff; }
  canvas { display: block; }
</style>
</head>
<body>
  <canvas id="map"></canvas>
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
  } else if (url === '/diagnostics' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { unmatchedCanonical = [], unmatchedExtracted = [] } = JSON.parse(body);
        const outDir = path.join(__dirname, '2025');
        writeFileSync(path.join(outDir, 'unmatched-canonical.txt'),
                      unmatchedCanonical.join('\n') + '\n');
        writeFileSync(path.join(outDir, 'unmatched-extracted.txt'),
                      unmatchedExtracted.join('\n') + '\n');
        console.log(`Diagnostics: ${unmatchedCanonical.length} canonical-only, ` +
                    `${unmatchedExtracted.length} extracted-only`);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`wrote ${unmatchedCanonical.length} + ${unmatchedExtracted.length}\n`);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Bad request: ' + err.message);
      }
    });
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}`);
});
