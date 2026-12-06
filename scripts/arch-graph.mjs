#!/usr/bin/env node
/**
 * Live file- and subsystem-level runtime dependency graph generator.
 *
 * Parses `.ts` / `.tsx` files under `src/` and `webview-ui/src/` (or `--dirs`)
 * with TypeScript's compiler API, collects relative static and dynamic runtime
 * imports, and writes a self-contained, offline interactive HTML viewer to
 * `.forge/tmp/arch-graph.html` (or `--out <path>`).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIRS = ['src', 'webview-ui/src'];
const DEFAULT_OUT = join(REPO_ROOT, '.forge', 'tmp', 'arch-graph.html');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.forge']);

function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

function isRelativeSpecifier(spec) {
  return spec.startsWith('./') || spec.startsWith('../');
}

function collectSourceFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

function extractRelativeImports(sourceText, fileName = 'module.ts') {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const staticSpecs = [];
  const dynamicSpecs = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!isRelativeSpecifier(spec)) continue;
      const clause = stmt.importClause;
      if (clause) {
        if (clause.isTypeOnly) continue;
        if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
      }
      staticSpecs.push(spec);
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!isRelativeSpecifier(spec)) continue;
      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      staticSpecs.push(spec);
    }
  }

  const visitDynamic = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      if (isRelativeSpecifier(node.arguments[0].text)) dynamicSpecs.push(node.arguments[0].text);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      isRelativeSpecifier(node.arguments[0].text)
    ) {
      dynamicSpecs.push(node.arguments[0].text);
      return;
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);

  return { staticSpecs, dynamicSpecs };
}

function resolveRelativeImport(fromFile, specifier, rootDir) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (specifier.endsWith('.ts') || specifier.endsWith('.tsx')) {
    candidates.push(base);
  } else if (specifier.endsWith('.js') || specifier.endsWith('.mjs')) {
    const stem = base.replace(/\.(?:m?js)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
  } else {
    candidates.push(`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'));
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    const rel = relative(rootDir, candidate);
    if (rel.startsWith('..') || rel === '') continue;
    return toPosix(rel);
  }
  return null;
}

function groupForFile(relPosix, rootPrefixes) {
  for (const prefix of rootPrefixes) {
    if (prefix === '' || prefix === '.') {
      const idx = relPosix.indexOf('/');
      return idx === -1 ? '(root)' : relPosix.slice(0, idx);
    }
    if (relPosix.startsWith(`${prefix}/`)) {
      const rest = relPosix.slice(prefix.length + 1);
      const idx = rest.indexOf('/');
      return idx === -1 ? prefix : `${prefix}/${rest.slice(0, idx)}`;
    }
  }
  const idx = relPosix.lastIndexOf('/');
  return idx === -1 ? '(root)' : relPosix.slice(0, idx);
}

/**
 * Build the file- and subsystem-level runtime import graph for `dirs` under `rootDir`.
 *
 * @param {{ rootDir?: string, dirs?: string[] }} [options]
 */
export function buildArchGraph(options = {}) {
  const rootDir = resolve(options.rootDir ?? REPO_ROOT);
  const dirs = options.dirs && options.dirs.length > 0 ? options.dirs : DEFAULT_DIRS;
  const absDirs = dirs.map((d) => resolve(rootDir, d));
  const rootPrefixes = absDirs
    .map((d) => toPosix(relative(rootDir, d)))
    .sort((a, b) => b.length - a.length);

  const fileSet = new Set();
  for (const absDir of absDirs) {
    for (const f of collectSourceFiles(absDir)) {
      fileSet.add(resolve(f));
    }
  }
  const files = [...fileSet].sort();

  const fileIds = new Set(files.map((f) => toPosix(relative(rootDir, f))));
  const nodeMap = new Map();
  const edgeMap = new Map();

  for (const file of files) {
    const id = toPosix(relative(rootDir, file));
    const sourceText = readFileSync(file, 'utf8');
    const loc = sourceText === '' ? 0 : sourceText.split(/\r?\n/).length;
    const group = groupForFile(id, rootPrefixes);
    nodeMap.set(id, { id, group, loc, inDegree: 0, outDegree: 0 });

    const { staticSpecs, dynamicSpecs } = extractRelativeImports(sourceText, file);
    for (const [kind, specs] of [
      ['static', staticSpecs],
      ['dynamic', dynamicSpecs],
    ]) {
      for (const spec of specs) {
        const target = resolveRelativeImport(file, spec, rootDir);
        if (!target || target === id || !fileIds.has(target)) continue;
        const key = `${id}\0${target}`;
        if (!edgeMap.has(key) || kind === 'static') {
          edgeMap.set(key, { from: id, to: target, kind });
        }
      }
    }
  }

  const edges = [...edgeMap.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );
  for (const e of edges) {
    const src = nodeMap.get(e.from);
    const dst = nodeMap.get(e.to);
    if (src) src.outDegree += 1;
    if (dst) dst.inDegree += 1;
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const groupMap = new Map();
  for (const n of nodes) {
    let g = groupMap.get(n.group);
    if (!g) {
      g = { id: n.group, fileCount: 0, totalLoc: 0, inDegree: 0, outDegree: 0 };
      groupMap.set(n.group, g);
    }
    g.fileCount += 1;
    g.totalLoc += n.loc;
  }

  const groupEdgeMap = new Map();
  for (const e of edges) {
    const fg = nodeMap.get(e.from)?.group;
    const tg = nodeMap.get(e.to)?.group;
    if (!fg || !tg || fg === tg) continue;
    const key = `${fg}\0${tg}`;
    const existing = groupEdgeMap.get(key);
    if (existing) existing.weight += 1;
    else groupEdgeMap.set(key, { from: fg, to: tg, weight: 1 });
  }

  const groupEdges = [...groupEdgeMap.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );
  for (const ge of groupEdges) {
    const sg = groupMap.get(ge.from);
    const dg = groupMap.get(ge.to);
    if (sg) sg.outDegree += 1;
    if (dg) dg.inDegree += 1;
  }

  const groups = [...groupMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const totalLoc = nodes.reduce((sum, n) => sum + n.loc, 0);

  return {
    nodes,
    edges,
    groups,
    groupEdges,
    stats: {
      totalFiles: nodes.length,
      totalEdges: edges.length,
      totalGroups: groups.length,
      totalGroupEdges: groupEdges.length,
      totalLoc,
      generatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Render a self-contained, offline interactive HTML graph viewer.
 *
 * @param {ReturnType<typeof buildArchGraph>} graph
 */
export function renderArchGraphHtml(graph) {
  const payload = JSON.stringify(graph).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Forge Architecture Graph</title>
<style>
  :root {
    --bg: #0d1117; --panel: #161b22; --border: #30363d; --text: #e6edf3;
    --muted: #8b949e; --accent: #58a6ff; --in: #3fb950; --out: #f0883e;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; overflow: hidden; }
  #app { display: grid; grid-template-rows: 48px 1fr; height: 100%; }
  header {
    display: flex; align-items: center; gap: 10px; padding: 0 14px;
    background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .title { font-weight: 600; font-size: 14px; white-space: nowrap; }
  .stats { color: var(--muted); font-size: 12px; white-space: nowrap; }
  .spacer { flex: 1; }
  .btn-group { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  button, select, input {
    background: #0d1117; color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 4px 10px; font: inherit; outline: none;
  }
  .btn-group button { border: 0; border-right: 1px solid var(--border); border-radius: 0; cursor: pointer; }
  .btn-group button:last-child { border-right: 0; }
  .btn-group button.active { background: #1f6feb; color: #fff; }
  button { cursor: pointer; }
  button:hover { border-color: var(--accent); }
  input[type="search"] { width: 220px; }
  main { display: grid; grid-template-columns: 1fr 330px; min-height: 0; }
  #canvas-wrap { position: relative; overflow: hidden; background: radial-gradient(circle at 50% 40%, #131923 0%, #0d1117 75%); }
  canvas { display: block; width: 100%; height: 100%; cursor: grab; }
  canvas.dragging { cursor: grabbing; }
  #legend {
    position: absolute; left: 12px; bottom: 12px; display: flex; gap: 12px; align-items: center;
    background: rgba(22, 27, 34, 0.9); border: 1px solid var(--border); border-radius: 6px;
    padding: 5px 10px; font-size: 11px; color: var(--muted); pointer-events: none;
  }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 4px; vertical-align: -1px; }
  #tooltip {
    position: absolute; pointer-events: none; display: none; z-index: 10;
    background: rgba(13, 17, 23, 0.95); border: 1px solid var(--border); border-radius: 6px;
    padding: 6px 9px; font-size: 12px; max-width: 320px; box-shadow: 0 6px 20px rgba(0,0,0,0.45);
  }
  aside {
    background: var(--panel); border-left: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  }
  .aside-head { padding: 12px 14px; border-bottom: 1px solid var(--border); }
  .aside-title { font-weight: 600; word-break: break-all; margin-bottom: 4px; }
  .aside-meta { color: var(--muted); font-size: 12px; display: flex; flex-wrap: wrap; gap: 10px; }
  .aside-actions { margin-top: 8px; display: flex; gap: 6px; }
  .aside-body { flex: 1; overflow-y: auto; padding: 10px 14px; }
  .sec-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; margin: 10px 0 6px; }
  .sec-in { color: var(--in); }
  .sec-out { color: var(--out); }
  .conn-list { list-style: none; margin: 0; padding: 0; }
  .conn-list li {
    padding: 4px 6px; border-radius: 4px; cursor: pointer; display: flex; justify-content: space-between;
    gap: 8px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px;
  }
  .conn-list li:hover { background: rgba(88, 166, 255, 0.12); }
  .conn-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conn-badge { color: var(--muted); flex-shrink: 0; }
  .empty { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<div id="app">
  <header>
    <span class="title">Forge Architecture Graph</span>
    <span class="stats" id="stats-label"></span>
    <div class="spacer"></div>
    <div class="btn-group" role="tablist">
      <button id="view-groups" class="active" type="button">Subsystems</button>
      <button id="view-files" type="button">Files</button>
    </div>
    <select id="group-filter" title="Filter by subsystem"><option value="">All subsystems</option></select>
    <input id="search-box" type="search" placeholder="Search path or subsystem..." />
    <button id="zoom-in" type="button" title="Zoom in">+</button>
    <button id="zoom-out" type="button" title="Zoom out">-</button>
    <button id="fit-btn" type="button">Fit</button>
    <button id="clear-btn" type="button">Clear</button>
  </header>
  <main>
    <div id="canvas-wrap">
      <canvas id="graph-canvas"></canvas>
      <div id="legend">
        <span><i class="dot" style="background:var(--accent)"></i>Selected</span>
        <span><i class="dot" style="background:var(--in)"></i>Imported by (in)</span>
        <span><i class="dot" style="background:var(--out)"></i>Imports (out)</span>
      </div>
      <div id="tooltip"></div>
    </div>
    <aside>
      <div class="aside-head" id="inspector-head">
        <div class="aside-title">Click a node to inspect</div>
        <div class="aside-meta">Drag to pan, scroll to zoom.</div>
      </div>
      <div class="aside-body" id="inspector-body">
        <p class="empty">Select any subsystem or file to highlight its incoming (imported by) and outgoing (imports) connections.</p>
      </div>
    </aside>
  </main>
</div>
<script>
(() => {
  const DATA = ${payload};
  const PALETTE = [
    '#58a6ff','#3fb950','#d29922','#f778ba','#a371f7','#79c0ff','#56d364','#e3b341',
    '#ff7b72','#bc8cff','#39d353','#ffa657','#a5d6ff','#7ee787','#f2cc60','#ff9bce'
  ];
  const groupColor = new Map();
  DATA.groups.forEach((g, i) => groupColor.set(g.id, PALETTE[i % PALETTE.length]));

  const canvas = document.getElementById('graph-canvas');
  const ctx = canvas.getContext('2d');
  const wrap = document.getElementById('canvas-wrap');
  const tooltip = document.getElementById('tooltip');
  const statsLabel = document.getElementById('stats-label');
  const groupFilter = document.getElementById('group-filter');
  const searchBox = document.getElementById('search-box');
  const btnGroups = document.getElementById('view-groups');
  const btnFiles = document.getElementById('view-files');
  const inspectorHead = document.getElementById('inspector-head');
  const inspectorBody = document.getElementById('inspector-body');

  statsLabel.textContent =
    DATA.stats.totalFiles + ' files · ' +
    DATA.stats.totalEdges + ' edges · ' +
    DATA.stats.totalGroups + ' subsystems · ' +
    DATA.stats.totalLoc.toLocaleString() + ' LOC';

  for (const g of DATA.groups) {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.id + ' (' + g.fileCount + ')';
    groupFilter.appendChild(opt);
  }

  let viewMode = 'groups';
  let filterGroup = '';
  let searchQuery = '';
  let selectedId = null;
  let hoveredId = null;
  let cam = { x: 0, y: 0, k: 1 };
  let scene = { nodes: [], edges: [], nodeById: new Map(), inAdj: new Map(), outAdj: new Map() };
  let dirty = true;

  function buildGroupScene() {
    const groups = DATA.groups;
    const n = groups.length || 1;
    const radius = Math.max(240, n * 18);
    const nodes = groups.map((g, i) => {
      const angle = (i / n) * Math.PI * 2 - Math.PI / 2;
      const r = Math.max(11, Math.min(30, 8 + Math.sqrt(g.fileCount) * 2.2));
      return {
        id: g.id, label: g.id, group: g.id,
        loc: g.totalLoc, fileCount: g.fileCount,
        inDegree: g.inDegree, outDegree: g.outDegree,
        x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, r
      };
    });
    const nodeById = new Map(nodes.map((nd) => [nd.id, nd]));
    // Fast bounded force refinement for subsystem layout (O(n^2) on ~30 nodes < 2ms)
    for (let iter = 0; iter < 90; iter++) {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          const dx = b.x - a.x, dy = b.y - a.y;
          const dist = Math.hypot(dx, dy) || 1;
          const minD = 125;
          if (dist < minD * 2.2) {
            const f = (minD * 2.2 - dist) * 0.04;
            const ux = dx / dist, uy = dy / dist;
            a.x -= ux * f; a.y -= uy * f;
            b.x += ux * f; b.y += uy * f;
          }
        }
      }
      for (const e of DATA.groupEdges) {
        const a = nodeById.get(e.from), b = nodeById.get(e.to);
        if (!a || !b) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const target = 210;
        const f = (dist - target) * 0.012;
        const ux = dx / dist, uy = dy / dist;
        a.x += ux * f; a.y += uy * f;
        b.x -= ux * f; b.y -= uy * f;
      }
    }
    return { nodes, edges: DATA.groupEdges };
  }

  function buildFileScene() {
    const visibleNodes = filterGroup
      ? DATA.nodes.filter((n) => n.group === filterGroup)
      : DATA.nodes;
    const byGroup = new Map();
    for (const n of visibleNodes) {
      let arr = byGroup.get(n.group);
      if (!arr) { arr = []; byGroup.set(n.group, arr); }
      arr.push(n);
    }
    const groupKeys = [...byGroup.keys()];
    const cols = Math.max(1, Math.ceil(Math.sqrt(groupKeys.length)));
    const nodes = [];
    const cellGap = 36;
    const clusterPad = 95;
    // Compute cluster box sizes first for non-overlapping grid placement
    const boxes = groupKeys.map((gk) => {
      const list = byGroup.get(gk).slice().sort((a, b) => b.inDegree + b.outDegree - (a.inDegree + a.outDegree));
      const c = Math.max(1, Math.ceil(Math.sqrt(list.length)));
      const rows = Math.ceil(list.length / c);
      return { gk, list, c, w: c * cellGap + clusterPad, h: rows * cellGap + clusterPad };
    });
    const colW = new Array(cols).fill(0);
    const rowH = new Array(Math.ceil(boxes.length / cols)).fill(0);
    boxes.forEach((b, idx) => {
      const c = idx % cols, r = Math.floor(idx / cols);
      if (b.w > colW[c]) colW[c] = b.w;
      if (b.h > rowH[r]) rowH[r] = b.h;
    });
    const colX = [0], rowY = [0];
    for (let c = 1; c < cols; c++) colX[c] = colX[c - 1] + colW[c - 1];
    for (let r = 1; r < rowH.length; r++) rowY[r] = rowY[r - 1] + rowH[r - 1];

    boxes.forEach((b, idx) => {
      const c = idx % cols, r = Math.floor(idx / cols);
      const ox = colX[c], oy = rowY[r];
      b.list.forEach((f, fi) => {
        const fc = fi % b.c, fr = Math.floor(fi / b.c);
        const shortName = f.id.slice(f.id.lastIndexOf('/') + 1);
        nodes.push({
          id: f.id, label: shortName, group: f.group,
          loc: f.loc, inDegree: f.inDegree, outDegree: f.outDegree,
          x: ox + fc * cellGap, y: oy + fr * cellGap,
          r: Math.max(4.5, Math.min(13, 4 + Math.sqrt(f.loc) * 0.28))
        });
      });
    });

    const visibleSet = new Set(nodes.map((n) => n.id));
    const edges = DATA.edges.filter((e) => visibleSet.has(e.from) && visibleSet.has(e.to));
    return { nodes, edges };
  }

  function rebuildScene(shouldFit = true) {
    const raw = viewMode === 'groups' ? buildGroupScene() : buildFileScene();
    const nodeById = new Map(raw.nodes.map((n) => [n.id, n]));
    const inAdj = new Map();
    const outAdj = new Map();
    for (const n of raw.nodes) {
      inAdj.set(n.id, []);
      outAdj.set(n.id, []);
    }
    for (const e of raw.edges) {
      if (outAdj.has(e.from)) outAdj.get(e.from).push({ id: e.to, weight: e.weight || 1, kind: e.kind });
      if (inAdj.has(e.to)) inAdj.get(e.to).push({ id: e.from, weight: e.weight || 1, kind: e.kind });
    }
    scene = { nodes: raw.nodes, edges: raw.edges, nodeById, inAdj, outAdj };
    if (selectedId && !nodeById.has(selectedId)) selectedId = null;
    if (shouldFit) fitView();
    renderInspector();
    dirty = true;
  }

  function fitView() {
    if (scene.nodes.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of scene.nodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const w = wrap.clientWidth || 800, h = wrap.clientHeight || 600;
    const spanX = Math.max(120, maxX - minX + 120);
    const spanY = Math.max(120, maxY - minY + 120);
    cam.k = Math.max(0.06, Math.min(2.5, Math.min(w / spanX, h / spanY) * 0.88));
    cam.x = w / 2 - ((minX + maxX) / 2) * cam.k;
    cam.y = h / 2 - ((minY + maxY) / 2) * cam.k;
    dirty = true;
  }

  function worldToScreen(wx, wy) {
    return { x: wx * cam.k + cam.x, y: wy * cam.k + cam.y };
  }
  function screenToWorld(sx, sy) {
    return { x: (sx - cam.x) / cam.k, y: (sy - cam.y) / cam.k };
  }

  function draw() {
    if (dirty) {
      dirty = false;
      const dpr = window.devicePixelRatio || 1;
      const w = wrap.clientWidth, h = wrap.clientHeight;
      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const q = searchQuery.trim().toLowerCase();
      const inSet = new Set((scene.inAdj.get(selectedId) || []).map((x) => x.id));
      const outSet = new Set((scene.outAdj.get(selectedId) || []).map((x) => x.id));
      const hasSel = Boolean(selectedId);

      // Draw edges
      for (const e of scene.edges) {
        const a = scene.nodeById.get(e.from), b = scene.nodeById.get(e.to);
        if (!a || !b) continue;
        const isOut = hasSel && e.from === selectedId;
        const isIn = hasSel && e.to === selectedId;
        if (hasSel && !isOut && !isIn && viewMode === 'files' && scene.edges.length > 500) continue;
        const p1 = worldToScreen(a.x, a.y), p2 = worldToScreen(b.x, b.y);
        if (Math.max(p1.x, p2.x) < -40 || Math.min(p1.x, p2.x) > w + 40 || Math.max(p1.y, p2.y) < -40 || Math.min(p1.y, p2.y) > h + 40) continue;

        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        if (isOut) {
          ctx.strokeStyle = 'rgba(240, 136, 62, 0.85)';
          ctx.lineWidth = Math.min(4, 1.2 + Math.sqrt(e.weight || 1) * 0.4);
        } else if (isIn) {
          ctx.strokeStyle = 'rgba(63, 185, 80, 0.85)';
          ctx.lineWidth = Math.min(4, 1.2 + Math.sqrt(e.weight || 1) * 0.4);
        } else {
          ctx.strokeStyle = hasSel ? 'rgba(139, 148, 158, 0.08)' : (viewMode === 'groups' ? 'rgba(139, 148, 158, 0.28)' : 'rgba(139, 148, 158, 0.14)');
          ctx.lineWidth = viewMode === 'groups' ? Math.min(3.5, 0.7 + Math.sqrt(e.weight || 1) * 0.35) : 0.7;
        }
        ctx.stroke();
      }

      // Draw nodes
      ctx.font = '11px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'middle';
      for (const n of scene.nodes) {
        const p = worldToScreen(n.x, n.y);
        const sr = Math.max(2.5, n.r * cam.k);
        if (p.x + sr < -60 || p.x - sr > w + 60 || p.y + sr < -30 || p.y - sr > h + 30) continue;
        const isSel = n.id === selectedId;
        const isIn = inSet.has(n.id);
        const isOut = outSet.has(n.id);
        const isMatch = q && n.id.toLowerCase().includes(q);
        let alpha = 1;
        if (hasSel && !isSel && !isIn && !isOut) alpha = 0.2;
        if (q && !isMatch && !isSel) alpha = Math.min(alpha, 0.18);

        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.arc(p.x, p.y, sr, 0, Math.PI * 2);
        ctx.fillStyle = isSel ? '#58a6ff' : isIn ? '#3fb950' : isOut ? '#f0883e' : (groupColor.get(n.group) || '#8b949e');
        ctx.fill();
        if (isSel || isMatch || n.id === hoveredId) {
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#ffffff';
          ctx.stroke();
        }
        if (viewMode === 'groups' || isSel || isIn || isOut || isMatch || cam.k > 0.95) {
          ctx.fillStyle = '#e6edf3';
          ctx.fillText(n.label, p.x + sr + 4, p.y);
        }
        ctx.globalAlpha = 1;
      }
    }
    requestAnimationFrame(draw);
  }

  function pickNode(sx, sy) {
    const w = screenToWorld(sx, sy);
    let best = null, bestD = Infinity;
    for (const n of scene.nodes) {
      const d = Math.hypot(n.x - w.x, n.y - w.y);
      const hitR = Math.max(n.r + 4, 8 / cam.k);
      if (d <= hitR && d < bestD) { best = n; bestD = d; }
    }
    return best;
  }

  function renderInspector() {
    const n = selectedId ? scene.nodeById.get(selectedId) : null;
    if (!n) {
      inspectorHead.innerHTML = '<div class="aside-title">Click a node to inspect</div><div class="aside-meta">Drag to pan, scroll to zoom.</div>';
      inspectorBody.innerHTML = '<p class="empty">Select any subsystem or file to highlight its incoming (imported by) and outgoing (imports) connections.</p>';
      return;
    }
    const ins = (scene.inAdj.get(n.id) || []).slice().sort((a, b) => (b.weight - a.weight) || a.id.localeCompare(b.id));
    const outs = (scene.outAdj.get(n.id) || []).slice().sort((a, b) => (b.weight - a.weight) || a.id.localeCompare(b.id));

    inspectorHead.innerHTML = '';
    const titleEl = document.createElement('div');
    titleEl.className = 'aside-title';
    titleEl.textContent = n.id;
    const metaEl = document.createElement('div');
    metaEl.className = 'aside-meta';
    metaEl.textContent = (n.fileCount ? n.fileCount + ' files · ' : n.group + ' · ') + n.loc.toLocaleString() + ' LOC · In: ' + ins.length + ' · Out: ' + outs.length;
    inspectorHead.append(titleEl, metaEl);

    if (viewMode === 'groups') {
      const act = document.createElement('div');
      act.className = 'aside-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = 'Open files in ' + n.id;
      openBtn.onclick = () => {
        filterGroup = n.id;
        groupFilter.value = n.id;
        setViewMode('files');
      };
      act.appendChild(openBtn);
      inspectorHead.appendChild(act);
    }

    inspectorBody.innerHTML = '';
    const addSection = (label, cls, items) => {
      const h = document.createElement('div');
      h.className = 'sec-label ' + cls;
      h.textContent = label + ' (' + items.length + ')';
      inspectorBody.appendChild(h);
      if (items.length === 0) {
        const p = document.createElement('div');
        p.className = 'empty';
        p.textContent = 'None';
        inspectorBody.appendChild(p);
        return;
      }
      const ul = document.createElement('ul');
      ul.className = 'conn-list';
      for (const item of items) {
        const li = document.createElement('li');
        const sp = document.createElement('span');
        sp.className = 'conn-path';
        sp.textContent = item.id;
        sp.title = item.id;
        const badge = document.createElement('span');
        badge.className = 'conn-badge';
        badge.textContent = item.weight > 1 ? '×' + item.weight : (item.kind === 'dynamic' ? 'dyn' : '');
        li.append(sp, badge);
        li.onclick = () => { selectedId = item.id; renderInspector(); dirty = true; };
        ul.appendChild(li);
      }
      inspectorBody.appendChild(ul);
    };
    addSection('Imported by', 'sec-in', ins);
    addSection('Imports', 'sec-out', outs);
  }

  function setViewMode(mode) {
    viewMode = mode;
    btnGroups.classList.toggle('active', mode === 'groups');
    btnFiles.classList.toggle('active', mode === 'files');
    groupFilter.style.display = mode === 'files' ? '' : 'none';
    selectedId = null;
    rebuildScene(true);
  }

  btnGroups.onclick = () => setViewMode('groups');
  btnFiles.onclick = () => setViewMode('files');
  groupFilter.onchange = () => { filterGroup = groupFilter.value; rebuildScene(true); };
  searchBox.oninput = () => { searchQuery = searchBox.value; dirty = true; };
  document.getElementById('zoom-in').onclick = () => { cam.k *= 1.25; dirty = true; };
  document.getElementById('zoom-out').onclick = () => { cam.k /= 1.25; dirty = true; };
  document.getElementById('fit-btn').onclick = () => fitView();
  document.getElementById('clear-btn').onclick = () => { selectedId = null; searchBox.value = ''; searchQuery = ''; renderInspector(); dirty = true; };

  let drag = null;
  canvas.addEventListener('mousedown', (e) => {
    const r = canvas.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, sx: e.clientX - r.left, sy: e.clientY - r.top, moved: false };
    canvas.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
      cam.x += dx; cam.y += dy;
      drag.x = e.clientX; drag.y = e.clientY;
      dirty = true;
      return;
    }
    const hit = pickNode(sx, sy);
    const nextHover = hit ? hit.id : null;
    if (nextHover !== hoveredId) { hoveredId = nextHover; dirty = true; }
    if (hit) {
      tooltip.style.display = 'block';
      tooltip.style.left = Math.min(wrap.clientWidth - 220, sx + 12) + 'px';
      tooltip.style.top = Math.min(wrap.clientHeight - 60, sy + 12) + 'px';
      tooltip.textContent = hit.id + ' (' + hit.loc + ' LOC, in:' + hit.inDegree + ', out:' + hit.outDegree + ')';
    } else {
      tooltip.style.display = 'none';
    }
  });
  window.addEventListener('mouseup', () => {
    if (drag && !drag.moved) {
      const hit = pickNode(drag.sx, drag.sy);
      selectedId = hit ? hit.id : null;
      renderInspector();
      dirty = true;
    }
    drag = null;
    canvas.classList.remove('dragging');
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextK = Math.max(0.04, Math.min(5, cam.k * factor));
    cam.x = sx - ((sx - cam.x) / cam.k) * nextK;
    cam.y = sy - ((sy - cam.y) / cam.k) * nextK;
    cam.k = nextK;
    dirty = true;
  }, { passive: false });
  window.addEventListener('resize', () => { dirty = true; });

  groupFilter.style.display = 'none';
  rebuildScene(true);
  requestAnimationFrame(draw);
})();
</script>
</body>
</html>
`;
}

function parseArgs(argv) {
  const opts = { dirs: [], out: DEFAULT_OUT, open: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      opts.out = resolve(argv[++i]);
    } else if (arg === '--dirs' && argv[i + 1]) {
      opts.dirs.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--open') {
      opts.open = true;
    }
  }
  return opts;
}

function openInBrowser(filePath) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', filePath] : [filePath];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.unref();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const graph = buildArchGraph({
    rootDir: REPO_ROOT,
    dirs: opts.dirs.length > 0 ? opts.dirs : DEFAULT_DIRS,
  });
  const html = renderArchGraphHtml(graph);
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, html, 'utf8');
  const shownOut = toPosix(relative(REPO_ROOT, opts.out) || opts.out);
  process.stdout.write(
    `arch-graph: wrote ${shownOut} (${graph.stats.totalFiles} files, ${graph.stats.totalEdges} edges, ${graph.stats.totalGroups} subsystems, ${graph.stats.totalLoc} LOC)\n`,
  );
  if (opts.open) openInBrowser(opts.out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
