
// Copyright 2026 Jiri Kaan and Wageningen University
// SPDX-License-Identifier: Apache-2.0

// the page exactly as it loaded, before this script touches the DOM - the
// "Save as web page" option copies it with the DATA line swapped for the
// current diagram (this script is the last thing in <body>, so nothing after
// it is missing). No fetch(location.href): that fails on a local file.
const PAGE_SOURCE_AT_LOAD = document.documentElement.outerHTML;

const svgNS = "http://www.w3.org/2000/svg";
const svg = document.getElementById('svg');
const viewport = document.getElementById('viewport');
const stage = document.getElementById('stage');

// levels are a free-form, fully user-editable grouping/color axis (add,
// rename, recolor, delete - all from the sidebar legend). `levels` is the
// live mutable array; `levelByNum` is rebuilt from it after every change so
// lookups elsewhere stay O(1). Declared this early (rather than next to the
// legend code that edits them) for the same TDZ reason as addNodeMode
// below: buildGraph() resets both from sourceData.levels and runs for the
// first time before this file's execution reaches the legend section.
let levels = DATA.levels.map(l => ({ ...l }));
let levelByNum = new Map();
function rebuildLevelByNum() { levelByNum = new Map(levels.map(l => [l.level, l])); }
rebuildLevelByNum();
let levelIdSeq = levels.reduce((m, l) => Math.max(m, l.level), 0);

// grid containers the level-editing functions below populate - looked up
// this early for the same reason: buildGraph(DATA) (below) ends by calling
// renderAllLevelGrids(), before execution would otherwise reach these.
const levelGrid = document.getElementById('level-grid');
const addNodeLevelGrid = document.getElementById('add-node-level-grid');
const mergeLevelGrid = document.getElementById('merge-level-grid');
const detailLevelGrid = document.getElementById('detail-level-grid');

const edgeLayer = document.createElementNS(svgNS, 'g');
const nodeLayer = document.createElementNS(svgNS, 'g');
const labelLayer = document.createElementNS(svgNS, 'g');
const polarityLayer = document.createElementNS(svgNS, 'g'); // "+"/"-" badges, always on top so they stay legible over crossing edges
viewport.appendChild(edgeLayer);
viewport.appendChild(nodeLayer);
viewport.appendChild(labelLayer);
viewport.appendChild(polarityLayer);
// the dashed arrow that follows the pointer while a link is being drawn
// (see startLinkDraw()) - on top of everything, never hit-testable
const linkDraftEl = document.createElementNS(svgNS, 'line');
linkDraftEl.setAttribute('class', 'link-draft');
linkDraftEl.setAttribute('marker-end', 'url(#arrow-draft)');
linkDraftEl.style.display = 'none';
viewport.appendChild(linkDraftEl);

// live graph state - reassigned wholesale by buildGraph(), mutated in place
// by addEdge()/removeEdge()/removeNode()/mergeNodes() as the user edits the diagram
let byId, nodeEls, labelEls, edgeEls, edgeVisuals, neighborIds, liveNodes, activeLevel;
let selected = null;
let selectedLink = null; // { s, t } of the link clicked on the canvas - never set together with `selected`
let suppressClick = false;
let mergeMode = false, mergePicked = [], mergeLevel = 1;

// add-a-new-variable mode - see addNode()/setAddNodeMode() further down.
// Declared this early (rather than next to that code) because buildGraph()
// references it below and runs for the first time before this file's
// execution reaches that later block - a `let` referenced before its own
// declaration line executes throws, even though the reference is inside a
// function body, so the declaration has to sit ahead of buildGraph(DATA).
let addNodeMode = false, addNodeLevel = 1;
let linkMode = false, drawLink = null; // "Draw links" mode, and the link-drag in progress

// free-arrange mode - see setFreeMode()/togglePin() near the drag-physics
// code below for what "pinned" actually does to a node
let freeMode = false;
// node ids pinned automatically by the *current* free-arrange session (not
// pinned some other way, e.g. a single node pinned by hand) - tracked so
// turning the mode back off can release exactly those, and only those
let freeModeAutoPinned = new Set();

// "show all loops" mode - see setShowAllLoops() further down. Declared this
// early for the same reason addNodeMode is (see the comment above it):
// resetSpotlightVisuals(), which this reads, runs for the first time via
// buildGraph(DATA) below, before this file's execution reaches the later
// block that would otherwise declare it.
let showAllLoops = false;

// feedback-loop annotation state - loops: [{id, name, type: 'R'|'B', nodes, color}]
let loops = [];
let loopMode = false, loopPicked = [], loopType = 'R';
let editingLoopId = null; // set while the loop panel is editing a saved loop rather than creating one
let loopColorSeq = 0, loopIdSeq = 0;
let highlightedLoopIds = new Set(); // multiple loops can be highlighted at once - see toggleLoopHighlight()

// undo stack - see pushUndoCheckpoint()/undo() further down for what
// actually gets tracked. Declared this early for the same TDZ reason
// addNodeMode/showAllLoops are: the initial-load block below seeds it
// before this file's execution would otherwise reach its later definition.
let undoStack = [];
let redoStack = []; // edits taken back by undo, newest last - emptied by any new edit
// the full 8-hue standard categorical palette - see the --loop-N comment
// near :root for how 6/7/8 (blue/orange/green) avoid colliding with those
// hues' other meanings elsewhere on this canvas
// a loop's color is either one of these theme-aware palette entries (the
// automatic choice) or a custom '#rrggbb' the user picked from its row. Both
// kinds are saved with the loop, so reordering loops never reshuffles colors.
const isCustomLoopColor = (c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
const isLoopColor = (c) => isCustomLoopColor(c) || (typeof c === 'string' && /^var\(--loop-[1-8]\)$/.test(c));
const LOOP_COLORS = ['var(--loop-1)', 'var(--loop-2)', 'var(--loop-3)', 'var(--loop-4)', 'var(--loop-5)', 'var(--loop-6)', 'var(--loop-7)', 'var(--loop-8)'];

// one entry per *user-intent* edit (delete/merge/rename/manual link add or
// remove/restore) - not per low-level addEdge()/removeEdge() call, so a
// single delete that bridges five ties logs once, not five times
let changeLog = [];

// "comment on edits" mode - when on, every user edit opens a small dialog
// asking for an optional comment (why it was made), stored on that edit's
// change-log entry. Off by default; any entry can also be commented later
// from the change log itself.
let commentMode = true;
// entries that are bookkeeping, not an edit the user made - never prompted for
const UNPROMPTED_LOG_TYPES = new Set(['history', 'import', 'undo', 'redo']);
let pendingCommentEntry = null;

function logChange(type, text, comment) {
  const entry = { type, text, comment: comment || '' };
  changeLog.unshift(entry);
  renderChangeLog();
  // one user action can log several entries (a delete that breaks loops
  // also logs each loop removal) - only the first one, the action itself,
  // is prompted for, once the action has finished
  if (commentMode && !UNPROMPTED_LOG_TYPES.has(type) && !pendingCommentEntry) {
    pendingCommentEntry = entry;
    queueMicrotask(() => {
      const e = pendingCommentEntry;
      pendingCommentEntry = null;
      if (e) openCommentModal(e, false);
    });
  }
  return entry;
}

// a log line from a JSON file: a plain string, or {text, comment} once it
// has a comment. Returns {text, comment}, or null if it isn't usable.
function normalizeLogLine(raw) {
  if (typeof raw === 'string') return { text: raw, comment: '' };
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
    return { text: raw.text, comment: typeof raw.comment === 'string' ? raw.comment : '' };
  }
  return null;
}

function renderChangeLog() {
  document.getElementById('changelog-count').textContent = changeLog.length;
  const list = document.getElementById('changelog-list');
  list.innerHTML = '';
  if (changeLog.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No edits yet.';
    list.appendChild(li);
    return;
  }
  changeLog.forEach(entry => {
    const li = document.createElement('li');
    li.className = 'type-' + entry.type;
    const row = document.createElement('div');
    row.className = 'changelog-row';
    const text = document.createElement('span');
    text.textContent = entry.text;
    const btn = document.createElement('button');
    btn.className = 'changelog-comment-btn';
    btn.innerHTML = COMMENT_ICON_SVG;
    btn.title = entry.comment ? 'Edit comment' : 'Add a comment';
    btn.setAttribute('aria-label', btn.title);
    btn.addEventListener('click', () => openCommentModal(entry, true));
    row.appendChild(text);
    row.appendChild(btn);
    li.appendChild(row);
    if (entry.comment) {
      const c = document.createElement('p');
      c.className = 'changelog-comment';
      c.textContent = entry.comment;
      li.appendChild(c);
    }
    list.appendChild(li);
  });
}

const COMMENT_ICON_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><path d="M1 1.5 H9 V7 H4.5 L2.5 9 V7 H1 Z"/></svg>';
renderChangeLog();

// ---- comment dialog: one edit's change-log entry at a time ----
const commentModal = document.getElementById('comment-modal');
const commentInput = document.getElementById('comment-input');
let commentModalEntry = null;

// fromLog: opened from the change log's own button (editing an existing
// entry) rather than right after an edit in comment mode
function openCommentModal(entry, fromLog) {
  commentModalEntry = entry;
  document.getElementById('comment-action').textContent = entry.text;
  document.getElementById('comment-skip').textContent = fromLog ? 'Cancel' : 'Skip';
  // turning comment mode off only makes sense for the automatic prompt
  document.getElementById('comment-off').style.display = fromLog ? 'none' : '';
  commentInput.value = entry.comment || '';
  commentModal.style.display = 'flex';
  commentInput.focus();
}

function closeCommentModal(save) {
  if (commentModal.style.display === 'none') return;
  if (save && commentModalEntry) {
    commentModalEntry.comment = commentInput.value.trim();
    renderChangeLog();
  }
  commentModal.style.display = 'none';
  commentModalEntry = null;
}

document.getElementById('comment-save').addEventListener('click', () => closeCommentModal(true));
document.getElementById('comment-skip').addEventListener('click', () => closeCommentModal(false));
document.getElementById('comment-off').addEventListener('click', () => {
  closeCommentModal(true);
  setCommentMode(false);
});
commentModal.addEventListener('click', (e) => { if (e.target === commentModal) closeCommentModal(false); });
commentInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); closeCommentModal(true); }
});
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCommentModal(false); });

function setCommentMode(on) {
  commentMode = on;
  document.getElementById('comment-toggle').dataset.active = on ? '1' : '0';
}
document.getElementById('comment-toggle').addEventListener('click', () => setCommentMode(!commentMode));

// a small "remove" icon reused by every per-row remove button - inline SVG,
// not a text glyph, so it doesn't depend on the embedded fonts (or the
// viewer's system fonts) having an X/multiplication-sign character at all
const X_ICON_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M1.5 1.5 L8.5 8.5 M8.5 1.5 L1.5 8.5"/></svg>';
// same pin glyph as the free-arrange toggle above the canvas, reused at
// per-loop-row scale
// a small "picture" glyph for "export this loop as a PNG" - same inline-SVG
// reasoning as the two icons above
// a small pencil for "edit this loop"
const EDIT_ICON_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.6 1.4 L8.6 3.4 L3.4 8.6 L1 9 L1.4 6.6 Z"/></svg>';
// six dots, the usual "drag to reorder" grip
const GRIP_ICON_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="2" r="0.9"/><circle cx="6.5" cy="2" r="0.9"/><circle cx="3.5" cy="5" r="0.9"/><circle cx="6.5" cy="5" r="0.9"/><circle cx="3.5" cy="8" r="0.9"/><circle cx="6.5" cy="8" r="0.9"/></svg>';
const PNG_ICON_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="0.8" y="0.8" width="8.4" height="8.4" rx="1.1"/><circle cx="3.4" cy="3.6" r="0.9"/><path d="M9 6.6 L6.4 4.2 L1.8 8.4"/></svg>';
// polarity glyphs - drawn as SVG paths, not text, same reasoning as the
// canvas polarity badge (createPolarityLabel): a "+"/"-"/"+/-" character
// isn't guaranteed to be in every font's fallback chain in every renderer
const POLARITY_PLUS_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M5 2 L5 8 M2 5 L8 5"/></svg>';
const POLARITY_MINUS_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2 5 L8 5"/></svg>';
const POLARITY_UNSET_SVG = '<svg class="icon-sm" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><path d="M5 1.6 L5 4.4 M3.2 3 L6.8 3"/><path d="M3.2 7 L6.8 7"/></svg>';

// degree-based dot size, same formula the server-side layout uses - kept
// here so a brand-new merged node gets a correctly-sized dot at creation
function computeRadius(n) {
  return Math.min(9 + 2.8 * Math.sqrt(n.in.length + n.out.length), 24);
}

// ---- node boxes: each variable is a rounded rectangle with its name
// word-wrapped inside. The box is sized for the *bold* label width, since
// a spotlit node's label turns bold and must still fit. n.hw/n.hh are the
// box's half-width/half-height around the node's center (n.x, n.y). ----
const NODE_FONT_PX = 10.5;
const NODE_LINE_H = 13;
const NODE_PAD_X = 7, NODE_PAD_Y = 5;
const NODE_MAX_TEXT_W = 112; // wrap names onto more lines past this width
const NODE_CORNER = 6;
const labelMeasureCtx = document.createElement('canvas').getContext('2d');

function labelTextWidth(s) {
  labelMeasureCtx.font = `700 ${NODE_FONT_PX}px 'Public Sans', sans-serif`;
  return labelMeasureCtx.measureText(s).width;
}

// greedy word wrap - a single word longer than the max width gets a line
// to itself and simply widens the box
function wrapLabel(text) {
  const lines = [];
  let cur = '';
  text.split(/\s+/).filter(Boolean).forEach(w => {
    const candidate = cur ? cur + ' ' + w : w;
    if (!cur || labelTextWidth(candidate) <= NODE_MAX_TEXT_W) cur = candidate;
    else { lines.push(cur); cur = w; }
  });
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

// (re)wraps the label's lines into tspans and resizes the box to fit them
function layoutNodeBox(n) {
  const lines = wrapLabel(n.id);
  n.hw = Math.max(...lines.map(labelTextWidth)) / 2 + NODE_PAD_X;
  n.hh = (lines.length * NODE_LINE_H) / 2 + NODE_PAD_Y;
  const t = labelEls.get(n.id);
  if (t) {
    t.replaceChildren();
    const firstY = -((lines.length - 1) * NODE_LINE_H) / 2 + NODE_FONT_PX * 0.35; // 0.35em ~ half the x-height, so the block centers vertically
    lines.forEach((line, i) => {
      const span = document.createElementNS(svgNS, 'tspan');
      span.setAttribute('x', 0);
      span.setAttribute('y', firstY + i * NODE_LINE_H);
      span.textContent = line;
      t.appendChild(span);
    });
  }
  const el = nodeEls.get(n.id);
  if (el) {
    el.setAttribute('width', 2 * n.hw);
    el.setAttribute('height', 2 * n.hh);
  }
  positionNodeEls(n);
}

// moves one node's box + label to its current (n.x, n.y) - the label is
// positioned by transform so its tspans can stay relative to the center
function positionNodeEls(n) {
  const el = nodeEls.get(n.id);
  if (el) {
    el.setAttribute('x', n.x - n.hw);
    el.setAttribute('y', n.y - n.hh);
  }
  const t = labelEls.get(n.id);
  if (t) t.setAttribute('transform', `translate(${n.x},${n.y})`);
}

// dark ink on light fills, white on dark ones (WCAG relative luminance)
function labelColorFor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#ffffff';
  const v = parseInt(m[1], 16);
  const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const L = 0.2126 * lin(v >> 16 & 255) + 0.7152 * lin(v >> 8 & 255) + 0.0722 * lin(v & 255);
  return L > 0.32 ? '#1d232b' : '#ffffff';
}

function paintNode(id, color) {
  const el = nodeEls.get(id);
  if (el) el.setAttribute('fill', color);
  const t = labelEls.get(id);
  if (t) t.style.fill = labelColorFor(color);
}

// the embedded font may not be decoded yet on first build, so the initial
// measurements could be against a fallback face - re-wrap once it is
document.fonts.load(`700 ${NODE_FONT_PX}px 'Public Sans'`).then(() => {
  if (!liveNodes) return;
  liveNodes.forEach(layoutNodeBox);
  redrawEdgeGeometry();
}).catch(() => {});

// distance from a box's center to its border along unit direction (ux, uy)
function boxPad(n, ux, uy) {
  const hw = n.hw || 0, hh = n.hh || 0;
  const tx = Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : Infinity;
  return Math.min(tx, ty);
}

// dispatches a node click to whichever mode is active: picking nodes for a
// merge, picking nodes for a feedback loop, or the normal single-select
// spotlight - free-arrange mode doesn't hijack this: every node is already
// pinned in bulk the moment that mode turns on (see setFreeMode()), so a
// click there just selects/inspects the node like normal; dragging (a
// separate pointerdown listener, unaffected by this dispatch) still moves it
function onNodeClick(id) {
  if (mergeMode) {
    toggleMergePick(id);
  } else if (loopMode) {
    toggleLoopPick(id);
  } else {
    selectNode(id);
  }
}

// how far a link bows sideways when the user hasn't bent it themselves
function autoBow(dist, bidir) {
  return bidir ? 0 : Math.min(dist * 0.08, 26);
}

// the same for one arrow of a split pair: enough to keep the two lines, and
// their +/- badges, clear of each other (they bow to opposite sides)
function splitBow(dist) {
  return Math.min(Math.max(dist * 0.12, 30), 44);
}

// how far an arrow on screen bows right now, and the curve that makes
function bowOf(entry) {
  if (entry.bend != null) return entry.bend;
  const dist = Math.hypot(entry.b.x - entry.a.x, entry.b.y - entry.a.y) || 1;
  return entry.split ? splitBow(dist) : autoBow(dist, entry.bidir);
}
function geometryOf(entry) {
  return edgeGeometry(entry.a, entry.b, entry.bidir, bowOf(entry));
}

// trims each end back by that node's own radius (plus a small gap) so the
// line - and its arrowhead - clears the node's fill instead of disappearing
// under it, and returns the trimmed endpoints + control point rather than a
// path string directly - edgeCurve() turns that into "d", pointAtT() turns
// it into a point along the curve for positioning a polarity badge.
// bendOverride, when not null/undefined, replaces the auto-computed bow -
// this is how a manually-dragged edge (see startEdgeDrag()) stays bent
// where the user left it instead of snapping back to the default curve.
// Without an override, a bidirectional pair gets bow=0 (an exact straight
// line, control point on the midpoint) since a curve with arrowheads on
// both ends reads worse than a plain double-headed line - but the user can
// still drag one into a curve deliberately, same as any other edge.
function edgeGeometry(a, b, bidir, bendOverride) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const dist = Math.hypot(dx, dy) || 1;
  const gap = 3;
  const maxPad = Math.max(dist / 2 - 1, 0); // keeps the two trims from crossing on very short edges
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const nx = -dy, ny = dx;
  const bow = bendOverride != null ? bendOverride : autoBow(dist, bidir);
  const cx = mx + (nx / dist) * bow, cy = my + (ny / dist) * bow;
  // a quadratic curve leaves each end heading straight at the control
  // point, so trimming along that direction lands the end exactly on the
  // node box's border, however wide the box or bent the curve
  const trim = (n) => {
    const tx = cx - n.x, ty = cy - n.y;
    const td = Math.hypot(tx, ty) || 1;
    const ux = tx / td, uy = ty / td;
    const pad = Math.min(boxPad(n, ux, uy) + gap, maxPad);
    return [n.x + ux * pad, n.y + uy * pad];
  };
  const [sx, sy] = trim(a);
  const [ex, ey] = trim(b);
  return { sx, sy, ex, ey, cx, cy };
}

function edgeCurve(geo) {
  return `M${geo.sx},${geo.sy} Q${geo.cx},${geo.cy} ${geo.ex},${geo.ey}`;
}

// point at parameter t (0 = source end, 1 = target end) along that same
// quadratic curve - used to plant a polarity badge near the arrowhead it
// belongs to, without duplicating edgeGeometry's endpoint-trimming math
function pointAtT(geo, t) {
  const omt = 1 - t;
  return {
    x: omt * omt * geo.sx + 2 * omt * t * geo.cx + t * t * geo.ex,
    y: omt * omt * geo.sy + 2 * omt * t * geo.cy + t * t * geo.ey,
  };
}

// polarity badges sit a set distance back from the arrow tip rather than at
// a fixed fraction of the curve, so a short (or highlighted, thicker) link
// doesn't put its badge on top of the arrowhead: at least the longest
// arrowhead (7.5 x a 2.2px highlighted stroke, ~16px) + the badge's 7px
// radius + a small gap, and otherwise ~a quarter of the curve back, as before
const BADGE_CLEARANCE = 28;
const CURVE_SAMPLES = 16;

// t at which the arc length measured from one end (fromEnd: the target end,
// t = 1; otherwise the source end, t = 0) reaches dist - by walking a few
// straight chords along the curve, plenty accurate at this scale
function tAtDistance(geo, dist, fromEnd) {
  let prev = pointAtT(geo, fromEnd ? 1 : 0), acc = 0;
  for (let i = 1; i <= CURVE_SAMPLES; i++) {
    const p = pointAtT(geo, fromEnd ? 1 - i / CURVE_SAMPLES : i / CURVE_SAMPLES);
    const seg = Math.hypot(p.x - prev.x, p.y - prev.y);
    if (acc + seg >= dist) {
      const f = (i - 1 + (dist - acc) / (seg || 1)) / CURVE_SAMPLES;
      return fromEnd ? 1 - f : f;
    }
    acc += seg; prev = p;
  }
  return 0.5;
}

function curveLength(geo) {
  let prev = pointAtT(geo, 0), len = 0;
  for (let i = 1; i <= CURVE_SAMPLES; i++) {
    const p = pointAtT(geo, i / CURVE_SAMPLES);
    len += Math.hypot(p.x - prev.x, p.y - prev.y); prev = p;
  }
  return len;
}

// where along the curve a badge for the arrowhead at that end goes; never
// past the middle (a very short link has no room to clear the arrowhead),
// and a two-way link keeps its two badges apart
function badgeT(geo, atTarget, bidir) {
  const len = curveLength(geo);
  const dist = Math.min(Math.max(0.26 * len, BADGE_CLEARANCE), len / 2 - (bidir ? 9 : 0));
  return tAtDistance(geo, Math.max(dist, 0), atTarget);
}

function positionLabel(g, geo, t) {
  const p = pointAtT(geo, t);
  g.setAttribute('transform', `translate(${p.x},${p.y})`);
}

// a link's line: solid unless its style says otherwise (dashed: - - ->,
// dotted: the same with shorter dashes)
const LINK_STYLES = { solid: 'solid', dashed: 'dashed', dotted: 'short dashes' };
const LINK_DASHES = { dashed: '6 4', dotted: '2 2.5' };
const isLinkStyle = (s) => s === 'dashed' || s === 'dotted';
// what each line means in this diagram, as named by the user in the sidebar
// (only names they gave; part of the diagram like the subsystem names are)
const LINE_NAME_DEFAULTS = { solid: 'Solid line', dashed: 'Dashed line', dotted: 'Short-dashed line' };
let lineNames = {};
const lineName = (style) => lineNames[style] || LINE_NAME_DEFAULTS[style];
function cleanLineNames(raw) {
  const out = {};
  Object.keys(LINE_NAME_DEFAULTS).forEach(k => {
    const v = raw && typeof raw[k] === 'string' ? raw[k].replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (v) out[k] = v;
  });
  return out;
}
function setLineNames(raw) {
  lineNames = cleanLineNames(raw);
  renderLineLegend();
}
// the line styles drawn right now, in a fixed order; empty while every line
// is solid, as there is nothing to explain then
function stylesInUse(entries) {
  const used = new Set(entries.map(e => e.style || 'solid'));
  return used.has('dashed') || used.has('dotted') ? Object.keys(LINE_NAME_DEFAULTS).filter(k => used.has(k)) : [];
}

// sidebar key of the line styles in use; click a name to say what it means
function renderLineLegend() {
  const styles = stylesInUse(edgeVisuals || []);
  document.getElementById('line-legend').style.display = styles.length ? '' : 'none';
  const list = document.getElementById('line-legend-list');
  list.replaceChildren();
  styles.forEach(style => {
    const row = document.createElement('div');
    row.className = 'line-legend-row';
    row.innerHTML = `<svg viewBox="0 0 34 8" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M0 4 L34 4"${LINK_DASHES[style] ? ` stroke-dasharray="${LINK_DASHES[style]}"` : ''}/></svg>`;
    const name = document.createElement('span');
    name.className = 'line-legend-name';
    name.textContent = lineName(style);
    name.title = 'Click to name what this line means (shown in the PNG legend)';
    name.addEventListener('click', () => startLineRename(style, name));
    row.appendChild(name);
    list.appendChild(row);
  });
}

// Enter or clicking away saves, Esc cancels, an empty name goes back to the default
function startLineRename(style, nameEl) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'level-label-input mini-input';
  input.maxLength = 60;
  input.value = lineName(style);
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') input.blur();
    if (ev.key === 'Escape') { input.value = lineName(style); input.blur(); }
  });
  input.addEventListener('blur', () => {
    const oldName = lineName(style);
    const typed = cleanLineNames({ [style]: input.value })[style];
    if (typed && typed !== LINE_NAME_DEFAULTS[style]) lineNames[style] = typed; else delete lineNames[style];
    const newName = lineName(style);
    if (newName !== oldName) {
      const msg = `Renamed line style "${oldName}" -> "${newName}"`;
      logChange('link-style', msg);
      pushUndoCheckpoint(msg);
    }
    renderLineLegend();
  }, { once: true });
}

// cheap per-frame geometry update - just moves the existing visual paths
// and polarity badges, doesn't touch which ones exist. Safe to call on
// every drag/sim tick.
function redrawEdgeGeometry() {
  edgeVisuals.forEach((entry) => {
    const geo = geometryOf(entry);
    const d = edgeCurve(geo);
    entry.el.setAttribute('d', d);
    if (entry.hitEl) entry.hitEl.setAttribute('d', d); // wide invisible drag/hover target, same geometry
    if (entry.stripeEls) entry.stripeEls.forEach(el => el.setAttribute('d', d)); // multi-loop overlay, same geometry as the base path
    if (entry.fwdLabelEl) positionLabel(entry.fwdLabelEl, geo, badgeT(geo, true, entry.bidir)); // near the s->t arrowhead, at the target end
    if (entry.revLabelEl) positionLabel(entry.revLabelEl, geo, badgeT(geo, false, entry.bidir)); // near the t->s arrowhead, at the source end
  });
}

// small "+"/"-" badge marking one causal link's polarity ("+" = cause and
// effect move the same way, "-" = they move opposite ways - standard CLD
// notation), or the neutral unset glyph when polarity is null. Always
// present on every edge (not just ones already assigned a polarity) so
// there's a button right on the canvas to set one; it stays low-opacity
// until the edge or the badge itself is hovered, so 150-odd of these don't
// clutter a dense diagram at rest (see .polarity-label CSS). Clicking it
// cycles the same way the sidebar's +/- button does. The sign is drawn as a
// path, not an SVG <text> glyph - Unicode's minus sign (U+2212) isn't
// reliably in the embedded font's per-character fallback chain for SVG
// text specifically in every renderer (WebKit/Safari can render nothing
// there instead of falling back to a system font, even where the same
// character renders fine as plain HTML text), so it's drawn directly
// instead, matching how every other icon in this app avoids depending on
// any font having a given glyph at all.
function createPolarityLabel(polarity, s, t) {
  const g = document.createElementNS(svgNS, 'g');
  g.setAttribute('class', 'polarity-label');
  if (polarity) g.dataset.polarity = polarity;
  const circle = document.createElementNS(svgNS, 'circle');
  circle.setAttribute('r', '7');
  const glyph = document.createElementNS(svgNS, 'path');
  glyph.setAttribute('d', polarity === '+' ? 'M-3,0 L3,0 M0,-3 L0,3' : polarity === '-' ? 'M-3,0 L3,0' : 'M-2,-2.5 L2,-2.5 M0,-4.5 L0,-0.5 M-2,2.5 L2,2.5');
  glyph.setAttribute('class', 'polarity-glyph');
  g.appendChild(circle);
  g.appendChild(glyph);
  g.addEventListener('click', (ev) => {
    ev.stopPropagation();
    cyclePolarity(s, t);
    if (selected === s || selected === t) selectNode(selected); // keep the detail panel's own +/- button in sync
  });
  return g;
}

// (re)builds the on-screen edge paths (and any polarity badges) from the
// current edgeEls - call whenever the edge *set* or a polarity changes
// (add/remove/merge/restore/import/polarity edit), not on every animation
// frame. A reciprocal pair (A->B and B->A both saved) collapses into a
// single double-headed path, unless the user split that pair into two arcs.
function rebuildEdgeVisuals() {
  edgeLayer.replaceChildren();
  polarityLayer.replaceChildren();
  edgeVisuals = [];
  const seen = new Set();
  edgeEls.forEach(e => {
    const other = edgeEls.find(o => o.s === e.t && o.t === e.s);
    const split = !!(other && e.split && other.split);
    const rev = split ? null : other; // the link this arrow also stands for, if any
    const bidir = !!rev;
    if (bidir) {
      const key = JSON.stringify(e.s < e.t ? [e.s, e.t] : [e.t, e.s]);
      if (seen.has(key)) return;
      seen.add(key);
    }
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('class', 'edge-path');
    path.setAttribute('marker-end', 'url(#arrow)');
    if (bidir) path.setAttribute('marker-start', 'url(#arrow)');
    edgeLayer.appendChild(path);

    // wide, invisible sibling path purely for pointer interaction - the
    // visible line is only 1-2px, too thin to reliably grab or hover
    const hit = document.createElementNS(svgNS, 'path');
    hit.setAttribute('class', 'edge-hit');
    edgeLayer.appendChild(hit);

    // always create both badges (not just when a polarity is already set)
    // so there's a button on every edge to assign one - see createPolarityLabel
    const fwdLabelEl = createPolarityLabel(e.polarity, e.s, e.t);
    polarityLayer.appendChild(fwdLabelEl);
    let revLabelEl = null;
    if (bidir) {
      revLabelEl = createPolarityLabel(rev.polarity, rev.s, rev.t);
      polarityLayer.appendChild(revLabelEl);
    }

    const entry = {
      el: path, hitEl: hit, s: e.s, t: e.t, a: byId.get(e.s), b: byId.get(e.t), bidir, split,
      bend: e.bend != null ? e.bend : (rev && rev.bend != null ? rev.bend : null),
      style: e.style || (rev && rev.style) || null,
      fwdLabelEl, revLabelEl,
    };
    // an attribute, so a PNG export's copy of the path keeps it
    if (entry.style) path.setAttribute('stroke-dasharray', LINK_DASHES[entry.style]);
    hit.addEventListener('pointerdown', (ev) => startEdgeDrag(ev, entry));
    hit.addEventListener('click', (ev) => onEdgeClick(ev, entry));
    hit.addEventListener('pointerenter', () => setEdgeBadgesHovered(entry, true));
    hit.addEventListener('pointerleave', () => setEdgeBadgesHovered(entry, false));
    edgeVisuals.push(entry);
  });
  redrawEdgeGeometry();
  renderLineLegend();
  if (selectedLink) spotlightSelectedLink(); // the paths are new - light the selected one up again
}

function setEdgeBadgesHovered(entry, on) {
  if (entry.fwdLabelEl) entry.fwdLabelEl.classList.toggle('edge-hovered', on);
  if (entry.revLabelEl) entry.revLabelEl.classList.toggle('edge-hovered', on);
}

// add a single causal tie, deduped, wiring up spring adjacency + the
// endpoints' in/out lists (used by the detail panel and the spotlight) -
// purely data; call rebuildEdgeVisuals() afterward to reflect it on screen
function addEdge(s, t) {
  if (s === t) return null;
  if (!byId.has(s) || !byId.has(t)) return null;
  if (edgeEls.some(e => e.s === s && e.t === t)) return null;
  const a = byId.get(s), b = byId.get(t);
  const entry = { s, t, polarity: null, bend: null, style: null, split: false };
  edgeEls.push(entry);

  if (!neighborIds.get(s).includes(t)) neighborIds.get(s).push(t);
  if (!neighborIds.get(t).includes(s)) neighborIds.get(t).push(s);
  if (!a.out.includes(t)) { a.out.push(t); a.out.sort(); }
  if (!b.in.includes(s)) { b.in.push(s); b.in.sort(); }
  return entry;
}

// cycles a link's polarity: unset -> + -> - -> unset. Shared by the
// sidebar's +/- button and clicking a badge directly on the canvas.
function cyclePolarity(s, t) {
  const entry = edgeEls.find(e => e.s === s && e.t === t);
  if (!entry) return null;
  entry.polarity = entry.polarity === null ? '+' : entry.polarity === '+' ? '-' : null;
  const polarityMsg = entry.polarity
    ? `Set polarity of "${s}" -> "${t}" to ${entry.polarity}`
    : `Cleared polarity of "${s}" -> "${t}"`;
  logChange('polarity', polarityMsg);
  pushUndoCheckpoint(polarityMsg);
  rebuildEdgeVisuals();
  renderLoopList(); // a saved loop's R/B badge flags it if the signs now disagree
  return entry.polarity;
}

// purely data, same reasoning as addEdge - call rebuildEdgeVisuals() after
function removeEdge(entry) {
  const idx = edgeEls.indexOf(entry);
  if (idx >= 0) edgeEls.splice(idx, 1);
  const nb1 = neighborIds.get(entry.s);
  if (nb1) neighborIds.set(entry.s, nb1.filter(x => x !== entry.t));
  const nb2 = neighborIds.get(entry.t);
  if (nb2) neighborIds.set(entry.t, nb2.filter(x => x !== entry.s));
  if (byId.has(entry.t)) byId.get(entry.t).in = byId.get(entry.t).in.filter(x => x !== entry.s);
  if (byId.has(entry.s)) byId.get(entry.s).out = byId.get(entry.s).out.filter(x => x !== entry.t);
}

function updateStats() {
  document.getElementById('stat-nodes').textContent = liveNodes.length;
  document.getElementById('stat-edges').textContent = edgeEls.length;
}

// creates one node's box + label + listeners and registers it in the
// live maps - used by buildGraph's initial pass and by mergeNodes() when it
// creates the merged replacement node
function createNodeEl(n) {
  const c = document.createElementNS(svgNS, 'rect');
  c.setAttribute('rx', NODE_CORNER);
  c.setAttribute('class', 'node-dot');
  c.dataset.id = n.id;
  c.dataset.level = n.level;
  c.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (suppressClick) { suppressClick = false; return; }
    onNodeClick(n.id);
  });
  c.addEventListener('pointerdown', (ev) => startNodeDrag(ev, n));
  nodeLayer.appendChild(c);
  nodeEls.set(n.id, c);

  const t = document.createElementNS(svgNS, 'text');
  t.setAttribute('class', 'node-label');
  // an attribute, not CSS - the PNG export clones this into a detached
  // SVG without the page's stylesheet, so a CSS-only centering is lost there
  t.setAttribute('text-anchor', 'middle');
  t.dataset.id = n.id;
  t.dataset.level = n.level;
  labelLayer.appendChild(t);
  labelEls.set(n.id, t);

  paintNode(n.id, levelByNum.get(n.level).color);
  layoutNodeBox(n);
}

// (re)builds the whole diagram from a data object shaped like DATA - used
// once at load and again by "restore full diagram" after a fresh clone
function buildGraph(sourceData) {
  edgeLayer.replaceChildren();
  nodeLayer.replaceChildren();
  labelLayer.replaceChildren();
  polarityLayer.replaceChildren();

  // levels have to be live before createNodeEl() runs below - it looks up
  // each node's fill color via levelByNum, and a restored/imported node can
  // carry a level number the *previous* levelByNum never had (e.g. undoing
  // a level deletion brings back both a node and the level it was on)
  levels = sourceData.levels.map(l => ({ ...l }));
  rebuildLevelByNum();
  levelIdSeq = levels.reduce((m, l) => Math.max(m, l.level), 0);
  activeLevel = {};
  levels.forEach(l => { activeLevel[l.level] = true; });
  const firstLevel = levels[0].level;
  if (!levelByNum.has(addNodeLevel)) addNodeLevel = firstLevel;
  if (!levelByNum.has(mergeLevel)) mergeLevel = firstLevel;

  byId = new Map(sourceData.nodes.map(n => [n.id, n]));
  liveNodes = sourceData.nodes.slice();
  nodeEls = new Map();
  labelEls = new Map();
  edgeEls = [];
  edgeVisuals = [];
  neighborIds = new Map(sourceData.nodes.map(n => [n.id, []]));

  sourceData.nodes.forEach(n => {
    n.x0 = n.x;
    n.y0 = n.y;
    n.vx = 0;
    n.vy = 0;
    n.pinned = false;
    createNodeEl(n);
  });

  sourceData.edges.forEach(e => {
    const entry = addEdge(e.s, e.t);
    if (!entry) return;
    if (e.polarity === '+' || e.polarity === '-') entry.polarity = e.polarity;
    if (typeof e.bend === 'number') entry.bend = e.bend;
    if (isLinkStyle(e.style)) entry.style = e.style;
    if (e.split === true) entry.split = true;
  });
  rebuildEdgeVisuals();
  renderAllLevelGrids();

  // node/edge identity isn't preserved across a rebuild, so any saved loops
  // would be pointing at objects that no longer exist - callers that need
  // to keep loops (the initial page load) restore them separately afterward
  // via restoreLoopsAndLogFrom()
  loops = [];
  highlightedLoopIds = new Set();
  if (loopMode) setLoopMode(false);
  if (freeMode) setFreeMode(true); // stays on across a rebuild - re-sweep so the fresh node objects are pinned too
  if (addNodeMode) setAddNodeMode(false);
  if (showAllLoops) setShowAllLoops(false);
  renderLoopList();

  clearSelection();
  updateStats();
}

// restores loops/log from a DATA-shaped object's own .loops/.log/
// .loopsDropped - present when the page was rendered from an exported
// graph JSON (see build_payload_from_json() in render.py); absent for an
// xmile-sourced page, where this is a no-op. Called once at initial page
// load, right after buildGraph(DATA) - buildGraph() itself always resets
// loops to empty and has no idea a source object might carry its own.
function restoreLoopsAndLogFrom(source) {
  if (!Array.isArray(source.loops) && !Array.isArray(source.log)) return;
  (source.loops || []).forEach(rl => {
    loops.push({
      id: 'loop-' + (++loopIdSeq),
      name: rl.name,
      type: rl.type,
      nodes: rl.nodes.slice(),
      color: isLoopColor(rl.color) ? rl.color : LOOP_COLORS[loopColorSeq % LOOP_COLORS.length],
    });
    loopColorSeq++; // advances either way, so the automatic colors of the other loops don't shift
  });
  renderLoopList();

  (source.log || []).map(normalizeLogLine).filter(Boolean)
    .forEach(l => logChange('history', l.text, l.comment));
  if (source.loopsDropped) {
    logChange('history', `${source.loopsDropped} feedback loop(s) from the source file were dropped - no longer a valid cycle.`);
  }
}

// ---- the diagram's title: free text at the top of the canvas, part of the
// diagram like its variables are (undo, change log, saved files) ----
let diagramTitle = '';
const PAGE_TITLE = document.title;
function cleanTitle(t) {
  return typeof t === 'string' ? t.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}
function setDiagramTitle(t) {
  diagramTitle = cleanTitle(t);
  const el = document.getElementById('diagram-title-text');
  el.textContent = diagramTitle || 'Add a title...';
  el.classList.toggle('is-empty', !diagramTitle);
  document.title = diagramTitle ? `${diagramTitle} - CL-DIY` : PAGE_TITLE;
}

buildGraph(DATA);
setDiagramTitle(DATA.title);
setLineNames(DATA.lineNames);
restoreLoopsAndLogFrom(DATA);

// baseline for the undo stack - the state as first loaded (whatever that
// is: a bare xmile parse, or a JSON export with its own loops/log already
// restored above), with no "action" of its own to describe
undoStack.push({ snapshot: captureSnapshot(), text: null });
updateUndoButton();

// deletes a node and reconnects its parents directly to its children
// (A -> B -> C becomes A -> C once B is gone), the way "removing a step"
// should behave in a causal chain rather than just severing it
function removeNode(id) {
  if (!byId.has(id)) return;
  const n = byId.get(id);
  const parents = n.in.slice();
  const children = n.out.slice();

  edgeEls.filter(e => e.s === id || e.t === id).forEach(removeEdge);
  parents.forEach(p => children.forEach(c => { if (p !== c) addEdge(p, c); }));

  nodeEls.get(id).remove();
  labelEls.get(id).remove();
  nodeEls.delete(id);
  labelEls.delete(id);
  neighborIds.delete(id);
  byId.delete(id);
  liveNodes = liveNodes.filter(x => x.id !== id);

  rebuildEdgeVisuals();
  updateStats();
  const deleteMsg = `Deleted "${id}" - ${parents.length} cause(s) now connect directly to ${children.length} effect(s)`;
  logChange('delete', deleteMsg);
  pruneInvalidLoops();
  pushUndoCheckpoint(deleteMsg);

  if (selected === id) {
    clearSelection();
  } else if (selected && byId.has(selected)) {
    selectNode(selected); // refresh in/out lists - bridging may have changed them
  }
}

document.getElementById('delete-btn').addEventListener('click', () => {
  if (selected) removeNode(selected);
});

// wipes down to a blank canvas - for starting a completely new diagram
// rather than editing the loaded one. This pushes its own undo checkpoint
// like every other edit, so the confirm just guards against a stray click -
// one Undo brings everything straight back if it was a mistake.
document.getElementById('clear-all-btn').addEventListener('click', () => {
  if (liveNodes.length === 0) return; // already empty, nothing to confirm
  if (!confirm('Delete all nodes and links? This clears the entire diagram so you can build a new one from scratch.\n\n(Click Undo afterward if you change your mind.)')) return;
  buildGraph({ nodes: [], edges: [], levels }); // keep the current level scheme - only content is being cleared
  changeLog = [];
  setDiagramTitle('');
  logChange('clear-all', 'Cleared the entire diagram - starting fresh');
  pushUndoCheckpoint('Cleared the entire diagram');
});

// ---- merge (and rename, which is just a merge of one) ----
// A -> B -> C, merging B into A becomes A -> C: internal ties between the
// merged nodes are dropped (they'd become a self-loop), and every distinct
// outside parent/child gets exactly one edge to/from the merged node.
function mergeNodes(ids, newName, level) {
  newName = newName.trim();
  if (!newName) return null;

  // renaming/merging onto an existing node's name folds that node into the
  // merge too, rather than silently overwriting or rejecting it
  const mergeSet = new Set(ids);
  liveNodes.forEach(n => { if (n.id === newName) mergeSet.add(n.id); });
  const mergeIds = [...mergeSet].filter(id => byId.has(id));
  if (mergeIds.length === 0) return null;

  let sx = 0, sy = 0;
  mergeIds.forEach(id => { const n = byId.get(id); sx += n.x; sy += n.y; });
  const cx = sx / mergeIds.length, cy = sy / mergeIds.length;

  const parents = new Set();
  const children = new Set();
  mergeIds.forEach(id => {
    const n = byId.get(id);
    n.in.forEach(p => { if (!mergeIds.includes(p)) parents.add(p); });
    n.out.forEach(c => { if (!mergeIds.includes(c)) children.add(c); });
  });

  // a pure rename changes nothing about the links themselves
  const kept = mergeIds.length === 1
    ? edgeEls.filter(e => e.s === mergeIds[0] || e.t === mergeIds[0]).map(e => ({ ...e }))
    : [];
  mergeIds.forEach(id => {
    edgeEls.filter(e => e.s === id || e.t === id).forEach(removeEdge);
  });
  mergeIds.forEach(id => {
    nodeEls.get(id).remove();
    labelEls.get(id).remove();
    nodeEls.delete(id);
    labelEls.delete(id);
    neighborIds.delete(id);
    byId.delete(id);
  });
  liveNodes = liveNodes.filter(n => !mergeIds.includes(n.id));

  const merged = { id: newName, x: cx, y: cy, r: 9, level, in: [], out: [], vx: 0, vy: 0, x0: cx, y0: cy, pinned: false };
  byId.set(newName, merged);
  liveNodes.push(merged);
  neighborIds.set(newName, []);
  createNodeEl(merged);

  parents.forEach(p => addEdge(p, newName));
  children.forEach(c => addEdge(newName, c));
  kept.forEach(k => {
    const s = k.s === mergeIds[0] ? newName : k.s, t = k.t === mergeIds[0] ? newName : k.t;
    const e = edgeEls.find(x => x.s === s && x.t === t);
    if (e) { e.polarity = k.polarity; e.bend = k.bend; e.style = k.style; e.split = k.split; }
  });

  merged.r = computeRadius(merged);

  rebuildEdgeVisuals();
  updateStats();
  let mergeMsg;
  if (mergeIds.length === 1) {
    // a pure rename doesn't change the graph's structure, just an id - so
    // update any saved loop's reference instead of letting pruneInvalidLoops
    // treat it as a dangling node and drop the loop
    const oldId = mergeIds[0];
    loops.forEach(loop => { loop.nodes = loop.nodes.map(nid => nid === oldId ? newName : nid); });
    mergeMsg = `Renamed "${oldId}" -> "${newName}"`;
    logChange('rename', mergeMsg);
  } else {
    mergeMsg = `Merged "${mergeIds.join('", "')}" -> "${newName}"`;
    logChange('merge', mergeMsg);
  }
  pruneInvalidLoops();
  pushUndoCheckpoint(mergeMsg);
  selectNode(newName);
  return merged;
}

// ---- add a brand-new, unconnected variable ----
// the only way to get a node onto the map that wasn't in the original
// diagram - placed at the current view's center so it's immediately
// visible, then selected so its causes/effects can be wired up right away
// via the detail panel's existing "+ Add a cause/effect" inputs.
function addNode(name, level) {
  name = name.trim();
  if (!name) return { ok: false, error: 'Give it a name.' };
  if (byId.has(name)) return { ok: false, error: `"${name}" already exists.` };

  const rect = stage.getBoundingClientRect();
  const center = clientToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);

  const n = {
    id: name, x: center.x, y: center.y, r: 9, level,
    in: [], out: [], vx: 0, vy: 0, x0: center.x, y0: center.y, pinned: false,
  };
  byId.set(name, n);
  liveNodes.push(n);
  neighborIds.set(name, []);
  createNodeEl(n);

  updateStats();
  logChange('add-node', `Added new variable "${name}"`);
  pushUndoCheckpoint(`Added new variable "${name}"`);
  return { ok: true, node: n };
}

function showAddNodeStatus(text, isError) {
  const el = document.getElementById('add-node-status');
  el.textContent = text;
  el.classList.toggle('is-error', !!isError);
  el.style.display = text ? '' : 'none';
}

function setAddNodeMode(on) {
  if (on) {
    if (mergeMode) setMergeMode(false); // every picking/creating mode is mutually exclusive (free-arrange isn't one - it stays as-is)
    if (loopMode) setLoopMode(false);
    if (linkMode) setLinkMode(false);
  }
  addNodeMode = on;
  document.getElementById('add-node-toggle').dataset.active = on ? '1' : '0';
  document.getElementById('add-node-panel').style.display = on ? '' : 'none';
  document.getElementById('add-node-name').value = '';
  showAddNodeStatus('', false);
  if (on) {
    clearSelection();
    document.getElementById('add-node-name').focus();
  }
}

document.getElementById('add-node-toggle').addEventListener('click', () => setAddNodeMode(!addNodeMode));
document.getElementById('add-node-cancel').addEventListener('click', () => setAddNodeMode(false));
document.getElementById('add-node-confirm').addEventListener('click', () => {
  const result = addNode(document.getElementById('add-node-name').value, addNodeLevel);
  if (result.ok) {
    setAddNodeMode(false);
    selectNode(result.node.id);
  } else {
    showAddNodeStatus(result.error, true);
  }
});
document.getElementById('add-node-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('add-node-confirm').click();
});

function setMergeMode(on) {
  if (on && loopMode) setLoopMode(false); // the picking modes are mutually exclusive
  if (on && addNodeMode) setAddNodeMode(false);
  if (on && linkMode) setLinkMode(false);
  mergeMode = on;
  document.getElementById('merge-toggle').dataset.active = on ? '1' : '0';
  document.getElementById('merge-panel').style.display = on ? '' : 'none';
  mergePicked.forEach(id => { const el = nodeEls.get(id); if (el) el.classList.remove('picked'); });
  mergePicked = [];
  const nameInput = document.getElementById('merge-name');
  nameInput.value = '';
  delete nameInput.dataset.userEdited;
  renderMergePanel();
  if (on) clearSelection();
}

function toggleMergePick(id) {
  const idx = mergePicked.indexOf(id);
  if (idx >= 0) {
    mergePicked.splice(idx, 1);
    nodeEls.get(id).classList.remove('picked');
  } else {
    const wasEmpty = mergePicked.length === 0;
    mergePicked.push(id);
    nodeEls.get(id).classList.add('picked');
    if (wasEmpty) {
      const nameInput = document.getElementById('merge-name');
      if (!nameInput.dataset.userEdited) nameInput.value = id;
      setMergeLevelPicker(byId.get(id).level);
    }
  }
  renderMergePanel();
}

function renderMergePanel() {
  document.getElementById('merge-count').textContent = mergePicked.length;
  const list = document.getElementById('merge-picked-list');
  list.innerHTML = '';
  mergePicked.forEach(id => {
    const row = document.createElement('div');
    row.className = 'picked-row';
    const span = document.createElement('span');
    span.textContent = id;
    const btn = document.createElement('button');
    btn.innerHTML = X_ICON_SVG;
    btn.title = 'Remove from merge';
    btn.addEventListener('click', () => toggleMergePick(id));
    row.appendChild(span);
    row.appendChild(btn);
    list.appendChild(row);
  });
  document.getElementById('merge-confirm').disabled = mergePicked.length === 0;
}

function setMergeLevelPicker(level) {
  mergeLevel = level;
  mergeLevelGrid.querySelectorAll('.merge-level-toggle').forEach(b => {
    b.dataset.active = (Number(b.dataset.level) === level) ? '1' : '0';
  });
}

// ---- reassign a node's level from the detail panel ----
function changeNodeLevel(id, newLevel) {
  const n = byId.get(id);
  if (!n || n.level === newLevel) return;
  const oldLabel = levelByNum.get(n.level).label;
  const newLabel = levelByNum.get(newLevel).label;
  n.level = newLevel;

  const el = nodeEls.get(id);
  paintNode(id, levelByNum.get(newLevel).color);
  el.dataset.level = newLevel;
  const label = labelEls.get(id);
  if (label) label.dataset.level = newLevel;

  logChange('subsystem', `Changed subsystem of "${id}": ${oldLabel} -> ${newLabel}`);
  pushUndoCheckpoint(`Changed subsystem of "${id}": ${oldLabel} -> ${newLabel}`);
  refreshLevelVisibility(); // the level filter may now hide/show it differently
  selectNode(id); // refresh the picker's active state
}

document.getElementById('merge-toggle').addEventListener('click', () => setMergeMode(!mergeMode));
document.getElementById('merge-cancel').addEventListener('click', () => setMergeMode(false));
document.getElementById('merge-confirm').addEventListener('click', () => {
  if (mergePicked.length === 0) return;
  const newName = document.getElementById('merge-name').value;
  const result = mergeNodes(mergePicked.slice(), newName, mergeLevel);
  if (result) {
    setMergeMode(false);
  } else {
    document.getElementById('merge-name').focus();
  }
});

// ---- feedback-loop annotation ----
function setLoopMode(on) {
  if (on && mergeMode) setMergeMode(false); // the picking modes are mutually exclusive
  if (on && addNodeMode) setAddNodeMode(false);
  if (on && linkMode) setLinkMode(false);
  loopMode = on;
  document.getElementById('loop-toggle').dataset.active = on ? '1' : '0';
  document.getElementById('loop-panel').style.display = on ? '' : 'none';
  loopPicked.forEach(id => { const el = nodeEls.get(id); if (el) el.classList.remove('picked'); });
  loopPicked = [];
  editingLoopId = null;
  document.getElementById('loop-editing-note').style.display = 'none';
  document.getElementById('loop-confirm').textContent = 'Save loop';
  document.getElementById('loop-name').value = '';
  setLoopTypePicker('R');
  showLoopStatus('', false);
  renderLoopPanel();
  if (on) clearSelection();
}

// reopens the loop panel on a saved loop: its variables already picked in
// order, its name and type filled in; Save changes updates it in place
// (same id, color and position in the list)
function startLoopEdit(loop) {
  setLoopMode(true);
  editingLoopId = loop.id;
  loopPicked = loop.nodes.filter(id => byId.has(id));
  loopPicked.forEach(id => nodeEls.get(id).classList.add('picked'));
  document.getElementById('loop-name').value = loop.name;
  setLoopTypePicker(loop.type);
  const note = document.getElementById('loop-editing-note');
  note.textContent = `Editing "${loop.name}". Click variables on the map to add or remove them; the order matters.`;
  note.style.display = '';
  document.getElementById('loop-confirm').textContent = 'Save changes';
  renderLoopPanel();
  document.getElementById('loop-panel').scrollIntoView({ block: 'nearest' });
}

function updateLoop(id, nodeIds, name, type) {
  const loop = loops.find(l => l.id === id);
  name = name.trim();
  if (!loop || !name) return null;
  const check = validateLoopCycle(nodeIds);
  if (!check.ok) {
    showLoopStatus(`No direct link from "${check.from}" to "${check.to}" - pick a different order or add that link first.`, true);
    return null;
  }
  loop.name = name;
  loop.type = type;
  loop.nodes = nodeIds.slice();
  renderLoopList();
  const msg = `Edited feedback loop "${name}" (${type}): ${nodeIds.join(' -> ')} -> ${nodeIds[0]}`;
  logChange('loop-edit', msg);
  pushUndoCheckpoint(msg);
  return loop;
}

function toggleLoopPick(id) {
  const idx = loopPicked.indexOf(id);
  if (idx >= 0) {
    loopPicked.splice(idx, 1);
    nodeEls.get(id).classList.remove('picked');
  } else {
    loopPicked.push(id);
    nodeEls.get(id).classList.add('picked');
  }
  showLoopStatus('', false);
  renderLoopPanel();
}

// picked nodes are listed in click order (order matters for a loop, unlike
// a merge) - misclicks are fixed by removing just that row, no need to
// start over
function renderLoopPanel() {
  document.getElementById('loop-count').textContent = loopPicked.length;
  const list = document.getElementById('loop-picked-list');
  list.innerHTML = '';
  loopPicked.forEach((id, i) => {
    const row = document.createElement('div');
    row.className = 'picked-row';
    const span = document.createElement('span');
    span.textContent = `${i + 1}. ${id}`;
    const btn = document.createElement('button');
    btn.innerHTML = X_ICON_SVG;
    btn.title = 'Remove from loop';
    btn.addEventListener('click', () => toggleLoopPick(id));
    row.appendChild(span);
    row.appendChild(btn);
    list.appendChild(row);
  });
  document.getElementById('loop-confirm').disabled = loopPicked.length < 2;
  updateLoopTypeHint();
}

const loopTypeGrid = document.getElementById('loop-type-grid');
[{ key: 'R', label: 'Reinforcing (R)' }, { key: 'B', label: 'Balancing (B)' }].forEach(t => {
  const btn = document.createElement('button');
  btn.className = 'loop-type-toggle';
  btn.dataset.type = t.key;
  btn.dataset.active = t.key === loopType ? '1' : '0';
  btn.textContent = t.label;
  btn.addEventListener('click', () => setLoopTypePicker(t.key));
  loopTypeGrid.appendChild(btn);
});

function setLoopTypePicker(type) {
  loopType = type;
  loopTypeGrid.querySelectorAll('.loop-type-toggle').forEach(b => {
    b.dataset.active = (b.dataset.type === type) ? '1' : '0';
  });
}

function showLoopStatus(text, isError) {
  const el = document.getElementById('loop-status');
  el.textContent = text;
  el.classList.toggle('is-error', !!isError);
  el.style.display = text ? '' : 'none';
}

// what the link signs say about a cycle: an even number of negative links
// makes it reinforcing (R), an odd number balancing (B). type is null while
// any link along it has no sign yet (unsigned = how many), or if a link is
// missing altogether (then validateLoopCycle() reports which one).
function loopTypeFromSigns(nodeIds) {
  let negatives = 0, unsigned = 0;
  for (let i = 0; i < nodeIds.length; i++) {
    const a = nodeIds[i], b = nodeIds[(i + 1) % nodeIds.length];
    const e = edgeEls.find(x => x.s === a && x.t === b);
    if (!e) return { type: null, negatives, unsigned, missing: true };
    if (e.polarity === '-') negatives++;
    else if (e.polarity !== '+') unsigned++;
  }
  return { type: unsigned ? null : (negatives % 2 ? 'B' : 'R'), negatives, unsigned, missing: false };
}

// sets the R/B picker from the signs while variables are being picked, and
// says why - the user can still override it afterwards
function updateLoopTypeHint() {
  const note = document.getElementById('loop-type-note');
  if (loopPicked.length < 2) { note.style.display = 'none'; return; }
  const r = loopTypeFromSigns(loopPicked);
  if (r.missing) { note.style.display = 'none'; return; }
  if (r.type) {
    setLoopTypePicker(r.type);
    const word = r.type === 'B' ? 'balancing' : 'reinforcing';
    note.textContent = `Detected from the link signs: ${word} (${r.negatives} negative link${r.negatives === 1 ? '' : 's'}).`;
  } else {
    note.textContent = `${r.unsigned} link${r.unsigned === 1 ? ' has' : 's have'} no + or - yet, so choose R or B yourself (or set the signs first).`;
  }
  note.style.display = '';
}

// a cycle only counts if every consecutive pair - including the wrap-around
// from the last picked node back to the first - is a real causal link
// already in the diagram, in that direction. edgeList defaults to the live
// graph's edges, but importGraph() also runs this against a freshly-parsed
// uploaded file's edges before those are ever wired into the live graph.
function validateLoopCycle(nodeIds, edgeList) {
  edgeList = edgeList || edgeEls;
  for (let i = 0; i < nodeIds.length; i++) {
    const a = nodeIds[i], b = nodeIds[(i + 1) % nodeIds.length];
    if (!edgeList.some(e => e.s === a && e.t === b)) return { ok: false, from: a, to: b };
  }
  return { ok: true };
}

function saveLoop(nodeIds, name, type) {
  name = name.trim();
  if (!name) return null;
  const check = validateLoopCycle(nodeIds);
  if (!check.ok) {
    showLoopStatus(`No direct link from "${check.from}" to "${check.to}" - pick a different order or add that link first.`, true);
    return null;
  }
  const loop = {
    id: 'loop-' + (++loopIdSeq),
    name,
    type,
    nodes: nodeIds.slice(),
    color: LOOP_COLORS[loopColorSeq % LOOP_COLORS.length],
  };
  loopColorSeq++;
  loops.push(loop);
  renderLoopList();
  const loopAddMsg = `Saved feedback loop "${name}" (${type}): ${nodeIds.join(' -> ')} -> ${nodeIds[0]}`;
  logChange('loop-add', loopAddMsg);
  pushUndoCheckpoint(loopAddMsg);
  return loop;
}

function deleteLoop(id) {
  const loop = loops.find(l => l.id === id);
  if (!loop) return;
  loops = loops.filter(l => l.id !== id);
  logChange('loop-remove', `Deleted feedback loop "${loop.name}"`);
  pushUndoCheckpoint(`Deleted feedback loop "${loop.name}"`);
  if (highlightedLoopIds.delete(id)) applySelectedLoopsTint();
  renderLoopList();
}

// re-validates every saved loop after an edit that can remove edges/nodes
// (delete, manual edge-remove, merge) and drops any loop whose cycle no
// longer exists, instead of letting it silently point at stale links
function pruneInvalidLoops() {
  const survivors = [];
  let highlightChanged = false;
  loops.forEach(loop => {
    const stillHasNodes = loop.nodes.every(id => byId.has(id));
    const check = stillHasNodes ? validateLoopCycle(loop.nodes) : { ok: false };
    if (check.ok) {
      survivors.push(loop);
    } else {
      logChange('loop-remove', `Feedback loop "${loop.name}" removed - a link it depended on no longer exists`);
      if (highlightedLoopIds.delete(loop.id)) highlightChanged = true;
    }
  });
  loops = survivors;
  if (highlightChanged) applySelectedLoopsTint();
  renderLoopList();
}

// ---- undo: a stack of full-state snapshots, one per completed edit. Given
// how many different kinds of edits this app supports (delete/merge/
// rename/add node, add/remove a link, polarity, loop save/delete, level
// change, clear-all, restore, import), snapshot-and-restore is far simpler
// and more robust than writing a bespoke inverse for each - the same "just
// recompute everything" philosophy the rest of this file already leans on.
// Dragging a node or edge, bending an edge, and pinning are deliberately
// NOT snapshotted - those are layout, not content, matching how they were
// never written to the change log either. Repeatable: each click steps
// back one more edit, not just a single undo level. A cascading cleanup
// like pruneInvalidLoops() never pushes its own checkpoint - only the
// outer action that triggered it does, once, after the cascade settles -
// so one user action is always exactly one undo step, however many loops
// it happens to break along the way. ----
function captureSnapshot() {
  return {
    title: diagramTitle,
    lineNames: { ...lineNames },
    nodes: liveNodes.map(n => ({ id: n.id, level: n.level, x: n.x, y: n.y, pinned: !!n.pinned })),
    edges: edgeEls.map(e => ({ s: e.s, t: e.t, polarity: e.polarity, bend: e.bend, style: e.style, split: e.split })),
    loops: loops.map(l => ({ name: l.name, type: l.type, nodes: l.nodes.slice(), color: l.color })),
    levels: levels.map(l => ({ ...l })),
  };
}

function pushUndoCheckpoint(text) {
  undoStack.push({ snapshot: captureSnapshot(), text });
  redoStack = []; // a new edit branches off - what was undone can't be redone any more
  updateUndoButton();
}

function restoreSnapshot(snap) {
  // buildGraph() never derives in/out/r itself - every other caller (the
  // initial page-load payload, importGraph()) hands them over already
  // computed, so do the same here rather than leaving them to fill in via
  // a transient invalid state (addEdge()'s own in/out pushes no-op once
  // these are pre-populated, since it already guards with .includes()).
  const parents = new Map(snap.nodes.map(n => [n.id, []]));
  const children = new Map(snap.nodes.map(n => [n.id, []]));
  snap.edges.forEach(e => {
    if (children.has(e.s)) children.get(e.s).push(e.t);
    if (parents.has(e.t)) parents.get(e.t).push(e.s);
  });
  const nodes = snap.nodes.map(n => {
    const node = { id: n.id, level: n.level, x: n.x, y: n.y, in: parents.get(n.id) || [], out: children.get(n.id) || [] };
    node.r = computeRadius(node);
    return node;
  });

  buildGraph({
    nodes,
    edges: snap.edges.map(e => ({ s: e.s, t: e.t, polarity: e.polarity, bend: e.bend, style: e.style, split: e.split })),
    levels: snap.levels,
  });
  snap.nodes.forEach(n => { if (n.pinned) setPinned(n.id, true); });
  setDiagramTitle(snap.title);
  setLineNames(snap.lineNames);
  // each loop's own color travels with the snapshot (captureSnapshot saves
  // it) rather than being reassigned from the running loopColorSeq counter
  // here - a loop's color should stay exactly what it was before the
  // action being undone, not just "some distinct color"
  loops = snap.loops.map(l => ({
    id: 'loop-' + (++loopIdSeq),
    name: l.name, type: l.type, nodes: l.nodes.slice(), color: l.color,
  }));
  renderLoopList();
}

function undo() {
  if (undoStack.length < 2) return;
  const entry = undoStack.pop();
  redoStack.push(entry);
  restoreSnapshot(undoStack[undoStack.length - 1].snapshot);
  logChange('undo', entry.text ? `Undid: ${entry.text}` : 'Undid the last action');
  updateUndoButton();
}

// re-applies the most recently undone edit: its own snapshot is the state
// right after that edit, so it goes back on the undo stack as it was
function redo() {
  const entry = redoStack.pop();
  if (!entry) return;
  undoStack.push(entry);
  restoreSnapshot(entry.snapshot);
  logChange('redo', entry.text ? `Redid: ${entry.text}` : 'Redid the last action');
  updateUndoButton();
}

function updateUndoButton() {
  const btn = document.getElementById('undo-btn');
  if (!btn) return;
  const top = undoStack[undoStack.length - 1];
  const canUndo = undoStack.length >= 2 && !!(top && top.text);
  btn.disabled = !canUndo;
  btn.title = canUndo ? `Undo: ${top.text}` : 'Nothing to undo yet';
  const redoBtn = document.getElementById('redo-btn');
  const next = redoStack[redoStack.length - 1];
  redoBtn.disabled = !next;
  redoBtn.title = next ? `Redo: ${next.text}` : 'Nothing to redo';
}

document.getElementById('undo-btn').addEventListener('click', undo);
document.getElementById('redo-btn').addEventListener('click', redo);
// Cmd/Ctrl+Z undoes; Cmd/Ctrl+Shift+Z or Ctrl+Y redoes
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey)) return;
  const key = e.key.toLowerCase();
  const isUndo = key === 'z' && !e.shiftKey;
  const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey);
  if (!isUndo && !isRedo) return;
  // don't hijack native undo/redo while the user is typing in a text field
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  e.preventDefault();
  if (isUndo) undo(); else redo();
});

const titleBox = document.getElementById('diagram-title');
const titleText = document.getElementById('diagram-title-text');
const titleInput = document.getElementById('diagram-title-input');
// it sits on the canvas, but using it isn't a pan or a click on empty canvas
['pointerdown', 'click'].forEach(t => titleBox.addEventListener(t, (ev) => ev.stopPropagation()));

// Enter or clicking away saves, Esc cancels, an empty title removes it
function startTitleEdit() {
  titleInput.value = diagramTitle;
  titleText.style.display = 'none';
  titleInput.style.display = '';
  titleInput.focus();
  titleInput.select();
}
titleText.addEventListener('click', startTitleEdit);
titleText.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); startTitleEdit(); }
});
titleInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') titleInput.blur();
  if (ev.key === 'Escape') { titleInput.value = diagramTitle; titleInput.blur(); }
});
titleInput.addEventListener('blur', () => {
  titleInput.style.display = 'none';
  titleText.style.display = '';
  const oldTitle = diagramTitle, newTitle = cleanTitle(titleInput.value);
  if (newTitle === oldTitle) return;
  setDiagramTitle(newTitle);
  const msg = !oldTitle ? `Set the title "${newTitle}"` : !newTitle ? `Removed the title "${oldTitle}"` : `Changed the title "${oldTitle}" -> "${newTitle}"`;
  logChange('title', msg);
  pushUndoCheckpoint(msg);
});

// inline rename from the loop list, same feel as renaming a subsystem:
// Enter or clicking away saves, Esc cancels, an empty name keeps the old one
function startLoopRename(loop, nameEl) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'loop-name-input mini-input';
  input.value = loop.name;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  input.addEventListener('click', (ev) => ev.stopPropagation());
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') input.blur();
    if (ev.key === 'Escape') { input.value = loop.name; input.blur(); }
  });
  input.addEventListener('blur', () => {
    const newName = input.value.trim() || loop.name;
    const oldName = loop.name;
    if (newName !== oldName) {
      loop.name = newName;
      logChange('loop-edit', `Renamed loop "${oldName}" -> "${newName}"`);
      pushUndoCheckpoint(`Renamed loop "${oldName}" -> "${newName}"`);
    }
    renderLoopList();
  }, { once: true });
}

// drag a loop row by its grip: the row lifts out of the list and follows the
// pointer, a dashed slot marks where it will land, and the other rows slide
// out of the way. Releasing it commits the new order (logged, undoable, kept
// in saved files) and the row glides into the slot; Esc puts it back.
function startLoopReorder(ev, loop, li) {
  if (ev.button !== undefined && ev.button !== 0) return;
  if (document.body.classList.contains('reordering-loops')) return; // one drag at a time
  ev.preventDefault();
  ev.stopPropagation();
  const list = li.parentElement;
  const pointerId = ev.pointerId;
  const from = loops.indexOf(loop);
  const start = li.getBoundingClientRect();
  const grabY = ev.clientY - start.top;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let pointerY = ev.clientY, done = false;

  const slot = document.createElement('li');
  slot.className = 'loop-slot';
  slot.style.height = start.height + 'px';
  slot.style.setProperty('--loop-color', loop.color);
  list.insertBefore(slot, li);
  // fixed, so the list's scrolling can't clip or move it
  Object.assign(li.style, { left: start.left + 'px', top: start.top + 'px', width: start.width + 'px', height: start.height + 'px' });
  li.classList.add('is-dragging');
  document.body.classList.add('reordering-loops');

  const otherRows = () => [...list.querySelectorAll('.loop-row')].filter(r => r !== li);

  function placeSlot(before) {
    if (before ? slot.nextElementSibling === before : !otherRows().some(r => slot.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    const rows = otherRows();
    const oldTops = rows.map(r => r.getBoundingClientRect().top); // wherever they are right now, mid-slide included
    list.insertBefore(slot, before);
    rows.forEach((r, k) => {
      r.getAnimations().forEach(a => a.cancel());
      const shift = oldTops[k] - r.getBoundingClientRect().top;
      if (shift && !reduceMotion) r.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: 170, easing: 'ease-out' });
    });
  }

  function update() {
    li.style.top = (pointerY - grabY) + 'px';
    const centre = pointerY - grabY + start.height / 2;
    // offsetTop, not the on-screen rect: a row that is still sliding must not
    // flip the slot back and forth
    const listTop = list.getBoundingClientRect().top - list.offsetTop - list.scrollTop;
    placeSlot(otherRows().find(r => centre < listTop + r.offsetTop + r.offsetHeight / 2) || null);
  }

  // keeps a long list scrolling while the row is held near its top or bottom edge
  function autoScroll() {
    if (done) return;
    const box = list.getBoundingClientRect(), EDGE = 30;
    const before = list.scrollTop;
    if (pointerY < box.top + EDGE) list.scrollTop -= 6;
    else if (pointerY > box.bottom - EDGE) list.scrollTop += 6;
    if (list.scrollTop !== before) update();
    requestAnimationFrame(autoScroll);
  }

  function finish(commit) {
    if (done) return;
    done = true;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('reordering-loops');
    // the click that ends a drag isn't a click on the row (which would toggle its highlight)
    const swallow = (c) => { c.stopPropagation(); c.preventDefault(); };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);

    const held = li.getBoundingClientRect();
    if (commit && li.isConnected) { // not if the list was re-rendered under the drag (e.g. Cmd+Z)
      list.insertBefore(li, slot);
      const order = [...list.querySelectorAll('.loop-row')].map(r => r.dataset.loopId);
      const to = order.indexOf(loop.id);
      if (to !== from) {
        loops.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        const msg = `Moved loop "${loop.name}" to position ${to + 1}`;
        logChange('loop-edit', msg);
        pushUndoCheckpoint(msg);
      }
    }
    const scrolled = list.scrollTop;
    renderLoopList();
    list.scrollTop = scrolled; // re-rendering empties the list, which scrolls it back to the top
    const row = [...document.querySelectorAll('.loop-row')].find(r => r.dataset.loopId === loop.id);
    if (!row || reduceMotion) return;
    const home = row.getBoundingClientRect();
    row.classList.add('is-settling');
    row.animate([
      { transform: `translate(${held.left - home.left}px, ${held.top - home.top}px) scale(1.03)`, boxShadow: '0 12px 28px rgba(0, 0, 0, 0.3)' },
      { transform: 'none', boxShadow: '0 0 0 rgba(0, 0, 0, 0)' },
    ], { duration: 200, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' }).onfinish = () => row.classList.remove('is-settling');
  }

  const onMove = (e) => { if (e.pointerId === pointerId) { pointerY = e.clientY; update(); } };
  const onUp = (e) => { if (e.pointerId === pointerId) finish(true); };
  const onCancel = (e) => { if (e.pointerId === pointerId) finish(false); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
  requestAnimationFrame(autoScroll);
}

// live while the picker is open; logged once it closes (the 'change' event)
function setLoopColor(loop, color, row) {
  loop.color = color.toLowerCase();
  row.style.setProperty('--loop-color', loop.color);
  if (highlightedLoopIds.has(loop.id)) applySelectedLoopsTint();
  if (showAllLoops) applyAllLoopsTint();
}

function renderLoopList() {
  if (showAllLoops) applyAllLoopsTint(); // loops just changed (add/delete/prune) - keep the overlay in sync
  const list = document.getElementById('loop-list');
  list.innerHTML = '';
  if (loops.length === 0) {
    const li = document.createElement('li');
    li.className = 'loop-empty';
    li.textContent = 'No feedback loops saved yet.';
    list.appendChild(li);
    return;
  }
  loops.forEach(loop => {
    const li = document.createElement('li');
    li.className = 'loop-row' + (highlightedLoopIds.has(loop.id) ? ' is-active' : '');
    li.dataset.loopId = loop.id;
    li.style.setProperty('--loop-color', loop.color);
    li.addEventListener('click', () => toggleLoopHighlight(loop.id));

    const swatch = document.createElement('input');
    swatch.type = 'color';
    swatch.className = 'loop-color-input';
    swatch.value = resolveLoopColor(loop.color);
    swatch.title = "Change this loop's color";
    swatch.addEventListener('click', (ev) => ev.stopPropagation()); // picking a color isn't a click on the row
    swatch.addEventListener('input', () => setLoopColor(loop, swatch.value, li));
    swatch.addEventListener('change', () => {
      logChange('loop-edit', `Recolored loop "${loop.name}"`);
      pushUndoCheckpoint(`Recolored loop "${loop.name}"`);
    });

    const main = document.createElement('div');
    main.className = 'loop-row-main';
    const name = document.createElement('div');
    name.className = 'loop-row-name';
    name.textContent = loop.name;
    name.title = 'Click to rename this loop';
    // like a subsystem's name: clicking the name renames, clicking the rest of the row (un)highlights
    name.addEventListener('click', (ev) => { ev.stopPropagation(); startLoopRename(loop, name); });
    const meta = document.createElement('div');
    meta.className = 'loop-row-meta';
    meta.textContent = `${loop.nodes.length} node(s)`;
    main.appendChild(name);
    main.appendChild(meta);

    const badge = document.createElement('span');
    badge.className = 'loop-type-badge';
    badge.textContent = loop.type;
    const signs = loopTypeFromSigns(loop.nodes);
    if (signs.type && signs.type !== loop.type) {
      badge.classList.add('is-mismatch');
      badge.textContent = loop.type + '?';
      badge.title = `Saved as ${loop.type === 'B' ? 'balancing' : 'reinforcing'}, but the link signs now make it ${signs.type === 'B' ? 'balancing' : 'reinforcing'} (${signs.negatives} negative link${signs.negatives === 1 ? '' : 's'}). Edit the loop to update it.`;
    }

    const edit = document.createElement('button');
    edit.className = 'loop-row-edit';
    edit.innerHTML = EDIT_ICON_SVG;
    edit.title = 'Edit this loop: change its variables, their order, its name or R/B';
    edit.addEventListener('click', (ev) => { ev.stopPropagation(); startLoopEdit(loop); });

    const png = document.createElement('button');
    png.className = 'loop-row-png';
    png.innerHTML = PNG_ICON_SVG;
    png.title = 'Export this loop as a PNG image (exports every currently highlighted loop together if more than one is highlighted)';
    png.addEventListener('click', (ev) => {
      ev.stopPropagation();
      // when this loop is part of a multi-loop highlight, export all of
      // them together rather than just this row's own loop - same button,
      // context-aware, so no separate "export highlighted loops" control
      // is needed
      const exportLoops = (highlightedLoopIds.size > 1 && highlightedLoopIds.has(loop.id))
        ? loops.filter(l => highlightedLoopIds.has(l.id))
        : [loop];
      const nodeIds = Array.from(new Set(exportLoops.flatMap(l => l.nodes))).filter(id => byId.has(id));
      const tintOverrides = exportLoops.length > 1
        ? new Map(edgeVisuals.map(e => [e, loopColorsForEdge(e, exportLoops)]).filter(([, c]) => c.length))
        : null;
      const filename = exportLoops.length > 1
        ? `${suggestedBase()}-loops-${exportLoops.map(l => slugForFilename(l.name)).join('-')}.png`
        : `${suggestedBase()}-loop-${slugForFilename(loop.name)}.png`;
      openPngExport(() => buildExportSvg({
        nodeIds,
        edgeFilter: (entry) => exportLoops.some(l => edgeInLoop(l, entry)),
        tintColor: exportLoops.length === 1 ? loop.color : undefined,
        tintOverrides,
      }), filename);
    });

    const rm = document.createElement('button');
    rm.className = 'loop-row-remove';
    rm.innerHTML = X_ICON_SVG;
    rm.title = 'Delete this loop';
    rm.addEventListener('click', (ev) => { ev.stopPropagation(); deleteLoop(loop.id); });

    const grip = document.createElement('span');
    grip.className = 'loop-row-grip';
    grip.innerHTML = GRIP_ICON_SVG;
    grip.title = 'Drag to change the order of the loops';
    grip.addEventListener('click', (ev) => ev.stopPropagation());
    grip.addEventListener('pointerdown', (ev) => startLoopReorder(ev, loop, li));

    li.appendChild(grip);
    li.appendChild(swatch);
    li.appendChild(main);
    li.appendChild(badge);
    li.appendChild(edit);
    li.appendChild(png);
    li.appendChild(rm);
    list.appendChild(li);
  });
}
renderLoopList();

document.getElementById('loop-toggle').addEventListener('click', () => setLoopMode(!loopMode));
document.getElementById('loop-cancel').addEventListener('click', () => setLoopMode(false));
document.getElementById('loop-confirm').addEventListener('click', () => {
  if (loopPicked.length < 2) return;
  const name = document.getElementById('loop-name').value;
  const loop = editingLoopId
    ? updateLoop(editingLoopId, loopPicked.slice(), name, loopType)
    : saveLoop(loopPicked.slice(), name, loopType);
  if (loop) {
    setLoopMode(false);
    // light it up (an edited loop may already be lit - then just repaint it)
    if (highlightedLoopIds.has(loop.id)) applySelectedLoopsTint(); else toggleLoopHighlight(loop.id);
  } else {
    document.getElementById('loop-name').focus();
  }
});

// ---- levels: legend, filter, and full CRUD editing ----
// Levels are a free-form grouping/color axis, not a fixed taxonomy - add,
// rename, recolor, or delete them from the sidebar legend at any time.
// `renderAllLevelGrids()` is the one place that repaints every picker that
// lists levels (the legend itself, plus the add-node/merge/detail single-
// select pickers) so they can never drift out of sync with `levels`.

// validates an untrusted "levels" array (an uploaded file, or a re-render
// of DATA.levels) into the {level,key,label,color} shape used everywhere
// else - mirrors _sanitize_levels() in render.py so a JSON export renders
// identically whether it's loaded via the CLI or re-uploaded in the browser
function sanitizeLevels(rawLevels) {
  if (!Array.isArray(rawLevels)) return null;
  const seen = new Set();
  const out = [];
  rawLevels.forEach(rl => {
    if (!rl || typeof rl !== 'object') return;
    const num = Number(rl.level);
    if (!Number.isInteger(num) || seen.has(num)) return;
    const label = typeof rl.label === 'string' && rl.label.trim() ? rl.label.trim() : `Subsystem ${num}`;
    const color = typeof rl.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(rl.color) ? rl.color : '#6da7ec';
    const key = typeof rl.key === 'string' && rl.key.trim()
      ? rl.key.trim()
      : (label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `subsystem-${num}`);
    seen.add(num);
    out.push({ level: num, key, label, color });
  });
  if (!out.length) return null;
  return out.sort((a, b) => a.level - b.level);
}

// small helper: a swatch + label pair, shared by every level picker so a
// color/label edit only has to update `levels` and re-render, never touch
// four different innerHTML templates
function buildSwatchLabel(l) {
  const frag = document.createDocumentFragment();
  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.background = l.color;
  swatch.dataset.swatchLevel = l.level;
  const label = document.createElement('span');
  label.textContent = l.label;
  frag.appendChild(swatch);
  frag.appendChild(label);
  return frag;
}

function renderAddNodeLevelGrid() {
  addNodeLevelGrid.innerHTML = '';
  levels.forEach(l => {
    const btn = document.createElement('button');
    btn.className = 'merge-level-toggle';
    btn.dataset.level = l.level;
    btn.dataset.active = l.level === addNodeLevel ? '1' : '0';
    btn.appendChild(buildSwatchLabel(l));
    btn.addEventListener('click', () => {
      addNodeLevel = l.level;
      addNodeLevelGrid.querySelectorAll('.merge-level-toggle').forEach(b => {
        b.dataset.active = (Number(b.dataset.level) === addNodeLevel) ? '1' : '0';
      });
    });
    addNodeLevelGrid.appendChild(btn);
  });
}

function renderMergeLevelGrid() {
  mergeLevelGrid.innerHTML = '';
  levels.forEach(l => {
    const btn = document.createElement('button');
    btn.className = 'merge-level-toggle';
    btn.dataset.level = l.level;
    btn.dataset.active = '0';
    btn.appendChild(buildSwatchLabel(l));
    btn.addEventListener('click', () => setMergeLevelPicker(l.level));
    mergeLevelGrid.appendChild(btn);
  });
}

function renderDetailLevelGrid() {
  detailLevelGrid.innerHTML = '';
  const n = selected ? byId.get(selected) : null;
  levels.forEach(l => {
    const btn = document.createElement('button');
    btn.className = 'detail-level-toggle';
    btn.dataset.level = l.level;
    btn.dataset.active = (n && n.level === l.level) ? '1' : '0';
    btn.appendChild(buildSwatchLabel(l));
    btn.addEventListener('click', () => {
      if (selected) changeNodeLevel(selected, l.level);
    });
    detailLevelGrid.appendChild(btn);
  });
}

// repaints every node currently on level `l`, plus that level's swatch in
// every other picker - called on every color-input tick (a live drag), so
// it deliberately does NOT touch the legend's own <input type=color> (that
// would blur/reset the native picker mid-drag) or re-render any grid
function applyLevelColorChange(l) {
  nodeEls.forEach((el, id) => { if (byId.get(id).level === l.level) paintNode(id, l.color); });
  document.querySelectorAll(`.swatch[data-swatch-level="${l.level}"]`).forEach(s => { s.style.background = l.color; });
}

function startLevelRename(l, labelEl) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'level-label-input mini-input';
  input.value = l.label;
  labelEl.replaceWith(input);
  input.focus();
  input.select();
  input.addEventListener('click', (ev) => ev.stopPropagation());
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') input.blur();
    if (ev.key === 'Escape') { input.value = l.label; input.blur(); }
  });
  input.addEventListener('blur', () => {
    const newLabel = input.value.trim() || l.label;
    const oldLabel = l.label;
    if (newLabel !== oldLabel) {
      l.label = newLabel;
      logChange('subsystem-edit', `Renamed subsystem "${oldLabel}" -> "${newLabel}"`);
      pushUndoCheckpoint(`Renamed subsystem "${oldLabel}" -> "${newLabel}"`);
    }
    renderAllLevelGrids();
  });
}

function addLevel() {
  const palette = ['#3987e5', '#2f9e6b', '#c98a2c', '#b24f4f', '#7d5bb5', '#1f9aa3', '#c2588a', '#6b7d3d'];
  levelIdSeq += 1;
  const l = { level: levelIdSeq, key: `subsystem-${levelIdSeq}`, label: `Subsystem ${levelIdSeq}`, color: palette[levels.length % palette.length] };
  levels.push(l);
  activeLevel[l.level] = true;
  rebuildLevelByNum();
  logChange('subsystem-edit', `Added subsystem "${l.label}"`);
  pushUndoCheckpoint(`Added subsystem "${l.label}"`);
  renderAllLevelGrids();
}

function deleteLevel(levelNum) {
  if (levels.length <= 1) { alert("Can't delete the last remaining subsystem - every variable needs one."); return; }
  const l = levelByNum.get(levelNum);
  if (!l) return;
  const fallback = levels.find(x => x.level !== levelNum);
  if (!confirm(`Delete subsystem "${l.label}"? Any variable on it moves to "${fallback.label}".`)) return;

  let moved = 0;
  liveNodes.forEach(n => {
    if (n.level !== levelNum) return;
    n.level = fallback.level;
    moved++;
    const el = nodeEls.get(n.id);
    if (el) { paintNode(n.id, fallback.color); el.dataset.level = fallback.level; }
    const label = labelEls.get(n.id);
    if (label) label.dataset.level = fallback.level;
  });

  levels = levels.filter(x => x.level !== levelNum);
  delete activeLevel[levelNum];
  rebuildLevelByNum();
  if (addNodeLevel === levelNum) addNodeLevel = fallback.level;
  if (mergeLevel === levelNum) mergeLevel = fallback.level;
  refreshLevelVisibility();

  let msg = `Deleted subsystem "${l.label}"`;
  if (moved) msg += ` - ${moved} variable(s) moved to "${fallback.label}"`;
  logChange('subsystem-edit', msg);
  pushUndoCheckpoint(msg);
  renderAllLevelGrids();
}

function renderLevelLegend() {
  levelGrid.innerHTML = '';
  levels.forEach(l => {
    const row = document.createElement('div');
    row.className = 'level-toggle';
    row.dataset.active = activeLevel[l.level] ? '1' : '0';

    const swatch = document.createElement('input');
    swatch.type = 'color';
    swatch.className = 'swatch level-color-input';
    swatch.value = l.color;
    swatch.title = "Change this subsystem's color";
    swatch.addEventListener('click', (ev) => ev.stopPropagation());
    swatch.addEventListener('input', () => { l.color = swatch.value; applyLevelColorChange(l); });
    swatch.addEventListener('change', () => {
      logChange('subsystem-edit', `Recolored subsystem "${l.label}"`);
      pushUndoCheckpoint(`Recolored subsystem "${l.label}"`);
    });

    const label = document.createElement('span');
    label.className = 'level-label';
    label.textContent = l.label;
    label.title = 'Click to rename this subsystem';
    label.addEventListener('click', (ev) => { ev.stopPropagation(); startLevelRename(l, label); });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'level-delete-btn';
    delBtn.innerHTML = X_ICON_SVG;
    delBtn.title = 'Delete this subsystem';
    delBtn.addEventListener('click', (ev) => { ev.stopPropagation(); deleteLevel(l.level); });

    row.appendChild(swatch);
    row.appendChild(label);
    row.appendChild(delBtn);
    row.addEventListener('click', () => {
      activeLevel[l.level] = !activeLevel[l.level];
      row.dataset.active = activeLevel[l.level] ? '1' : '0';
      refreshLevelVisibility();
    });
    levelGrid.appendChild(row);
  });

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'level-add-btn';
  addBtn.textContent = '+ Add a subsystem';
  addBtn.addEventListener('click', addLevel);
  levelGrid.appendChild(addBtn);
}

function renderAllLevelGrids() {
  renderLevelLegend();
  renderAddNodeLevelGrid();
  renderMergeLevelGrid();
  renderDetailLevelGrid();
}

function refreshLevelVisibility() {
  nodeEls.forEach((el, id) => {
    el.style.display = activeLevel[byId.get(id).level] ? '' : 'none';
  });
  labelLayer.querySelectorAll('.node-label').forEach(t => {
    t.style.display = activeLevel[byId.get(t.dataset.id).level] ? '' : 'none';
  });
  edgeVisuals.forEach(({ el, s, t, fwdLabelEl, revLabelEl }) => {
    const visible = activeLevel[byId.get(s).level] && activeLevel[byId.get(t).level];
    el.style.display = visible ? '' : 'none';
    if (fwdLabelEl) fwdLabelEl.style.display = visible ? '' : 'none';
    if (revLabelEl) revLabelEl.style.display = visible ? '' : 'none';
  });
}

// ---- pan / zoom ----
// the svg has no viewBox on purpose: inside it one unit is one screen pixel,
// so the pan (tx, ty) is in pixels and the pointer maths below is exact
let tx = 0, ty = 0, scale = 1;
const MIN_SCALE = 0.1, MAX_SCALE = 4.5;
const MAX_FIT_SCALE = 1.5; // a handful of variables shouldn't fill the screen
let fitWhenSettled = false; // an upload without positions is still finding them - fit once it has

function applyTransform() {
  viewport.setAttribute('transform', `translate(${tx},${ty}) scale(${scale})`);
}

// centers the diagram and zooms so all of its variables are in view
function fitToStage() {
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return; // not on screen
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  liveNodes.forEach(n => {
    x0 = Math.min(x0, n.x - n.hw); x1 = Math.max(x1, n.x + n.hw);
    y0 = Math.min(y0, n.y - n.hh); y1 = Math.max(y1, n.y + n.hh);
  });
  if (!liveNodes.length) { x0 = 0; y0 = 0; x1 = DATA.canvas.w; y1 = DATA.canvas.h; } // blank: just center the drawing area
  // clear of the title above and the zoom buttons on the right
  const side = Math.min(64, rect.width * 0.1), top = Math.min(80, rect.height * 0.15), bottom = Math.min(48, rect.height * 0.1);
  const fit = Math.min((rect.width - 2 * side) / (x1 - x0), (rect.height - top - bottom) / (y1 - y0));
  scale = liveNodes.length ? Math.max(MIN_SCALE, Math.min(MAX_FIT_SCALE, fit)) : 1;
  tx = rect.width / 2 - (x0 + x1) / 2 * scale;
  ty = (top + rect.height - bottom) / 2 - (y0 + y1) / 2 * scale;
  applyTransform();
}

let dragging = false, dragStart = null;
stage.addEventListener('pointerdown', (e) => {
  dragging = true;
  stage.classList.add('grabbing');
  dragStart = { x: e.clientX - tx, y: e.clientY - ty };
});
window.addEventListener('pointerup', () => { dragging = false; stage.classList.remove('grabbing'); });
window.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  tx = e.clientX - dragStart.x;
  ty = e.clientY - dragStart.y;
  applyTransform();
});
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect = stage.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const worldX = (mx - tx) / scale, worldY = (my - ty) / scale;
  const factor = Math.exp(-e.deltaY * 0.0016);
  scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * factor));
  tx = mx - worldX * scale;
  ty = my - worldY * scale;
  applyTransform();
}, { passive: false });

document.getElementById('zoom-in').addEventListener('click', () => zoomBy(1.25));
document.getElementById('zoom-out').addEventListener('click', () => zoomBy(0.8));
document.getElementById('zoom-reset').addEventListener('click', fitToStage);
function zoomBy(f) {
  const rect = stage.getBoundingClientRect();
  const mx = rect.width / 2, my = rect.height / 2;
  const worldX = (mx - tx) / scale, worldY = (my - ty) / scale;
  scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * f));
  tx = mx - worldX * scale;
  ty = my - worldY * scale;
  applyTransform();
}

// a resized window keeps the zoom, and whatever was in the middle in the middle
let stageSize = stage.getBoundingClientRect();
window.addEventListener('resize', () => {
  const old = stageSize;
  stageSize = stage.getBoundingClientRect();
  if (!old.width || !old.height) { fitToStage(); return; }
  tx += (stageSize.width - old.width) / 2;
  ty += (stageSize.height - old.height) / 2;
  applyTransform();
});
// taking hold of the view or a variable calls off a pending automatic fit
['pointerdown', 'wheel'].forEach(t => stage.addEventListener(t, () => { fitWhenSettled = false; }, { capture: true, passive: true }));
fitToStage();

// ---- drag nodes, with a light force simulation so neighbors follow and
// strangers get pushed out of the way (repulsion + edge springs), the way
// force-directed graph tools (D3-force and friends) normally behave. No
// anchor pulling nodes back to their original spot - deceleration alone
// settles it, so you can drag a whole cluster out and it stays put. ----
const REPEL_DIST = 210;   // nodes closer than this actively push apart
const REPEL_K = 2600;
const SPRING_LEN = 145;   // edges relax toward this length
const SPRING_K = 0.02;
const DAMPING = 0.80;
const MAX_STEP = 30;      // per-frame speed cap, keeps it from ever exploding
const REST_SPEED = 0.05;  // below this, a node counts as stopped
const MAX_SETTLE_FRAMES = 400; // safety cap so it can't idle forever

let dragNode = null;
let dragEdge = null;
let edgeJustDragged = false; // the click that follows a bend isn't a click on the link
const MAX_BEND = 220; // px - keeps a dragged edge from bowing into an absurd loop
let simRunning = false;
let settleFrames = 0;

// a screen position in diagram coordinates (the ones node positions use),
// via the viewport group's own screen transform
function clientToWorld(clientX, clientY) {
  const pt = svg.createSVGPoint();
  pt.x = clientX; pt.y = clientY;
  const p = pt.matrixTransform(viewport.getScreenCTM().inverse());
  return { x: p.x, y: p.y };
}

function applyPositions() {
  liveNodes.forEach(positionNodeEls);
  redrawEdgeGeometry();
}

function simTick() {
  const draggedId = dragNode ? dragNode.id : null;
  liveNodes.forEach(a => {
    if (a.id === draggedId) return; // pinned to the pointer directly, not physics
    // free-arrange mode suspends the simulation entirely - only the node
    // you're actually holding moves, nothing else follows or gets pushed
    // aside. An individually pinned node stays fixed the same way even
    // outside free-arrange mode.
    if (freeMode || a.pinned) return;

    let fx = 0, fy = 0;
    liveNodes.forEach(b => {
      if (a === b) return;
      const dx = a.x - b.x, dy = a.y - b.y;
      const d = Math.hypot(dx, dy) || 0.01;
      if (d < REPEL_DIST) {
        const f = REPEL_K / (d * d);
        fx += (dx / d) * f;
        fy += (dy / d) * f;
      }
    });

    neighborIds.get(a.id).forEach(nbId => {
      const b = byId.get(nbId);
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 0.01;
      const f = (d - SPRING_LEN) * SPRING_K;
      fx += (dx / d) * f;
      fy += (dy / d) * f;
    });

    a.vx = (a.vx + fx) * DAMPING;
    a.vy = (a.vy + fy) * DAMPING;
    const speed = Math.hypot(a.vx, a.vy);
    if (speed > MAX_STEP) {
      a.vx = (a.vx / speed) * MAX_STEP;
      a.vy = (a.vy / speed) * MAX_STEP;
    }
    a.x += a.vx;
    a.y += a.vy;
  });

  applyPositions();

  if (dragNode) {
    requestAnimationFrame(simTick);
    return;
  }

  settleFrames++;
  const stillMoving = liveNodes.some(n => Math.hypot(n.vx, n.vy) > REST_SPEED);
  if (stillMoving && settleFrames < MAX_SETTLE_FRAMES) {
    requestAnimationFrame(simTick);
  } else {
    simRunning = false;
    if (fitWhenSettled) { fitWhenSettled = false; fitToStage(); }
  }
}

function startSim() {
  if (!simRunning) {
    simRunning = true;
    requestAnimationFrame(simTick);
  }
}

function startNodeDrag(ev, n) {
  ev.stopPropagation();
  if (ev.button !== undefined && ev.button !== 0) return;
  if (dragEdge) return; // an edge drag already owns this pointer gesture
  if (linkMode || ev.shiftKey) { startLinkDraw(ev, n); return; } // draw a link instead of moving the node
  const el = nodeEls.get(n.id);
  el.setPointerCapture(ev.pointerId);
  el.classList.add('dragging');
  const w = clientToWorld(ev.clientX, ev.clientY);
  // remember the offset between the grab point and the node's center, so
  // grabbing off-center doesn't snap the node to the cursor on the first move
  dragNode = { id: n.id, pointerId: ev.pointerId, offX: w.x - n.x, offY: w.y - n.y, moved: false };
  n.vx = 0;
  n.vy = 0;
  settleFrames = 0;
  startSim();
}

window.addEventListener('pointermove', (ev) => {
  if (!dragNode || ev.pointerId !== dragNode.pointerId) return;
  dragNode.moved = true;
  const n = byId.get(dragNode.id);
  const w = clientToWorld(ev.clientX, ev.clientY);
  n.x = w.x - dragNode.offX;
  n.y = w.y - dragNode.offY;
  if (!simRunning) applyPositions();
});

window.addEventListener('pointerup', (ev) => {
  if (!dragNode || ev.pointerId !== dragNode.pointerId) return;
  nodeEls.get(dragNode.id).classList.remove('dragging');
  suppressClick = dragNode.moved;
  // entering free-arrange mode already pins every existing node (see
  // setFreeMode()) - this only matters for a node created *during* free
  // mode (add/merge), which missed that sweep: dragging it pins it too, and
  // into the same auto-pinned set, so it's released the same way as every
  // other node once free mode is turned back off
  if (freeMode && dragNode.moved) {
    setPinned(dragNode.id, true);
    freeModeAutoPinned.add(dragNode.id);
  }
  dragNode = null;
  settleFrames = 0;
});

// ---- draw a link by dragging from one node (the cause) to another (the
// effect) - in "Draw links" mode, or with Shift held in any mode. A dashed
// arrow follows the pointer and snaps to the box under it; releasing there
// adds the link exactly like the detail panel's "+ Add an effect" does
// (change log, undo, comment prompt). Releasing anywhere else does nothing. ----
function setLinkMode(on) {
  if (on) {
    if (mergeMode) setMergeMode(false);
    if (loopMode) setLoopMode(false);
    if (addNodeMode) setAddNodeMode(false);
  }
  linkMode = on;
  document.getElementById('link-toggle').dataset.active = on ? '1' : '0';
  document.getElementById('link-hint').style.display = on ? '' : 'none';
  stage.classList.toggle('link-mode', on);
}
document.getElementById('link-toggle').addEventListener('click', () => setLinkMode(!linkMode));

// the topmost visible node box under a diagram-space point, if any
function nodeAtWorld(w) {
  for (let i = liveNodes.length - 1; i >= 0; i--) {
    const n = liveNodes[i];
    if (activeLevel[n.level] === false) continue; // hidden by the subsystem filter
    if (Math.abs(w.x - n.x) <= n.hw && Math.abs(w.y - n.y) <= n.hh) return n;
  }
  return null;
}

function startLinkDraw(ev, n) {
  nodeEls.get(n.id).setPointerCapture(ev.pointerId);
  drawLink = { from: n.id, pointerId: ev.pointerId, target: null, moved: false };
  updateLinkDraft(clientToWorld(ev.clientX, ev.clientY));
}

function setLinkTarget(id) {
  if (drawLink.target === id) return;
  const prev = drawLink.target && nodeEls.get(drawLink.target);
  if (prev) prev.classList.remove('link-target');
  drawLink.target = id;
  if (id) nodeEls.get(id).classList.add('link-target');
}

function updateLinkDraft(w) {
  const a = byId.get(drawLink.from);
  const over = nodeAtWorld(w);
  setLinkTarget(over && over.id !== a.id ? over.id : null);
  const b = drawLink.target ? byId.get(drawLink.target) : null;
  const end = b || w;
  const dx = end.x - a.x, dy = end.y - a.y, d = Math.hypot(dx, dy);
  // nothing to draw while the pointer is still inside the source box
  if (d < 1 || (!b && Math.abs(dx) <= a.hw && Math.abs(dy) <= a.hh)) { linkDraftEl.style.display = 'none'; return; }
  const ux = dx / d, uy = dy / d;
  const startPad = boxPad(a, ux, uy) + 2, endPad = b ? boxPad(b, ux, uy) + 3 : 0;
  linkDraftEl.setAttribute('x1', a.x + ux * startPad);
  linkDraftEl.setAttribute('y1', a.y + uy * startPad);
  linkDraftEl.setAttribute('x2', end.x - ux * endPad);
  linkDraftEl.setAttribute('y2', end.y - uy * endPad);
  linkDraftEl.style.display = '';
}

function endLinkDraw(commit) {
  const { from, target, moved } = drawLink;
  setLinkTarget(null);
  linkDraftEl.style.display = 'none';
  drawLink = null;
  suppressClick = moved; // a drag isn't also a click on the source node
  if (!commit || !target) return;
  if (edgeEls.some(e => e.s === from && e.t === target)) {
    showImportStatus(`"${from}" -> "${target}" already exists.`);
    return;
  }
  if (!addEdge(from, target)) return;
  logChange('add-edge', `Added link "${from}" -> "${target}"`);
  pushUndoCheckpoint(`Added link "${from}" -> "${target}"`);
  refreshNodeVisual(from);
  refreshNodeVisual(target);
  rebuildEdgeVisuals();
  updateStats();
  if (selected) selectNode(selected); // keep the detail panel's cause/effect lists current
  showImportStatus(`Added link "${from}" -> "${target}". Click its badge to set + or -.`);
}

window.addEventListener('pointermove', (ev) => {
  if (!drawLink || ev.pointerId !== drawLink.pointerId) return;
  drawLink.moved = true;
  updateLinkDraft(clientToWorld(ev.clientX, ev.clientY));
});
window.addEventListener('pointerup', (ev) => {
  if (drawLink && ev.pointerId === drawLink.pointerId) endLinkDraw(true);
});
window.addEventListener('pointercancel', (ev) => {
  if (drawLink && ev.pointerId === drawLink.pointerId) endLinkDraw(false);
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drawLink) endLinkDraw(false);
});

// ---- drag an edge to bend it - grabbing anywhere along its (wide,
// invisible .edge-hit) length and moving the pointer bows the curve toward
// it, same "grab it, it stays exactly where you leave it" feel as dragging
// a node, but with no physics involved: nothing else reacts. The bend is a
// single signed perpendicular offset from the straight line between the
// two nodes (same convention edgeGeometry()'s auto-bow already uses), so
// it stays sensible even if a node is moved afterward. Stored on the
// logical edge(s) - both directions of a bidirectional pair, kept in sync
// - so it survives a rebuild (merge/restore/import) the same way polarity
// does, not just on the transient visual entry. ----
function startEdgeDrag(ev, entry) {
  ev.stopPropagation();
  if (ev.button !== undefined && ev.button !== 0) return;
  if (dragNode) return; // a node drag already owns this pointer gesture
  entry.hitEl.setPointerCapture(ev.pointerId);
  entry.hitEl.classList.add('dragging');
  // where along the curve it was grabbed: pulling the control point by d moves
  // the curve there by 2t(1-t)d, so the pull is scaled up by that to keep the
  // grabbed point under the pointer (limited near the ends, which barely move)
  const geo = geometryOf(entry);
  const w = clientToWorld(ev.clientX, ev.clientY);
  let t = 0.5, nearest = Infinity;
  for (let i = 0; i <= 50; i++) {
    const p = pointAtT(geo, i / 50), d = Math.hypot(p.x - w.x, p.y - w.y);
    if (d < nearest) { nearest = d; t = i / 50; }
  }
  dragEdge = {
    entry, pointerId: ev.pointerId, moved: false,
    downX: ev.clientX, downY: ev.clientY,
    startBend: bowOf(entry),
    gain: 1 / Math.max(2 * t * (1 - t), 0.2),
    grab: null, // diagram position the pull is measured from, set once the drag really starts
  };
}

const EDGE_DRAG_THRESHOLD = 3; // px - a click that wobbles a little isn't a bend

window.addEventListener('pointermove', (ev) => {
  if (!dragEdge || ev.pointerId !== dragEdge.pointerId) return;
  if (!dragEdge.moved) {
    if (Math.hypot(ev.clientX - dragEdge.downX, ev.clientY - dragEdge.downY) < EDGE_DRAG_THRESHOLD) return;
    dragEdge.moved = true;
    dragEdge.grab = clientToWorld(ev.clientX, ev.clientY); // from here, so crossing the threshold isn't itself a jump
  }
  const { entry, grab } = dragEdge;
  const { a, b } = entry;
  const dx = b.x - a.x, dy = b.y - a.y;
  const dist = Math.hypot(dx, dy) || 1;
  const nx = -dy / dist, ny = dx / dist; // same unit normal edgeGeometry()'s auto-bow uses
  const w = clientToWorld(ev.clientX, ev.clientY);
  const pull = (w.x - grab.x) * nx + (w.y - grab.y) * ny; // how far it was pulled sideways, not where the pointer is
  const bend = Math.max(-MAX_BEND, Math.min(MAX_BEND, dragEdge.startBend + pull * dragEdge.gain));
  entry.bend = bend;
  const fwd = edgeEls.find(e => e.s === entry.s && e.t === entry.t);
  if (fwd) fwd.bend = bend;
  if (entry.bidir) {
    const rev = edgeEls.find(e => e.s === entry.t && e.t === entry.s);
    if (rev) rev.bend = bend;
  }
  redrawEdgeGeometry();
});

window.addEventListener('pointerup', (ev) => {
  if (!dragEdge || ev.pointerId !== dragEdge.pointerId) return;
  dragEdge.entry.hitEl.classList.remove('dragging');
  edgeJustDragged = dragEdge.moved;
  dragEdge = null;
});

// ---- free-arrange mode: pin nodes so the layout springs leave them alone,
// letting you pull a node (or a whole feedback loop's worth of them) clear
// of the tangle without it drifting back once you let go ----
function togglePin(id) {
  const n = byId.get(id);
  if (!n) return;
  setPinned(id, !n.pinned);
}

function setPinned(id, pinned) {
  const n = byId.get(id);
  if (!n || n.pinned === pinned) return;
  n.pinned = pinned;
  const el = nodeEls.get(id);
  if (el) el.classList.toggle('pinned', pinned);
  if (!pinned) startSim(); // released back into the live layout - let it settle again
}

// independent of the merge/loop/add-node modes - those only change what a
// click does, so picking nodes for a merge never unfreezes the diagram
function setFreeMode(on) {
  freeMode = on;
  document.getElementById('free-toggle').dataset.active = on ? '1' : '0';
  stage.classList.toggle('free-arrange', on);
  if (on) {
    clearSelection();
    // freezes the whole diagram at once - every node not already pinned for
    // some other reason (e.g. a single node pinned by hand) - so nothing
    // drifts while you rearrange things. Only the nodes pinned *by this
    // sweep* get tracked here, so turning the toggle back off releases
    // exactly those and leaves an independently-pinned node alone.
    freeModeAutoPinned.clear();
    liveNodes.forEach(n => {
      if (n.pinned) return;
      n.pinned = true;
      freeModeAutoPinned.add(n.id);
      const el = nodeEls.get(n.id);
      if (el) el.classList.add('pinned');
    });
  } else {
    // turning the toggle back off is what actually resumes the layout
    // springs for everything this session froze - not just a label flip
    let releasedAny = false;
    freeModeAutoPinned.forEach(id => {
      const n = byId.get(id);
      if (!n || !n.pinned) return; // gone, or already released by hand - leave as-is
      n.pinned = false;
      const el = nodeEls.get(id);
      if (el) el.classList.remove('pinned');
      releasedAny = true;
    });
    freeModeAutoPinned.clear();
    if (releasedAny) { startSim(); renderLoopList(); }
  }
}

document.getElementById('free-toggle').addEventListener('click', () => setFreeMode(!freeMode));
// physics off by default: the page opens with every node frozen where the
// layout put it - toggle free-arrange off to let the springs run
setFreeMode(true);

// ---- selection / spotlight ----
// shared dim/undim mechanic behind both single-node selection and
// feedback-loop highlighting: dim everything, then light up a subset of
// nodes/edges in a given tint. litNodeIds stay at full opacity; isEdgeLit(e)
// decides which edges get the tinted "lit" treatment; boldNodeIds get bold
// labels (selectNode bolds only the exact node clicked; a loop bolds all of
// its nodes, since there's no single "selected" one).
function applySpotlight(litNodeIds, isEdgeLit, boldNodeIds, tintColor) {
  svg.style.setProperty('--arrow-lit-color', tintColor);
  nodeEls.forEach((el, nid) => { el.style.opacity = litNodeIds.has(nid) ? '1' : '0.16'; });
  labelLayer.querySelectorAll('.node-label').forEach(t => {
    const on = litNodeIds.has(t.dataset.id);
    t.style.opacity = on ? '1' : '0.12';
    t.style.fontWeight = boldNodeIds.has(t.dataset.id) ? '700' : '400';
  });
  edgeVisuals.forEach((entry) => {
    const { el, bidir, fwdLabelEl, revLabelEl } = entry;
    const touches = isEdgeLit(entry);
    const op = touches ? '1' : '0.07';
    el.style.opacity = op;
    if (fwdLabelEl) fwdLabelEl.style.opacity = op;
    if (revLabelEl) revLabelEl.style.opacity = op;
    const marker = touches ? 'url(#arrow-lit)' : 'url(#arrow)';
    el.setAttribute('marker-end', marker);
    if (bidir) el.setAttribute('marker-start', marker); // double-headed edges light up on both ends together
    if (touches) {
      el.style.stroke = tintColor;
      el.style.strokeWidth = '1.8';
    } else {
      el.style.stroke = '';
      el.style.strokeWidth = '';
    }
  });
}

function resetSpotlightVisuals() {
  svg.style.removeProperty('--arrow-lit-color');
  nodeEls.forEach(el => { el.style.opacity = ''; });
  labelLayer.querySelectorAll('.node-label').forEach(t => { t.style.opacity = ''; t.style.fontWeight = ''; });
  edgeVisuals.forEach((entry) => {
    const { el, bidir, fwdLabelEl, revLabelEl } = entry;
    if (entry.stripeEls) { entry.stripeEls.forEach(s => s.remove()); entry.stripeEls = null; } // leftover multi-loop stripes from applySelectedLoopsTint()/applyAllLoopsTint()
    el.style.opacity = '';
    if (fwdLabelEl) fwdLabelEl.style.opacity = '';
    if (revLabelEl) revLabelEl.style.opacity = '';
    el.setAttribute('marker-end', 'url(#arrow)');
    if (bidir) el.setAttribute('marker-start', 'url(#arrow)');
    el.style.stroke = '';
    el.style.strokeWidth = '';
  });
  // "show all loops" is a persistent view mode, not a transient spotlight -
  // a plain deselect click (clearSelection/clearLoopHighlight, both of
  // which reset through here) shouldn't dismiss it, so reassert it
  if (showAllLoops) applyAllLoopsTint();
}

function clearSelection() {
  selected = null;
  selectedLink = null;
  updateLinkBar();
  resetSpotlightVisuals();
  document.getElementById('detail').classList.remove('open');
}

// the arrow standing for the selected link (a two-way arrow stands for two)
function selectedLinkVisual() {
  const { s, t } = selectedLink;
  return edgeVisuals.find(e => (e.s === s && e.t === t) || (e.bidir && e.s === t && e.t === s));
}

function spotlightSelectedLink() {
  const entry = selectedLinkVisual();
  if (!entry) { clearSelection(); return; } // it's gone
  applySpotlight(new Set([entry.s, entry.t]), (e) => e === entry, new Set(), 'var(--spotlight)');
  entry.el.style.strokeWidth = '2.4';
  updateLinkBar();
}

// the line-style buttons, shown while a link is selected
function updateLinkBar() {
  const bar = document.getElementById('link-bar');
  const entry = selectedLink && selectedLinkVisual();
  bar.style.display = entry ? '' : 'none';
  if (!entry) return;
  document.getElementById('link-bar-name').textContent = `${entry.s} ${entry.bidir ? '<->' : '->'} ${entry.t}`;
  bar.querySelectorAll('[data-link-style]').forEach(b => {
    b.dataset.active = b.dataset.linkStyle === (entry.style || 'solid') ? '1' : '0';
  });
  const splitBtn = document.getElementById('link-split');
  splitBtn.style.display = entry.bidir || entry.split ? '' : 'none'; // only if there is a link each way
  splitBtn.textContent = entry.split ? 'Join into one arrow' : 'Split into two arrows';
  splitBtn.title = entry.split
    ? 'Draw both links as one two-way arrow again, with the line style of this one'
    : 'Draw a separate arrow for each direction, so each can have its own line, be bent, and be deleted on its own';
}

// splits a two-way arrow into one arrow per link, or joins the two again.
// Bends are dropped either way: they were made for the other shape.
function toggleSplit() {
  const entry = selectedLinkVisual();
  if (!entry || !(entry.bidir || entry.split)) return;
  const { s, t, split, style } = entry;
  edgeEls.filter(e => (e.s === s && e.t === t) || (e.s === t && e.t === s)).forEach(e => {
    e.split = !split;
    e.bend = null;
    e.style = style; // on joining, the two may have differed
  });
  rebuildEdgeVisuals();
  const msg = split ? `Joined the two arrows between "${s}" and "${t}" into one` : `Split the arrow between "${s}" and "${t}" into two`;
  logChange('link-style', msg);
  pushUndoCheckpoint(msg);
}
document.getElementById('link-split').addEventListener('click', toggleSplit);

// changes the selected link's line; a two-way arrow is drawn as one, so both
// its links get the style
function setLinkStyle(style) {
  const entry = selectedLinkVisual();
  if (!entry || (entry.style || 'solid') === style) return;
  const { s, t, bidir } = entry;
  edgeEls.filter(e => (e.s === s && e.t === t) || (bidir && e.s === t && e.t === s))
    .forEach(e => { e.style = isLinkStyle(style) ? style : null; });
  rebuildEdgeVisuals();
  const msg = `Changed the line of "${s}" ${bidir ? '<->' : '->'} "${t}" to ${LINK_STYLES[style]}`;
  logChange('link-style', msg);
  pushUndoCheckpoint(msg);
}
// the bar sits on the canvas, but using it isn't a pan or a click on empty canvas
['pointerdown', 'click'].forEach(t => document.getElementById('link-bar').addEventListener(t, (ev) => ev.stopPropagation()));
document.querySelectorAll('[data-link-style]').forEach(b => b.addEventListener('click', () => setLinkStyle(b.dataset.linkStyle)));

function onEdgeClick(ev, entry) {
  if (edgeJustDragged) { edgeJustDragged = false; ev.stopPropagation(); return; } // that was a bend
  if (mergeMode || loopMode) return; // clicks are for picking variables there
  ev.stopPropagation();
  clearSelection();
  clearLoopHighlight();
  if (showAllLoops) setShowAllLoops(false);
  selectedLink = { s: entry.s, t: entry.t };
  spotlightSelectedLink();
  const what = entry.bidir ? `both links between "${entry.s}" and "${entry.t}"` : `link "${entry.s}" -> "${entry.t}"`;
  showImportStatus(`Selected ${what}. Press Delete or Backspace to remove ${entry.bidir ? 'them' : 'it'}.`);
}

// removes the link selected on the canvas; a two-way arrow is both its links
function deleteSelectedLink() {
  const entry = selectedLinkVisual();
  if (!entry) return;
  const { s, t, bidir } = entry;
  clearSelection();
  edgeEls.filter(e => (e.s === s && e.t === t) || (bidir && e.s === t && e.t === s)).forEach(removeEdge);
  const msg = bidir ? `Removed both links between "${s}" and "${t}"` : `Removed link "${s}" -> "${t}"`;
  logChange('remove-edge', msg);
  pruneInvalidLoops();
  pushUndoCheckpoint(msg);
  refreshNodeVisual(s);
  refreshNodeVisual(t);
  rebuildEdgeVisuals();
  updateStats();
  showImportStatus(`${msg}. Undo brings ${bidir ? 'them' : 'it'} back.`);
}

// Delete / Backspace removes whatever is selected on the canvas
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Delete' && e.key !== 'Backspace') return;
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
  if (dragNode || dragEdge || drawLink) return;
  const focus = document.activeElement;
  if (focus && (/^(INPUT|TEXTAREA|SELECT)$/.test(focus.tagName) || focus.isContentEditable)) return; // typing
  if ([...document.querySelectorAll('.export-modal')].some(m => m.style.display !== 'none')) return; // a dialog is open
  const shown = (id) => byId.has(id) && activeLevel[byId.get(id).level] !== false; // not hidden by the subsystem filter
  if (selected && shown(selected)) {
    e.preventDefault();
    const name = selected;
    removeNode(name);
    showImportStatus(`Deleted "${name}". Undo brings it back.`);
  } else if (selectedLink && shown(selectedLink.s) && shown(selectedLink.t)) {
    e.preventDefault();
    deleteSelectedLink();
  }
});

function selectNode(id) {
  const n = byId.get(id);
  if (!n) return;
  clearLoopHighlight(); // the spotlight mechanisms never run at once
  if (showAllLoops) setShowAllLoops(false);
  selected = id;
  selectedLink = null;
  updateLinkBar();

  const related = new Set([id, ...n.in, ...n.out]);
  applySpotlight(related, (e) => e.s === id || e.t === id, new Set([id]), 'var(--spotlight)');

  renderDetailLevelGrid();

  document.getElementById('detail-name').textContent = n.id;
  fillList('detail-in', n.in, id, 'in');
  fillList('detail-out', n.out, id, 'out');
  document.getElementById('detail').classList.add('open');
}

// clicking a loop in the right-hand list toggles it into/out of the set of
// currently-highlighted loops (checkbox-like - any number can be on at
// once), spotlighting the union of their nodes and each loop's own
// consecutive-pair links, each tinted in its own color (an edge shared by
// 2+ highlighted loops gets the same dashed multi-color stripe treatment
// as "show all loops", via paintEdgeStripes())
function toggleLoopHighlight(id) {
  const loop = loops.find(l => l.id === id);
  if (!loop) return;
  clearSelection(); // the spotlight mechanisms never run at once
  if (showAllLoops) setShowAllLoops(false);
  if (highlightedLoopIds.has(id)) highlightedLoopIds.delete(id);
  else highlightedLoopIds.add(id);
  applySelectedLoopsTint();

  document.querySelectorAll('.loop-row').forEach(r => {
    r.classList.toggle('is-active', highlightedLoopIds.has(r.dataset.loopId));
  });
}

// the lit arrowhead marker for a loop color: a palette color ('var(--loop-N)')
// has its own marker in the page (#arrow-lit-N); a custom '#rrggbb' gets one
// made on first use and reused after that
function litMarkerFor(color) {
  const m = /--loop-(\d+)/.exec(color);
  if (m) return `url(#arrow-lit-${m[1]})`;
  const id = 'arrow-lit-c' + color.slice(1).toLowerCase();
  if (!document.getElementById(id)) svg.querySelector('defs').appendChild(makeArrowMarker(id, color));
  return `url(#${id})`;
}

function applySelectedLoopsTint() {
  if (highlightedLoopIds.size === 0) { resetSpotlightVisuals(); return; }
  const selectedLoops = loops.filter(l => highlightedLoopIds.has(l.id));
  const nodeSet = new Set();
  selectedLoops.forEach(l => l.nodes.forEach(id => nodeSet.add(id)));

  nodeEls.forEach((el, nid) => { el.style.opacity = nodeSet.has(nid) ? '1' : '0.16'; });
  labelLayer.querySelectorAll('.node-label').forEach(t => {
    const on = nodeSet.has(t.dataset.id);
    t.style.opacity = on ? '1' : '0.12';
    t.style.fontWeight = on ? '700' : '400';
  });

  edgeVisuals.forEach(entry => {
    const colors = loopColorsForEdge(entry, selectedLoops);
    paintEdgeStripes(entry, colors);
    const op = colors.length ? '1' : '0.07';
    entry.el.style.opacity = op;
    if (entry.fwdLabelEl) entry.fwdLabelEl.style.opacity = op;
    if (entry.revLabelEl) entry.revLabelEl.style.opacity = op;
    if (colors.length === 1) {
      entry.el.style.stroke = colors[0];
      entry.el.style.strokeWidth = '1.8';
      const marker = litMarkerFor(colors[0]);
      entry.el.setAttribute('marker-end', marker);
      if (entry.bidir) entry.el.setAttribute('marker-start', marker);
    } else {
      // 0 owners (dimmed) or 2+ owners (base stays neutral, stripes carry the color) - either way, no single tint color applies to the base path
      entry.el.style.stroke = '';
      entry.el.style.strokeWidth = '';
      entry.el.setAttribute('marker-end', 'url(#arrow)');
      if (entry.bidir) entry.el.setAttribute('marker-start', 'url(#arrow)');
    }
  });
}

function clearLoopHighlight() {
  highlightedLoopIds.clear();
  resetSpotlightVisuals();
  document.querySelectorAll('.loop-row.is-active').forEach(r => r.classList.remove('is-active'));
}

// ---- "show all loops": tints every edge that belongs to a saved loop with
// that loop's color, all at once - unlike toggleLoopHighlight(), which only
// ever dims/spotlights the loops explicitly picked in the sidebar. An edge
// shared by 2+ saved loops cycles through all of their colors as a dashed
// stripe (see STRIPE_DASH below) rather than picking one or hiding the
// overlap - which loops share a link is exactly the kind of thing this view
// exists to surface. Mutually exclusive with node selection and loop
// highlighting (both turn this off - see selectNode()/toggleLoopHighlight()
// above); merge/loop-pick/free-arrange/add-node modes are untouched by it,
// since none of them share this visual channel. ----

// true if this edge's endpoints are a consecutive pair in loop's cycle,
// checked both orderings for a collapsed bidirectional edge - same
// reasoning as applySelectedLoopsTint()'s per-edge color lookup
function edgeInLoop(loop, entry) {
  for (let i = 0; i < loop.nodes.length; i++) {
    const a = loop.nodes[i], b = loop.nodes[(i + 1) % loop.nodes.length];
    if ((entry.s === a && entry.t === b) || (entry.bidir && entry.t === a && entry.s === b)) return true;
  }
  return false;
}

// every loop in loopSubset (default: every saved loop) this edge belongs
// to, in that subset's order (possibly empty, possibly more than one - a
// shared link is common in a real CLD). Callers pass a narrower subset to
// restrict to just the loops currently highlighted/being exported.
function loopColorsForEdge(entry, loopSubset = loops) {
  return loopSubset.filter(loop => edgeInLoop(loop, entry)).map(loop => loop.color);
}

// shared by the live "show all loops"/multi-loop-highlight overlays and the
// PNG-export mirror of them: a stripe cycle's dash length in px, and the
// dasharray/dashoffset for the i-th of n colors sharing one edge, so a run
// of them interleaves into a single repeating multi-color stripe along the
// same path geometry instead of n solid lines stacked on top of each other.
const STRIPE_DASH = 7;
function stripeDashArray(n) {
  return `${STRIPE_DASH} ${STRIPE_DASH * (n - 1)}`;
}
function stripeDashOffset(i) {
  return String(i * STRIPE_DASH);
}

// paints (or clears) entry's dashed multi-color stripe overlay for a
// 2+-owner edge - shared by applyAllLoopsTint() and applySelectedLoopsTint()
// so the two overlays can't drift apart. Always clears any prior stripes
// first; rebuilds them only when colors has 2+ entries (a 0- or 1-color
// edge is tinted via its own single stroke instead, by the caller).
function paintEdgeStripes(entry, colors) {
  if (entry.stripeEls) { entry.stripeEls.forEach(el => el.remove()); entry.stripeEls = null; }
  if (colors.length < 2) return;
  // 2+ owners: leave the base path exactly as its plain default (stroke
  // untouched by the caller) so its arrowhead marker keeps painting
  // normally - SVG markers aren't guaranteed to render on an unstroked
  // path - and layer n dashed, offset stripes on top of the same geometry,
  // no markers on them, so together they cover the line in a repeating
  // color cycle.
  const d = entry.el.getAttribute('d');
  entry.stripeEls = colors.map((color, i) => {
    const stripe = document.createElementNS(svgNS, 'path');
    stripe.setAttribute('class', 'edge-path edge-stripe');
    stripe.setAttribute('d', d);
    stripe.setAttribute('fill', 'none');
    stripe.style.stroke = color;
    stripe.style.strokeWidth = '2.2';
    stripe.setAttribute('stroke-dasharray', stripeDashArray(colors.length));
    stripe.setAttribute('stroke-dashoffset', stripeDashOffset(i));
    entry.el.insertAdjacentElement('afterend', stripe);
    return stripe;
  });
}

function applyAllLoopsTint() {
  if (!showAllLoops) { resetSpotlightVisuals(); return; } // that also clears any stripe overlay left over from this or applySelectedLoopsTint()
  // full recompute every call (cheap at this graph's size), same philosophy
  // rebuildEdgeVisuals() already applies to the edge set generally
  edgeVisuals.forEach(entry => {
    const colors = loopColorsForEdge(entry);
    paintEdgeStripes(entry, colors);
    if (colors.length <= 1) {
      const tint = colors[0] || '';
      entry.el.style.stroke = tint;
      entry.el.style.strokeWidth = tint ? '1.8' : '';
      // the arrowhead follows the link's loop color, as when loops are highlighted
      const marker = tint ? litMarkerFor(tint) : 'url(#arrow)';
      entry.el.setAttribute('marker-end', marker);
      if (entry.bidir) entry.el.setAttribute('marker-start', marker);
    } else {
      entry.el.setAttribute('marker-end', 'url(#arrow)'); // shared link: the stripes carry the colors
      if (entry.bidir) entry.el.setAttribute('marker-start', 'url(#arrow)');
    }
  });
}

function setShowAllLoops(on) {
  if (on) {
    clearSelection();     // the spotlight mechanisms never run at once
    clearLoopHighlight();
  }
  showAllLoops = on;
  document.getElementById('all-loops-toggle').dataset.active = on ? '1' : '0';
  applyAllLoopsTint();
}

document.getElementById('all-loops-toggle').addEventListener('click', () => setShowAllLoops(!showAllLoops));

function clearAll() {
  clearSelection();
  clearLoopHighlight();
}

// direction: 'in' means items are causes of otherId (item -> otherId);
// 'out' means items are effects of otherId (otherId -> item) - needed so the
// per-row remove button knows which (source, target) pair to sever
function fillList(elId, items, otherId, direction) {
  const ul = document.getElementById(elId);
  ul.innerHTML = '';
  if (items.length === 0) {
    const li = document.createElement('li');
    li.className = 'detail-empty';
    li.textContent = 'none';
    ul.appendChild(li);
    return;
  }
  items.forEach(item => {
    const li = document.createElement('li');
    li.className = 'edge-row';

    const s = direction === 'in' ? item : otherId;
    const t = direction === 'in' ? otherId : item;
    const entry = edgeEls.find(e => e.s === s && e.t === t);

    const pol = document.createElement('button');
    pol.className = 'edge-polarity-btn';
    const paintPol = () => {
      const p = entry ? entry.polarity : null;
      pol.dataset.polarity = p || '';
      pol.innerHTML = p === '+' ? POLARITY_PLUS_SVG : p === '-' ? POLARITY_MINUS_SVG : POLARITY_UNSET_SVG;
      pol.title = p
        ? `Polarity: ${p === '+' ? 'same direction (+)' : 'opposite direction (-)'} - click to change`
        : 'Polarity not set - click to mark same (+) or opposite (-) direction';
    };
    paintPol();
    pol.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cyclePolarity(s, t);
      paintPol();
    });

    const btn = document.createElement('button');
    btn.className = 'edge-name-btn';
    btn.textContent = item;
    btn.addEventListener('click', () => selectNode(item));

    const rm = document.createElement('button');
    rm.className = 'edge-remove';
    rm.innerHTML = X_ICON_SVG;
    rm.title = 'Remove this link';
    rm.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (entry) {
        removeEdge(entry);
        logChange('remove-edge', `Removed link "${s}" -> "${t}"`);
        pruneInvalidLoops();
        pushUndoCheckpoint(`Removed link "${s}" -> "${t}"`);
      }
      refreshNodeVisual(s);
      refreshNodeVisual(t);
      rebuildEdgeVisuals();
      updateStats();
      selectNode(otherId);
    });

    li.appendChild(pol);
    li.appendChild(btn);
    li.appendChild(rm);
    ul.appendChild(li);
  });
}

// re-derives a node's degree-based size after a manual add/remove-edge
// edit - kept on the data, though the drawn box is now sized by its label
function refreshNodeVisual(id) {
  const n = byId.get(id);
  if (!n) return;
  n.r = computeRadius(n);
}

function wireEdgeAdder(inputId, resultsId, direction) {
  const input = document.getElementById(inputId);
  const results = document.getElementById(resultsId);

  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    results.innerHTML = '';
    if (q.length < 1 || !selected) return;
    const matches = liveNodes
      .filter(n => n.id !== selected && n.id.toLowerCase().includes(q))
      .slice(0, 8);
    matches.forEach(n => {
      const btn = document.createElement('button');
      btn.className = 'result-item';
      btn.textContent = n.id;
      btn.addEventListener('click', () => {
        const s = direction === 'in' ? n.id : selected;
        const t = direction === 'in' ? selected : n.id;
        if (addEdge(s, t)) {
          logChange('add-edge', `Added link "${s}" -> "${t}"`);
          pushUndoCheckpoint(`Added link "${s}" -> "${t}"`);
        }
        refreshNodeVisual(s);
        refreshNodeVisual(t);
        rebuildEdgeVisuals();
        updateStats();
        input.value = '';
        results.innerHTML = '';
        selectNode(selected);
      });
      results.appendChild(btn);
    });
  });
  input.addEventListener('blur', () => {
    setTimeout(() => { results.innerHTML = ''; }, 150);
  });
}
wireEdgeAdder('add-in-input', 'add-in-results', 'in');
wireEdgeAdder('add-out-input', 'add-out-results', 'out');

stage.addEventListener('click', () => clearAll());
// the zoom/export buttons sit on top of the canvas - using them (e.g. exporting
// the selected variable's connections) shouldn't count as a click on empty canvas
document.querySelector('.zoom-controls').addEventListener('click', (e) => e.stopPropagation());
document.getElementById('clear-btn').addEventListener('click', clearSelection);

// ---- rename (implemented as mergeNodes([id], newName, level) - a merge of one) ----
const nameDisplay = document.getElementById('detail-name');
const nameEditInput = document.getElementById('detail-name-input');

document.getElementById('rename-btn').addEventListener('click', () => {
  if (!selected) return;
  nameEditInput.value = selected;
  nameDisplay.style.display = 'none';
  nameEditInput.style.display = '';
  nameEditInput.focus();
  nameEditInput.select();
});

function commitRename() {
  if (nameEditInput.style.display === 'none') return; // not actively editing
  const oldName = selected;
  const newName = nameEditInput.value.trim();
  nameEditInput.style.display = 'none';
  nameDisplay.style.display = '';
  if (newName && newName !== oldName) {
    mergeNodes([oldName], newName, byId.get(oldName).level);
  }
}

nameEditInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { nameEditInput.blur(); }
  if (e.key === 'Escape') { nameEditInput.style.display = 'none'; nameDisplay.style.display = ''; nameEditInput.blur(); }
});
nameEditInput.addEventListener('blur', commitRename);

// ---- export ----
const exportModal = document.getElementById('export-modal');
const exportTextarea = document.getElementById('export-textarea');
const exportCopyBtn = document.getElementById('export-copy');

// ---- save dialog: one Save button, three formats ----
// ---- file names: one base name for everything saved from this diagram -
// the uploaded file's name, else this page's own (a saved web page reopened
// later), else "cld-diagram" - editable in the Save and PNG dialogs ----
let fileBase = (() => {
  try {
    const m = /([^/]+)\.html?$/i.exec(decodeURIComponent(location.pathname));
    // the blank editor itself (CL-DIY.html, or a versioned copy like
    // CL-DIY-1.1.1.html) isn't a diagram's name
    if (m && !/^cl-diy([-_ .]?v?\d+(\.\d+)*)?$/i.test(m[1])) return m[1];
  } catch (e) { /* an odd URL - keep the default */ }
  return 'cld-diagram';
})();
// until a name has been chosen (or came with a file), the title makes a better
// default than "cld-diagram"
function suggestedBase() {
  return fileBase === 'cld-diagram' && diagramTitle ? cleanFileBase(diagramTitle.slice(0, 80)) : fileBase;
}
function cleanFileBase(s) {
  const base = (s || '').trim().replace(/\.(html?|json|xmile|csv|png)$/i, '').replace(/[\\/:*?"<>|]+/g, '-').trim();
  return base || 'cld-diagram';
}

// Saves blob through the browser's own "Save As" dialog (choose the name and
// folder) where the File System Access API exists - Chrome and Edge. Returns
// { status: 'saved', name } | { status: 'cancelled' } | { status: 'unsupported' };
// on 'unsupported' (Safari, Firefox, or a sandboxed frame that refuses it)
// the caller falls back to a plain download under the same name.
async function saveWithPicker(blob, filename, mime) {
  if (typeof window.showSaveFilePicker !== 'function') return { status: 'unsupported' };
  const ext = (/\.[^.]+$/.exec(filename) || [''])[0];
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: filename,
      types: ext ? [{ description: ext.slice(1).toUpperCase() + ' file', accept: { [mime]: [ext] } }] : undefined,
    });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return { status: 'saved', name: handle.name };
  } catch (err) {
    return err && err.name === 'AbortError' ? { status: 'cancelled' } : { status: 'unsupported' };
  }
}

const saveModal = document.getElementById('save-modal');
const saveNameInput = document.getElementById('save-name');
document.getElementById('save-btn').addEventListener('click', () => {
  saveNameInput.value = suggestedBase();
  saveModal.style.display = 'flex';
  saveNameInput.focus();
  saveNameInput.select();
});
// the typed name, remembered for the next save
function takeSaveName() {
  fileBase = cleanFileBase(saveNameInput.value);
  return fileBase;
}
function closeSaveModal() { saveModal.style.display = 'none'; }
document.getElementById('save-close').addEventListener('click', closeSaveModal);
saveModal.addEventListener('click', (e) => { if (e.target === saveModal) closeSaveModal(); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSaveModal(); });
document.getElementById('save-json').addEventListener('click', () => {
  closeSaveModal();
  exportText(JSON.stringify(exportPayload(), null, 2), takeSaveName() + '.json', 'application/json', 'Edited graph JSON');
});
document.getElementById('save-html').addEventListener('click', () => {
  closeSaveModal();
  exportText(buildSavedPage(), takeSaveName() + '.html', 'text/html', 'Web page (save as a .html file)');
});
document.getElementById('save-csv').addEventListener('click', () => {
  closeSaveModal();
  takeSaveName();
  exportChangeLogCsv();
});
document.getElementById('save-xmile').addEventListener('click', () => {
  closeSaveModal();
  exportText(buildXmile(), takeSaveName() + '.xmile', 'application/xml', 'Vensim XMILE');
});

// a copy of this page with the current diagram baked in as its DATA - the
// same shape render.py embeds, so the saved file opens exactly like one
// built with `render.py my-diagram.json out.html`
function buildSavedPage() {
  const data = {
    nodes: liveNodes.map(n => ({
      id: n.id, level: n.level,
      x: Math.round(n.x * 10) / 10, y: Math.round(n.y * 10) / 10,
      r: n.r, in: n.in.slice(), out: n.out.slice(),
    })),
    edges: edgeEls.map(e => ({ s: e.s, t: e.t, polarity: e.polarity || null, bend: e.bend != null ? Math.round(e.bend * 10) / 10 : null, style: e.style, split: e.split })),
    levels: levels.map(l => ({ level: l.level, key: l.key, label: l.label, color: l.color })),
    canvas: DATA.canvas,
    counts: { nodes: liveNodes.length, edges: edgeEls.length },
    ...(({ title, lineNames: names, loops, log }) => ({ title, lineNames: names, loops, log }))(exportPayload()),
    loopsDropped: 0,
  };
  // escape "<" (so a node name holding a closing script tag can't end the
  // script early)
  // and everything non-ASCII, like render.py's json.dumps
  const json = JSON.stringify(data).replace(/[<\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const marker = 'const DATA = ';
  const start = PAGE_SOURCE_AT_LOAD.indexOf(marker);
  const end = PAGE_SOURCE_AT_LOAD.indexOf('\n', start);
  return PAGE_SOURCE_AT_LOAD.slice(0, start) + marker + json + ';' + PAGE_SOURCE_AT_LOAD.slice(end);
}

// Vensim-style XMILE: one <aux> per variable, its causes as
// "A FUNCTION OF(...)" - exactly what parseXmile() below (and sd.py) reads
// back. Positions, polarity, subsystems and loops have no place in it.
function buildXmile() {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Vensim writes spaces as "_" and quotes names with other punctuation
  const vensimName = id => {
    const n = id.replace(/["\\]/g, '').replace(/\s+/g, '_');
    return /^[A-Za-z0-9_]+$/.test(n) ? n : '"' + n + '"';
  };
  const auxes = liveNodes.map(n => {
    const causes = n.in.map(vensimName).join(',');
    return `\t\t\t<aux name="${esc(vensimName(n.id))}">\n\t\t\t\t<eqn>A FUNCTION OF(${esc(causes)})</eqn>\n\t\t\t</aux>`;
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<xmile version="1.0" xmlns="${XMILE_NS}">`,
    '\t<header>',
    '\t\t<vendor>CL-DIY</vendor>',
    '\t\t<product version="1.0">CL-DIY</product>',
    '\t</header>',
    '\t<sim_specs>',
    '\t\t<start>0</start>',
    '\t\t<stop>100</stop>',
    '\t\t<dt>1</dt>',
    '\t</sim_specs>',
    '\t<model>',
    '\t\t<variables>',
    ...auxes,
    '\t\t</variables>',
    '\t</model>',
    '</xmile>',
    '',
  ].join('\n');
}

// the slim, documented JSON export format - also what render.py and the
// upload button read
function exportPayload() {
  return {
    ...(diagramTitle ? { title: diagramTitle } : {}),
    ...(Object.keys(lineNames).length ? { lineNames: { ...lineNames } } : {}),
    nodes: liveNodes.map(n => ({
      id: n.id,
      level: n.level,
      x: Math.round(n.x * 10) / 10,
      y: Math.round(n.y * 10) / 10,
    })),
    edges: edgeEls.map(e => {
      const o = { source: e.s, target: e.t };
      if (e.polarity) o.polarity = e.polarity;
      if (e.bend != null) o.bend = Math.round(e.bend * 10) / 10;
      if (e.style) o.style = e.style;
      if (e.split) o.split = true; // drawn apart from the link the other way, rather than as one two-way arrow
      return o;
    }),
    // the color travels with the loop (a palette 'var(--loop-N)' or a custom '#rrggbb')
    loops: loops.map(l => ({ name: l.name, type: l.type, nodes: l.nodes, color: l.color })),
    levels: levels.map(l => ({ level: l.level, key: l.key, label: l.label, color: l.color })),
    // oldest first; a plain string unless the entry has a comment
    log: changeLog.slice().reverse().map(e => e.comment ? { text: e.text, comment: e.comment } : e.text),
  };
}

// one row per change-log entry, oldest first - for a spreadsheet or a
// methods appendix. Entries replayed from an uploaded file keep their text
// and comment but show as "history", since their original type isn't saved.
// (also offered in the Save dialog)
function exportChangeLogCsv() {
  const cell = v => /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  const rows = [['step', 'type', 'action', 'comment']];
  changeLog.slice().reverse().forEach((e, i) => rows.push([String(i + 1), e.type, e.text, e.comment || '']));
  const csv = rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
  exportText(csv, suggestedBase() + '-change-log.csv', 'text/csv', 'Change log CSV', '\uFEFF'); // BOM so Excel reads it as UTF-8
}
document.getElementById('export-log-btn').addEventListener('click', exportChangeLogCsv);

// best-effort real download of text, plus the guaranteed fallback: the same
// text, pre-selected, in a copyable box. bom (optional) is prepended to the
// downloaded file only, never the copyable text.
async function exportText(text, filename, mime, heading, bom) {
  const blob = new Blob([(bom || '') + text], { type: mime });
  // Chrome/Edge: the real "Save As" dialog, and nothing else to do after it
  const picked = await saveWithPicker(blob, filename, mime);
  if (picked.status === 'saved') {
    if (/\.(html?|json|xmile)$/i.test(picked.name)) fileBase = cleanFileBase(picked.name);
    showImportStatus(`Saved ${picked.name}.`);
    return;
  }
  if (picked.status === 'cancelled') return;
  // artifact pages are sandboxed and the download can be silently blocked,
  // so it's a bonus, never the only path to the data
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    // ignore - the modal below is the guaranteed fallback
  }

  document.getElementById('export-heading').textContent = heading;
  exportTextarea.value = text;
  exportModal.style.display = 'flex';
  exportTextarea.focus();
  exportTextarea.select();
}

exportCopyBtn.addEventListener('click', () => {
  exportTextarea.focus();
  exportTextarea.select();
  const reset = () => { exportCopyBtn.textContent = 'Copy to clipboard'; };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(exportTextarea.value).then(() => {
      exportCopyBtn.textContent = 'Copied!';
      setTimeout(reset, 1500);
    }).catch(() => {
      exportCopyBtn.textContent = 'Selected - press Cmd/Ctrl+C';
      setTimeout(reset, 2500);
    });
  } else {
    exportCopyBtn.textContent = 'Selected - press Cmd/Ctrl+C';
    setTimeout(reset, 2500);
  }
});

document.getElementById('export-close').addEventListener('click', () => {
  exportModal.style.display = 'none';
});
exportModal.addEventListener('click', (e) => {
  if (e.target === exportModal) exportModal.style.display = 'none';
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && exportModal.style.display !== 'none') {
    exportModal.style.display = 'none';
  }
});

// ---- PNG export ----
// Builds a standalone, self-contained <svg> for export: tight-cropped to
// nodeIds' bounding box (+ padding), with every included element's current
// *computed* style baked on as explicit attributes (so it renders correctly
// once fully detached from this page's CSS custom properties/theme), and
// this page's already-embedded @font-face rules inlined (pulled from
// document.styleSheets at runtime, not re-embedded from Python a second
// time) so exported text keeps its real font instead of falling back.
// Both the whole-diagram and single-loop export paths call this one
// function - nodeIds/edgeFilter narrow what's included; tintColor (single
// loop) or tintOverrides (the "show all loops" overlay) color the edges.
function buildExportSvg({ nodeIds, edgeFilter, tintColor, tintOverrides, title }) {
  // cloneWithBakedStyle() below bakes each node/label's *current* computed
  // opacity - if some other loop (or a selected node) is currently
  // spotlighted on the live page, a node this export includes but that
  // spotlight doesn't may be sitting at the live page's dimmed opacity
  // (e.g. 0.16) right now, which would otherwise get baked into this
  // export even though it has nothing to do with what's being exported
  // here. Clear whatever's live, build the export, then restore it exactly
  // - all synchronously, so nothing repaints in between and the user never
  // sees a flash.
  const hadLoopHighlight = highlightedLoopIds.size > 0;
  const hadAllLoopsTint = showAllLoops;
  const hadSelection = selected !== null;
  const hadLink = selectedLink !== null;
  if (hadLoopHighlight || hadAllLoopsTint || hadSelection || hadLink) resetSpotlightVisuals();
  try {
    return buildExportSvgInner({ nodeIds, edgeFilter, tintColor, tintOverrides, title });
  } finally {
    if (hadLoopHighlight) applySelectedLoopsTint();
    else if (hadAllLoopsTint) applyAllLoopsTint();
    else if (hadSelection) selectNode(selected);
    else if (hadLink) spotlightSelectedLink();
  }
}

function buildExportSvgInner({ nodeIds, edgeFilter, tintColor, tintOverrides, title }) {
  const nodeIdSet = new Set(nodeIds);
  const PAD = 36;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  nodeIds.forEach(id => {
    const n = byId.get(id);
    if (!n) return;
    // the label sits inside its box, so the box alone is the full extent
    minX = Math.min(minX, n.x - n.hw);
    minY = Math.min(minY, n.y - n.hh);
    maxX = Math.max(maxX, n.x + n.hw);
    maxY = Math.max(maxY, n.y + n.hh);
  });
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 100; maxY = 100; } // empty-selection guard
  const vb = { x: minX - PAD, y: minY - PAD, w: (maxX - minX) + 2 * PAD, h: (maxY - minY) + 2 * PAD };

  const out = document.createElementNS(svgNS, 'svg');
  out.setAttribute('xmlns', svgNS);
  out.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  out.setAttribute('width', Math.round(vb.w));
  out.setAttribute('height', Math.round(vb.h));

  const styleEl = document.createElementNS(svgNS, 'style');
  let fontCss = '';
  for (const sheet of document.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { continue; } // a cross-origin sheet would throw; none expected in this self-contained page
    for (const rule of rules) {
      if (rule instanceof CSSFontFaceRule) fontCss += rule.cssText + '\n';
    }
  }
  styleEl.textContent = fontCss;
  out.appendChild(styleEl);

  const rootStyle = getComputedStyle(document.documentElement);
  const plainArrowColor = rootStyle.getPropertyValue('--edge').trim();
  const litArrowColor = tintColor ? resolveLoopColor(tintColor) : null;

  const defs = document.createElementNS(svgNS, 'defs');
  defs.appendChild(makeArrowMarker('exp-arrow', plainArrowColor));
  if (litArrowColor) defs.appendChild(makeArrowMarker('exp-arrow-lit', litArrowColor));
  out.appendChild(defs);
  // one arrowhead per loop color used by a multi-loop export, made on demand,
  // so a link tinted in its loop's color also ends in that color
  const exportMarkerFor = (color) => {
    const id = 'exp-arrow-' + color.replace(/[^a-zA-Z0-9]/g, '');
    if (!defs.querySelector('#' + id)) defs.appendChild(makeArrowMarker(id, color));
    return `url(#${id})`;
  };

  const edgeLayerOut = document.createElementNS(svgNS, 'g');
  const polarityLayerOut = document.createElementNS(svgNS, 'g');
  const drawn = []; // the arrows in this image
  edgeVisuals.forEach(entry => {
    if (!nodeIdSet.has(entry.s) || !nodeIdSet.has(entry.t)) return;
    if (edgeFilter && !edgeFilter(entry)) return;
    drawn.push(entry);
    const override = tintOverrides && tintOverrides.get(entry); // undefined, or a non-empty color array
    const clone = entry.el.cloneNode(false);
    // the live edge may currently carry an inline style (from spotlight/
    // tint highlighting, e.g. style="stroke: var(--loop-3)") that cloneNode
    // copies verbatim - an inline style always wins over the presentation
    // attributes set below, and that copied var() reference resolves to
    // nothing once detached from this page, silently blanking the stroke.
    // Drop it so the attributes below are what actually renders.
    clone.removeAttribute('style');
    clone.setAttribute('fill', 'none');
    if (tintColor) {
      clone.setAttribute('stroke', litArrowColor);
      clone.setAttribute('stroke-width', '1.8');
      clone.setAttribute('marker-end', 'url(#exp-arrow-lit)');
      if (entry.bidir) clone.setAttribute('marker-start', 'url(#exp-arrow-lit)');
    } else if (override && override.length === 1) {
      const color = resolveLoopColor(override[0]);
      clone.setAttribute('stroke', color);
      clone.setAttribute('stroke-width', '1.8');
      clone.setAttribute('marker-end', exportMarkerFor(color));
      if (entry.bidir) clone.setAttribute('marker-start', exportMarkerFor(color));
    } else {
      // plain/neutral - either untinted, or (below) the base an edge shared
      // by 2+ loops sits under its own dashed color stripes
      clone.setAttribute('stroke', plainArrowColor);
      clone.setAttribute('stroke-width', '1');
      clone.setAttribute('marker-end', 'url(#exp-arrow)');
      if (entry.bidir) clone.setAttribute('marker-start', 'url(#exp-arrow)');
    }
    edgeLayerOut.appendChild(clone);
    if (override && override.length >= 2) {
      // multi-loop edge: the plain clone above carries the arrowhead(s);
      // layer dashed, offset, colored stripes on top of the same geometry,
      // no markers on them, mirroring applyAllLoopsTint()'s live rendering
      const d = clone.getAttribute('d');
      override.forEach((color, i) => {
        const stripe = document.createElementNS(svgNS, 'path');
        stripe.setAttribute('d', d);
        stripe.setAttribute('fill', 'none');
        stripe.setAttribute('stroke', resolveLoopColor(color));
        stripe.setAttribute('stroke-width', '2.2');
        stripe.setAttribute('stroke-dasharray', stripeDashArray(override.length));
        stripe.setAttribute('stroke-dashoffset', stripeDashOffset(i));
        edgeLayerOut.appendChild(stripe);
      });
    }
    // only assigned polarities make it into an export - the neutral "unset"
    // badge is an on-canvas editing affordance, not part of the diagram -
    // and none at all when the toolbar's +/- toggle is off
    if (exportShowPolarity) {
      [entry.fwdLabelEl, entry.revLabelEl].forEach(labelEl => {
        if (labelEl && labelEl.dataset.polarity) polarityLayerOut.appendChild(cloneWithBakedStyle(labelEl));
      });
    }
  });
  out.appendChild(edgeLayerOut);

  const nodeLayerOut = document.createElementNS(svgNS, 'g');
  const labelLayerOut = document.createElementNS(svgNS, 'g');
  nodeIds.forEach(id => {
    const nEl = nodeEls.get(id), lEl = labelEls.get(id);
    if (nEl) nodeLayerOut.appendChild(cloneWithBakedStyle(nEl));
    if (lEl) {
      const label = cloneWithBakedStyle(lEl);
      if (exportNodeInk !== NODE_INK_DEFAULT) [label, ...label.querySelectorAll('*')].forEach(el => el.style.setProperty('fill', exportNodeInk));
      labelLayerOut.appendChild(label);
    }
  });
  out.appendChild(nodeLayerOut);
  out.appendChild(labelLayerOut);
  out.appendChild(polarityLayerOut);

  if (title && exportShowTitle) appendExportTitle(out, vb, title); // before the legend: may widen the image
  if (exportShowLegend) appendSubsystemLegend(out, vb, nodeIds, stylesInUse(drawn), plainArrowColor);
  return out;
}

// the diagram's title above it, wrapped to the image's width; a narrow diagram
// is widened so a title isn't squeezed into a column of single words
function appendExportTitle(out, vb, title) {
  const FONT_PX = 24, LINE_H = 30, PAD = 36;
  labelMeasureCtx.font = `600 ${FONT_PX}px 'Fraunces', serif`;
  const width = (t) => labelMeasureCtx.measureText(t).width;
  const words = title.split(' ');
  const room = Math.max(vb.w - 2 * PAD, Math.min(width(title), 480), ...words.map(width));
  const grow = room + 2 * PAD - vb.w;
  if (grow > 0) { vb.x -= grow / 2; vb.w += grow; }
  const lines = [];
  words.forEach(w => {
    const last = lines[lines.length - 1];
    if (last !== undefined && width(last + ' ' + w) <= room) lines[lines.length - 1] = last + ' ' + w;
    else lines.push(w);
  });
  const height = lines.length * LINE_H + PAD * 0.6;
  vb.y -= height;
  vb.h += height;
  const g = document.createElementNS(svgNS, 'g');
  lines.forEach((line, i) => {
    const text = document.createElementNS(svgNS, 'text');
    text.setAttribute('x', vb.x + PAD);
    text.setAttribute('y', vb.y + PAD * 0.6 + i * LINE_H + FONT_PX);
    text.setAttribute('fill', exportLegendInk);
    text.setAttribute('font-family', "'Fraunces', serif");
    text.setAttribute('font-size', FONT_PX);
    text.setAttribute('font-weight', 600);
    text.textContent = line;
    g.appendChild(text);
  });
  out.appendChild(g);
  out.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  out.setAttribute('width', Math.round(vb.w));
  out.setAttribute('height', Math.round(vb.h));
}

// the subsystem color key, in rows below the diagram: one swatch + name per
// subsystem that actually appears among nodeIds (a single-loop export only
// lists the colors it uses), then one line + name per line style drawn, if
// not all lines are solid. Grows the export's viewBox to make room.
function appendSubsystemLegend(out, vb, nodeIds, lineStyles, lineColor) {
  const used = new Set(nodeIds.map(id => byId.get(id)).filter(Boolean).map(n => n.level));
  const FONT_PX = 11, SWATCH_W = 14, SWATCH_H = 10, LINE_W = 34, GAP = 6, ITEM_GAP = 22, ROW_H = 22, PAD = 36;
  // subsystems first, then (from a new row) what each line style means
  const groups = [
    levels.filter(l => used.has(l.level)).map(l => ({ label: l.label, color: l.color, w: SWATCH_W })),
    lineStyles.map(style => ({ label: lineName(style), style, w: LINE_W })),
  ].filter(items => items.length);
  if (!groups.length) return;
  labelMeasureCtx.font = `600 ${FONT_PX}px 'Public Sans', sans-serif`;

  const left = vb.x + PAD, maxRight = vb.x + vb.w - PAD;
  const top = vb.y + vb.h; // just below the diagram's own bottom padding
  const g = document.createElementNS(svgNS, 'g');
  const add = (tag, attrs) => {
    const el = document.createElementNS(svgNS, tag);
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    g.appendChild(el);
    return el;
  };
  let row = -1, right = left;
  groups.forEach(items => {
    let x = left;
    row++;
    items.forEach(it => {
      const w = it.w + GAP + labelMeasureCtx.measureText(it.label).width;
      if (x > left && x + w > maxRight) { row++; x = left; }
      const cy = top + row * ROW_H + ROW_H / 2;
      if (it.style) {
        add('path', {
          d: `M${x},${cy} L${x + LINE_W - 2},${cy}`, fill: 'none', stroke: lineColor, 'stroke-width': 1.2,
          'marker-end': 'url(#exp-arrow)', ...(LINK_DASHES[it.style] ? { 'stroke-dasharray': LINK_DASHES[it.style] } : {}),
        });
      } else {
        add('rect', { x, y: cy - SWATCH_H / 2, width: SWATCH_W, height: SWATCH_H, rx: 2.5, fill: it.color });
      }
      add('text', {
        x: x + it.w + GAP, y: cy + FONT_PX * 0.35, fill: exportLegendInk,
        'font-family': "'Public Sans', sans-serif", 'font-size': FONT_PX, 'font-weight': 600,
      }).textContent = it.label;
      right = Math.max(right, x + w);
      x += w + ITEM_GAP;
    });
  });
  out.appendChild(g);

  vb.w += Math.max(0, right - maxRight); // a name longer than the diagram is wide
  vb.h += (row + 1) * ROW_H + PAD * 0.6;
  out.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  out.setAttribute('width', Math.round(vb.w));
  out.setAttribute('height', Math.round(vb.h));
}

function makeArrowMarker(id, color) {
  const marker = document.createElementNS(svgNS, 'marker');
  marker.setAttribute('id', id);
  marker.setAttribute('viewBox', '0 0 8 8');
  marker.setAttribute('refX', '7');
  marker.setAttribute('refY', '4');
  marker.setAttribute('markerWidth', '7.5');
  marker.setAttribute('markerHeight', '7.5');
  marker.setAttribute('orient', 'auto-start-reverse');
  const path = document.createElementNS(svgNS, 'path');
  path.setAttribute('d', 'M0,0 L8,4 L0,8 Z');
  path.setAttribute('fill', color);
  marker.appendChild(path);
  return marker;
}

// resolves a 'var(--loop-N)' string (as stored on a loop object) to its
// current concrete color, for baking into a detached export SVG that has
// no access to this page's CSS custom properties
function resolveLoopColor(varStr) {
  const m = /--loop-\d+/.exec(varStr);
  if (!m) return varStr;
  return getComputedStyle(document.documentElement).getPropertyValue(m[0]).trim();
}

// clones el (deep, so child content survives) and bakes each element's own
// current *computed* presentation onto its corresponding clone, so it
// renders correctly with zero external CSS once fully detached (used for
// nodes, labels, polarity badges). Recurses into descendants rather than
// only baking el itself - a polarity badge is a <g> wrapping a <circle>
// and a <path>, each styled by its own CSS selector (".polarity-label
// circle"/".polarity-glyph"), not by anything on the <g> itself; baking
// only the wrapper left both children with none of that styling once
// detached, which is why every polarity badge used to export as an
// unstyled black disc regardless of its sign.
function cloneWithBakedStyle(el) {
  const clone = el.cloneNode(true);
  const bake = (src, dst) => {
    const cs = getComputedStyle(src);
    ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'opacity', 'font-family', 'font-size', 'font-weight']
      .forEach(prop => {
        const v = cs.getPropertyValue(prop);
        if (v) dst.style.setProperty(prop, v);
      });
  };
  bake(el, clone);
  const srcDescendants = el.querySelectorAll('*');
  const cloneDescendants = clone.querySelectorAll('*');
  srcDescendants.forEach((child, i) => bake(child, cloneDescendants[i]));
  return clone;
}

const EXPORT_UPSCALE = 3; // crisp output for pasting into slides/docs

// background: 'transparent' paints nothing behind the diagram, or a CSS
// color (e.g. 'white') fills the whole canvas first
function exportSvgToPngBlob(svgEl, background) {
  return new Promise((resolve, reject) => {
    const w = Number(svgEl.getAttribute('width')), h = Number(svgEl.getAttribute('height'));
    const xml = new XMLSerializer().serializeToString(svgEl);
    const svgDataUri = 'data:image/svg+xml;charset=utf-8;base64,' + btoa(unescape(encodeURIComponent(xml)));

    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * EXPORT_UPSCALE));
      canvas.height = Math.max(1, Math.round(h * EXPORT_UPSCALE));
      const ctx = canvas.getContext('2d');
      if (background && background !== 'transparent') {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('toBlob failed')), 'image/png');
    };
    img.onerror = () => reject(new Error('SVG failed to rasterize'));
    img.src = svgDataUri;
  });
}

// a real download attempt - if the page's sandbox blocks it, the export
// dialog's preview image stays open to right-click/long-press and save
async function downloadPng(blob, filename) {
  const picked = await saveWithPicker(blob, filename, 'image/png');
  if (picked.status === 'saved') { showImportStatus(`Saved ${picked.name}.`); return; }
  if (picked.status === 'cancelled') return;
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    // ignore - the dialog's preview is the fallback
  }
}

// ---- PNG export dialog: every PNG button (whole diagram, per loop) opens
// this first, with a live preview, instead of downloading straight away.
// The two options persist for the rest of the session. ----
let exportShowPolarity = true;  // whether exports include the +/- badges (read by buildExportSvgInner)
let exportBackground = 'white'; // 'white' or 'transparent'
let exportShowTitle = true;     // whether a whole-diagram export includes the title, if there is one
let exportShowLegend = true;    // whether exports include the subsystem color key
const NODE_INK_DEFAULT = '#ffffff', LEGEND_INK_DEFAULT = '#20241d'; // white names in the boxes; --ink's light-theme value
let exportNodeInk = NODE_INK_DEFAULT, exportLegendInk = LEGEND_INK_DEFAULT;
let pngExportPending = null;    // { build, filename, blob } for the dialog currently open
let pngPreviewSeq = 0;          // drops a stale preview if the options change mid-render

const pngExportModal = document.getElementById('png-export-modal');
const pngExportImg = document.getElementById('png-export-img');
const pngExportDownloadBtn = document.getElementById('png-export-download');

// build() returns the export SVG - called again whenever an option changes,
// so it must read the diagram fresh rather than reuse one SVG
function openPngExport(build, filename, hasTitle = false) {
  document.getElementById('png-title-row').style.display = hasTitle ? '' : 'none';
  pngExportPending = { build, filename, blob: null };
  document.getElementById('png-name').value = filename.replace(/\.png$/i, '');
  syncPngOptionButtons();
  pngExportModal.style.display = 'flex';
  renderPngPreview();
}

async function renderPngPreview() {
  if (!pngExportPending) return;
  const seq = ++pngPreviewSeq;
  pngExportDownloadBtn.disabled = true;
  const blob = await exportSvgToPngBlob(pngExportPending.build(), exportBackground);
  if (seq !== pngPreviewSeq || !pngExportPending) return;
  pngExportPending.blob = blob;
  // a data URL, not an object URL, so right-click "Save Image As..." works
  // even after the dialog's state moves on
  const reader = new FileReader();
  reader.onload = () => { if (seq === pngPreviewSeq) pngExportImg.src = reader.result; };
  reader.readAsDataURL(blob);
  pngExportDownloadBtn.disabled = false;
}

function syncPngOptionButtons() {
  pngExportModal.querySelectorAll('[data-png-polarity]').forEach(b => {
    b.dataset.active = (b.dataset.pngPolarity === '1') === exportShowPolarity ? '1' : '0';
  });
  pngExportModal.querySelectorAll('[data-png-bg]').forEach(b => {
    b.dataset.active = b.dataset.pngBg === exportBackground ? '1' : '0';
  });
  pngExportModal.querySelectorAll('[data-png-title]').forEach(b => {
    b.dataset.active = (b.dataset.pngTitle === '1') === exportShowTitle ? '1' : '0';
  });
  pngExportModal.querySelectorAll('[data-png-legend]').forEach(b => {
    b.dataset.active = (b.dataset.pngLegend === '1') === exportShowLegend ? '1' : '0';
  });
  // Default is active while neither text color has been changed; each
  // picker button is active once its own color differs from the default
  const nodeChanged = exportNodeInk !== NODE_INK_DEFAULT, legendChanged = exportLegendInk !== LEGEND_INK_DEFAULT;
  pngExportModal.querySelector('[data-png-ink-default]').dataset.active = nodeChanged || legendChanged ? '0' : '1';
  pngExportModal.querySelector('[data-png-ink-node]').dataset.active = nodeChanged ? '1' : '0';
  pngExportModal.querySelector('[data-png-ink-legend]').dataset.active = legendChanged ? '1' : '0';
  pngInkNode.value = exportNodeInk;
  pngInkLegend.value = exportLegendInk;
}

pngExportModal.querySelectorAll('[data-png-polarity]').forEach(b => b.addEventListener('click', () => {
  exportShowPolarity = b.dataset.pngPolarity === '1';
  syncPngOptionButtons();
  renderPngPreview();
}));
pngExportModal.querySelectorAll('[data-png-bg]').forEach(b => b.addEventListener('click', () => {
  exportBackground = b.dataset.pngBg;
  syncPngOptionButtons();
  renderPngPreview();
}));
pngExportModal.querySelectorAll('[data-png-title]').forEach(b => b.addEventListener('click', () => {
  exportShowTitle = b.dataset.pngTitle === '1';
  syncPngOptionButtons();
  renderPngPreview();
}));
pngExportModal.querySelectorAll('[data-png-legend]').forEach(b => b.addEventListener('click', () => {
  exportShowLegend = b.dataset.pngLegend === '1';
  syncPngOptionButtons();
  renderPngPreview();
}));
const pngInkNode = document.getElementById('png-ink-node');
const pngInkLegend = document.getElementById('png-ink-legend');
function setTextInks(node, legend) {
  exportNodeInk = node.toLowerCase();
  exportLegendInk = legend.toLowerCase();
  syncPngOptionButtons();
  renderPngPreview();
}
pngExportModal.querySelector('[data-png-ink-default]').addEventListener('click', () => setTextInks(NODE_INK_DEFAULT, LEGEND_INK_DEFAULT));
pngInkNode.addEventListener('input', () => setTextInks(pngInkNode.value, exportLegendInk));
pngInkLegend.addEventListener('input', () => setTextInks(exportNodeInk, pngInkLegend.value));

function closePngExport() {
  pngExportPending = null;
  pngPreviewSeq++;
  pngExportModal.style.display = 'none';
  pngExportImg.removeAttribute('src');
}

pngExportDownloadBtn.addEventListener('click', () => {
  if (!pngExportPending || !pngExportPending.blob) return;
  // the dialog stays open afterward - a sandbox-blocked download fails
  // silently, so the preview has to remain available to save by hand
  downloadPng(pngExportPending.blob, cleanFileBase(document.getElementById('png-name').value) + '.png');
});

function slugForFilename(name) {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'diagram';
}

// context-aware, like the per-loop PNG button: with a variable selected
// (spotlit), this exports just that variable, its direct causes and effects,
// and the links between it and them - what the spotlight shows; otherwise
// the whole diagram
document.getElementById('export-png-btn').addEventListener('click', () => {
  if (selected && byId.has(selected)) {
    const id = selected, n = byId.get(id);
    openPngExport(() => buildExportSvg({
      nodeIds: [...new Set([id, ...n.in, ...n.out])],
      edgeFilter: (e) => e.s === id || e.t === id,
    }), `${suggestedBase()}-${slugForFilename(id)}-connections.png`);
    return;
  }
  openPngExport(() => {
    const tintOverrides = showAllLoops ? new Map(edgeVisuals.map(e => [e, loopColorsForEdge(e)]).filter(([, c]) => c.length)) : null;
    return buildExportSvg({
      nodeIds: liveNodes.map(n => n.id),
      edgeFilter: () => true,
      tintOverrides,
      title: diagramTitle,
    });
  }, `${suggestedBase()}.png`, !!diagramTitle);
});

document.getElementById('png-export-close').addEventListener('click', closePngExport);
pngExportModal.addEventListener('click', (e) => {
  if (e.target === pngExportModal) closePngExport();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && pngExportModal.style.display !== 'none') closePngExport();
});

// ---- import ----
// Reads a previously-exported {nodes:[{id,level,x,y}], edges:[{source,target}],
// log:[...]} file back into the live graph - the only way to resume an edit
// session, since a fresh page load always starts from the pristine DATA.
const importStatus = document.getElementById('import-status');

function showImportStatus(text, isError) {
  importStatus.textContent = text;
  importStatus.classList.toggle('is-error', !!isError);
  importStatus.style.display = '';
  clearTimeout(showImportStatus._t);
  showImportStatus._t = setTimeout(() => { importStatus.style.display = 'none'; }, 4000);
}

// ---- raw .xmile upload: a client-side port of sd.py's parser, so a
// Vensim-style export can be dropped straight onto the running page
// instead of needing the CLI (which needs numpy for layout.py's layout -
// not available in a browser). No positions/levels/loops/history exist in
// this format, so nodes land at the current default level with random
// positions the live force simulation (startSim(), already used for drag
// physics) settles afterward - layout.py's own 700-iteration numpy layout
// isn't ported, this reuses the settle behavior the page already has. ----

const XMILE_NS = 'http://docs.oasis-open.org/xmile/ns/XMILE/v1.0';
const XMILE_EQN_RE = /^A FUNCTION OF\(\s*([\s\S]*?)\s*\)\s*$/;

// mirrors sd.py's normalize_name(): trim, unwrap a "quoted" name, turn
// Vensim's underscore-for-space encoding back into spaces, drop stray
// escaped/bare quotes and backslashes, collapse whitespace
function normalizeName(name) {
  name = name.trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1);
  }
  name = name.replace(/_/g, ' ');
  name = name.replace(/\\"/g, '"').replace(/"/g, '').replace(/\\/g, '');
  return name.replace(/\s+/g, ' ').trim();
}

// mirrors sd.py's _split_arg_list(): comma-splits an "A FUNCTION OF(...)"
// argument list, respecting "quoted, names" that may contain their own
// commas, normalizing each surviving token
function splitArgList(raw) {
  const args = [];
  let buf = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      buf += ch + raw[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      buf += ch;
    } else if (ch === ',' && !inQuotes) {
      args.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf) args.push(buf);
  return args.filter(a => a.trim()).map(normalizeName);
}

// mirrors sd.py's parse_xmile(): every <aux>'s name becomes a node, its
// <eqn>'s "A FUNCTION OF(parent, ...)" becomes parent -> node edges; a
// parent/child that never appears as its own <aux> still becomes a node
function parseXmile(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) {
    throw new Error('Could not parse this as XML.');
  }
  const nodes = [];
  const seen = new Set();
  const edges = [];
  const addNode = (n) => { if (!seen.has(n)) { seen.add(n); nodes.push(n); } };

  const auxEls = doc.getElementsByTagNameNS(XMILE_NS, 'aux');
  for (const auxEl of auxEls) {
    const rawName = auxEl.getAttribute('name');
    if (rawName === null) continue;
    const child = normalizeName(rawName);
    addNode(child);

    const eqnEl = Array.from(auxEl.children).find(c => c.localName === 'eqn');
    if (!eqnEl || !eqnEl.textContent) continue;
    const m = XMILE_EQN_RE.exec(eqnEl.textContent.trim());
    if (!m) continue;
    splitArgList(m[1]).forEach(parent => edges.push({ s: parent, t: child }));
  }
  edges.forEach(({ s, t }) => { addNode(s); addNode(t); });
  if (!nodes.length) throw new Error('No variables found in this file.');
  return { nodes, edges };
}

// mirrors sd.py's drop_suffixed_components(): finds every connected
// component (edges treated as undirected) containing a variable whose name
// ends in " 0" - Vensim's "_0" collision-renaming suffix from merging two
// diagrams into one file, after normalizeName() turned "_" into a space.
// Returns the set of variables in those components, or null when there are
// none, or when *every* component has one (dropping would leave nothing).
const VENSIM_DUP_SUFFIX = ' 0';
function findSuffixedClusters(nodes, edges) {
  const parent = new Map(nodes.map(n => [n, n]));
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  edges.forEach(({ s, t }) => {
    const rs = find(s), rt = find(t);
    if (rs !== rt) parent.set(rs, rt);
  });
  const groups = new Map();
  nodes.forEach(n => {
    const root = find(n);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(n);
  });
  const suffixed = [...groups.values()].filter(comp => comp.some(n => n.endsWith(VENSIM_DUP_SUFFIX)));
  if (suffixed.length === 0 || suffixed.length === groups.size) return null;
  return { nodeIds: new Set(suffixed.flat()), clusterCount: suffixed.length };
}

// turns a parsed .xmile ({nodes, edges} from parseXmile, optionally minus a
// set of variables to drop) into the same {nodes, edges, levels, log, loops,
// loopsDropped} shape importGraph() produces, so it drops into the exact
// same buildGraph() call site - see the comment block above for what's
// necessarily missing (positions/levels/loops/history) compared to a JSON export
function xmileToGraph(parsed, dropIds) {
  const real = dropIds
    ? { nodes: parsed.nodes.filter(n => !dropIds.has(n)), edges: parsed.edges.filter(({ s, t }) => !dropIds.has(s) && !dropIds.has(t)) }
    : parsed;

  const defaultLevel = levels[0].level;
  const nodes = real.nodes.map(id => ({
    id,
    level: defaultLevel,
    x: Math.random() * DATA.canvas.w,
    y: Math.random() * DATA.canvas.h,
    in: [], out: [],
  }));
  const byIdLocal = new Map(nodes.map(n => [n.id, n]));

  const seenEdge = new Set();
  const edges = [];
  real.edges.forEach(({ s, t }) => {
    if (!byIdLocal.has(s) || !byIdLocal.has(t) || s === t) return;
    const key = s + ' ' + t;
    if (seenEdge.has(key)) return;
    seenEdge.add(key);
    edges.push({ s, t, polarity: null, bend: null });
    byIdLocal.get(s).out.push(t);
    byIdLocal.get(t).in.push(s);
  });

  nodes.forEach(n => { n.r = computeRadius(n); });

  return {
    nodes, edges,
    levels: levels.map(l => ({ ...l })),
    log: [], loops: [], loopsDropped: 0,
  };
}

// converts an exported (or hand-edited) file into the shape buildGraph()
// expects - {nodes:[{id,x,y,r,level,in,out}], edges:[{s,t}], levels} - same
// derivation build_payload() does in Python, just re-run client-side since
// an uploaded file only carries the slim export fields
function importGraph(raw) {
  if (!raw || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error('Not a recognized graph file.');
  }

  // a diagram's levels travel with it (see sanitizeLevels()) - fall back to
  // this page's own starting palette only if the file predates that (an
  // older export, or one with no "levels" field at all)
  const importedLevels = sanitizeLevels(raw.levels) || DATA.levels.map(l => ({ ...l }));
  const importedLevelNums = new Set(importedLevels.map(l => l.level));
  const defaultImportedLevel = importedLevels[0].level;

  const seenIds = new Set();
  const nodes = [];
  raw.nodes.forEach(rn => {
    const id = typeof rn.id === 'string' ? rn.id.trim() : '';
    if (!id || seenIds.has(id)) return;
    seenIds.add(id);
    let level = Number(rn.level);
    if (!importedLevelNums.has(level)) level = defaultImportedLevel;
    let x = Number(rn.x), y = Number(rn.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      x = DATA.canvas.w / 2 + (Math.random() * 40 - 20);
      y = DATA.canvas.h / 2 + (Math.random() * 40 - 20);
    }
    nodes.push({ id, level, x, y, in: [], out: [] });
  });
  // an empty nodes list is a legitimate import (e.g. a blank template that
  // only carries a level scheme) - not an error

  const byIdLocal = new Map(nodes.map(n => [n.id, n]));
  const seenEdge = new Set();
  const edges = [];
  raw.edges.forEach(re => {
    const s = re.source ?? re.s, t = re.target ?? re.t;
    if (!byIdLocal.has(s) || !byIdLocal.has(t) || s === t) return;
    const key = s + ' ' + t;
    if (seenEdge.has(key)) return;
    seenEdge.add(key);
    const polarity = re.polarity === '+' || re.polarity === '-' ? re.polarity : null;
    const bend = typeof re.bend === 'number' && Number.isFinite(re.bend) ? re.bend : null;
    edges.push({ s, t, polarity, bend, style: isLinkStyle(re.style) ? re.style : null, split: re.split === true });
    byIdLocal.get(s).out.push(t);
    byIdLocal.get(t).in.push(s);
  });

  nodes.forEach(n => { n.r = computeRadius(n); });

  const log = Array.isArray(raw.log) ? raw.log.map(normalizeLogLine).filter(Boolean) : [];

  // keep only loops whose nodes all survived and whose cycle still holds
  // against the imported edges - re-validated the same way a freshly-picked
  // loop would be, since the file may have been hand-edited
  const rawLoops = Array.isArray(raw.loops) ? raw.loops : [];
  let loopsDropped = 0;
  const importedLoops = [];
  rawLoops.forEach(rl => {
    const loopNodes = Array.isArray(rl.nodes) ? rl.nodes : [];
    const type = rl.type === 'B' ? 'B' : 'R';
    const name = typeof rl.name === 'string' ? rl.name.trim() : '';
    const allExist = loopNodes.length >= 2 && loopNodes.every(id => byIdLocal.has(id));
    const check = allExist ? validateLoopCycle(loopNodes, edges) : { ok: false };
    if (name && check.ok) {
      const color = isLoopColor(rl.color) ? rl.color : LOOP_COLORS[loopColorSeq % LOOP_COLORS.length];
      importedLoops.push({ id: 'loop-' + (++loopIdSeq), name, type, nodes: loopNodes.slice(), color });
      loopColorSeq++;
    } else {
      loopsDropped++;
    }
  });

  return { title: cleanTitle(raw.title), lineNames: cleanLineNames(raw.lineNames), nodes, edges, levels: importedLevels, log, loops: importedLoops, loopsDropped };
}

document.getElementById('import-btn').addEventListener('click', () => {
  document.getElementById('import-file-input').click();
});

document.getElementById('import-file-input').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = ''; // allow re-selecting the same filename later
  if (!file) return;
  fileBase = cleanFileBase(file.name); // saving later defaults to the same name

  const reader = new FileReader();
  reader.onload = () => {
    const text = reader.result;
    // sniff by extension first, falling back to content - catches a
    // misnamed or extensionless .xmile file the same way either path works
    const isXmile = file.name.toLowerCase().endsWith('.xmile') || /<xmile[\s>]/i.test(text.slice(0, 2000));

    try {
      if (!isXmile) { applyImport(importGraph(JSON.parse(text)), false, 0); return; }
      const parsed = parseXmile(text);
      const dup = findSuffixedClusters(parsed.nodes, parsed.edges);
      if (!dup) { applyImport(xmileToGraph(parsed, null), true, 0); return; }
      // a likely Vensim merged-diagram duplicate - let the user decide
      // before anything is loaded (see the xmile-dup dialog below)
      askAboutXmileDuplicates(dup, (choice) => {
        if (choice === 'drop') applyImport(xmileToGraph(parsed, dup.nodeIds), true, dup.nodeIds.size);
        else if (choice === 'keep') applyImport(xmileToGraph(parsed, null), true, 0);
        else showImportStatus('Upload cancelled - the diagram is unchanged.');
      });
    } catch (err) {
      showImportStatus(err.message || 'Could not read that file.', true);
    }
  };
  reader.onerror = () => showImportStatus('Could not read that file.', true);
  reader.readAsText(file);
});

// ---- "merged duplicate diagram?" dialog for .xmile uploads ----
const xmileDupModal = document.getElementById('xmile-dup-modal');
let xmileDupCallback = null;

function askAboutXmileDuplicates(dup, callback) {
  xmileDupCallback = callback;
  document.getElementById('xmile-dup-count').textContent = dup.nodeIds.size;
  document.getElementById('xmile-dup-clusters').textContent = dup.clusterCount;
  const examples = [...dup.nodeIds].filter(n => n.endsWith(VENSIM_DUP_SUFFIX)).slice(0, 4);
  document.getElementById('xmile-dup-examples').textContent = 'For example: ' + examples.map(n => `"${n}"`).join(', ') + (dup.nodeIds.size > examples.length ? ', ...' : '');
  xmileDupModal.style.display = 'flex';
}

// choice: 'drop', 'keep', or 'cancel' (Escape / clicking outside the box)
function closeXmileDupModal(choice) {
  if (xmileDupModal.style.display === 'none') return;
  xmileDupModal.style.display = 'none';
  const cb = xmileDupCallback;
  xmileDupCallback = null;
  if (cb) cb(choice);
}
document.getElementById('xmile-dup-drop').addEventListener('click', () => closeXmileDupModal('drop'));
document.getElementById('xmile-dup-keep').addEventListener('click', () => closeXmileDupModal('keep'));
xmileDupModal.addEventListener('click', (e) => { if (e.target === xmileDupModal) closeXmileDupModal('cancel'); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeXmileDupModal('cancel'); });

// loads an already-converted graph (from a JSON export or a .xmile) into
// the live page, replacing the current diagram. droppedCount is how many
// merged-duplicate variables the user chose to drop from a .xmile, for the log.
function applyImport(converted, isXmile, droppedCount) {
  setMergeMode(false);
  buildGraph(converted); // resets loops = [] as part of the rebuild
  setDiagramTitle(converted.title); // the uploaded diagram's own (none in a .xmile)
  setLineNames(converted.lineNames);
  // a .xmile carries no positions - settle the random scatter above (which
  // needs the physics running, so free-arrange has to come off for it)
  if (isXmile) { setFreeMode(false); startSim(); }
  fitToStage();
  fitWhenSettled = isXmile;

  loops = converted.loops;
  renderLoopList();

  // replay the uploaded file's own history (already oldest-first) as
  // muted "history" entries, then log the import itself as the newest
  // entry, so the panel reads as a continuous timeline across sessions
  changeLog = [];
  converted.log.forEach(l => logChange('history', l.text, l.comment));

  let importMsg, statusMsg;
  if (isXmile) {
    importMsg = `Loaded ${converted.nodes.length} variable(s), ${converted.edges.length} link(s) from a .xmile file - positions, subsystems, and loops aren't in that format, so this is a fresh layout in the default subsystem. Assign subsystems and add feedback loops as usual.`;
    statusMsg = `Loaded ${converted.nodes.length} variable(s), ${converted.edges.length} link(s) from .xmile - no positions/subsystems/loops in that format.`;
    if (droppedCount) {
      importMsg += ` Dropped ${droppedCount} variable(s) from a merged duplicate diagram (names ending in "_0").`;
      statusMsg += ` Dropped ${droppedCount} merged-duplicate variable(s).`;
    }
  } else {
    importMsg = `Loaded ${converted.nodes.length} node(s), ${converted.edges.length} edge(s) from uploaded file`;
    if (converted.loops.length) importMsg += `, ${converted.loops.length} loop(s)`;
    if (converted.loopsDropped) importMsg += ` (${converted.loopsDropped} loop(s) dropped - no longer a valid cycle)`;
    statusMsg = `Loaded ${converted.nodes.length} node(s), ${converted.edges.length} edge(s).`;
    if (converted.loopsDropped) statusMsg += ` ${converted.loopsDropped} loop(s) dropped.`;
  }
  logChange('import', importMsg);
  pushUndoCheckpoint(importMsg);
  showImportStatus(statusMsg);
}

// ---- search ----
const searchInput = document.getElementById('search');
const resultsEl = document.getElementById('results');
searchInput.addEventListener('input', () => {
  const q = searchInput.value.trim().toLowerCase();
  resultsEl.innerHTML = '';
  if (q.length < 2) return;
  const matches = liveNodes.filter(n => n.id.toLowerCase().includes(q)).slice(0, 8);
  matches.forEach(n => {
    const btn = document.createElement('button');
    btn.className = 'result-item';
    btn.textContent = n.id;
    btn.addEventListener('click', () => { selectNode(n.id); resultsEl.innerHTML = ''; searchInput.value = n.id; });
    resultsEl.appendChild(btn);
  });
});
