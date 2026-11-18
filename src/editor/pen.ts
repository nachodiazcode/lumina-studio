// Pluma al estilo Illustrator: clic = esquina, arrastrar = curva, clic en el
// inicio cierra, ⌥ rompe el asa, ⇧ ajusta a 45°. Los trazados viven en la capa
// y se rasterizan al confirmar, así exportar, deshacer y colaborar siguen igual.

import { Doc, Layer, createCanvas } from "./doc";
import {
  constrain45,
  corner,
  closestOnPath,
  rasterizePaths,
  reversePath,
  splitSegment,
  type Anchor,
  type VecPath,
} from "./paths";

export interface PenStyle { stroke: string; width: number; fill: string | null }

interface PenHooks {
  getDoc(): Doc | null;
  getZoom(): number;
  getStyle(): PenStyle;
  toScreen(x: number, y: number): { x: number; y: number };
  render(fast?: boolean): void;
  overlay(): void;
  refreshLayers(): void;
  commit(label: string): void;
  /** Guarda el trazado en curso sin crear un paso de historial. */
  touch(): void;
  toast(msg: string): void;
  syncStyle(style: PenStyle): void;
}

interface Backup {
  path: VecPath;
  anchors: Anchor[];
  closed: boolean;
  isNew: boolean;
}

type Gesture =
  | { kind: "place"; layer: Layer; path: VecPath; index: number; altBroke: boolean; changed: boolean }
  | { kind: "close"; layer: Layer; path: VecPath; altBroke: boolean; changed: boolean }
  | { kind: "anchor"; layer: Layer; path: VecPath; index: number; ox: number; oy: number; base: Anchor[]; changed: boolean }
  | { kind: "path"; layer: Layer; path: VecPath; ox: number; oy: number; base: Anchor[]; changed: boolean }
  | { kind: "handle"; layer: Layer; path: VecPath; index: number; which: "in" | "out"; changed: boolean }
  | { kind: "pull"; layer: Layer; path: VecPath; index: number; changed: boolean };

let hooks: PenHooks;
let building: VecPath | null = null;
let selected: { path: VecPath; index: number } | null = null;
let gesture: Gesture | null = null;
let hover: { x: number; y: number } | null = null;
let backup: Backup | null = null;
let freshLayer: Layer | null = null;
let dirty = false;
let mods = { shift: false, alt: false };

export function initPen(h: PenHooks) { hooks = h; }

export function penBusy() { return gesture !== null; }
export function penIsBuilding() { return building !== null; }

export function penReset() {
  building = null;
  selected = null;
  gesture = null;
  hover = null;
  backup = null;
  freshLayer = null;
  dirty = false;
}

const doc = () => hooks.getDoc();
const hitR = () => 9 / Math.max(hooks.getZoom(), 0.02);

function toLocal(layer: Layer, p: { x: number; y: number }) {
  return { x: p.x - layer.x, y: p.y - layer.y };
}

function layerOf(path: VecPath): Layer | null {
  return doc()?.layers.find((l) => l.paths?.includes(path)) ?? null;
}

function snapAnchors(path: VecPath): Anchor[] {
  return path.anchors.map((a) => ({ ...a }));
}

function redraw(layer: Layer) {
  rasterizePaths(layer.ctx, layer.canvas.width, layer.canvas.height, layer.paths ?? []);
  layer.touch();
}

function applyStyle(path: VecPath) {
  const s = hooks.getStyle();
  path.stroke = s.stroke;
  path.strokeWidth = s.width;
  path.fill = s.fill;
}

function trazadoName(d: Doc) {
  const names = new Set(d.layers.map((l) => l.name));
  if (!names.has("Trazado")) return "Trazado";
  let i = 2;
  while (names.has(`Trazado ${i}`)) i++;
  return `Trazado ${i}`;
}

function targetLayer(): Layer {
  const d = doc()!;
  if (d.active?.paths) return d.active;
  const layer = new Layer(trazadoName(d), createCanvas(d.width, d.height));
  layer.paths = [];
  d.addLayer(layer, d.active);
  freshLayer = layer;
  hooks.refreshLayers();
  return layer;
}

function activate(layer: Layer) {
  const d = doc();
  if (d && d.activeId !== layer.id) {
    d.activeId = layer.id;
    hooks.refreshLayers();
  }
}

interface Mods { shift: boolean; alt: boolean; meta: boolean; detail: number }

export function penPointerDown(p: { x: number; y: number }, m: Mods) {
  if (!doc()) return;
  mods = { shift: m.shift, alt: m.alt };
  hover = p;

  if (m.detail >= 2 && building) {
    if (building.anchors.length >= 2) penFinish(true);
    else penCancel();
    return;
  }

  if (building) {
    const layer = layerOf(building);
    if (!layer) { building = null; return; }
    const lp = toLocal(layer, p);
    const grabbed = grabHandle(building, lp);
    if (grabbed) {
      selected = { path: building, index: grabbed.index };
      gesture = { kind: "handle", layer, path: building, index: grabbed.index, which: grabbed.which, changed: false };
      return;
    }
    const anchors = building.anchors;
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    const hr = hitR();
    const df = Math.hypot(lp.x - first.x, lp.y - first.y);
    const dl = Math.hypot(lp.x - last.x, lp.y - last.y);
    if (anchors.length >= 2 && df <= hr && df <= dl) {
      gesture = { kind: "close", layer, path: building, altBroke: m.alt, changed: false };
      return;
    }
    if (dl <= hr) {
      selected = { path: building, index: anchors.length - 1 };
      gesture = { kind: "handle", layer, path: building, index: anchors.length - 1, which: "out", changed: false };
      return;
    }
    const prev = last;
    let x = lp.x, y = lp.y;
    if (m.shift) ({ x, y } = constrain45(prev.x, prev.y, x, y));
    const anchor = corner(x, y);
    anchors.push(anchor);
    applyStyle(building);
    const index = anchors.length - 1;
    selected = { path: building, index };
    gesture = { kind: "place", layer, path: building, index, altBroke: false, changed: false };
    dirty = true;
    redraw(layer);
    hooks.render(true);
    return;
  }

  const hit = pick(p, m.meta);
  if (hit?.type === "handle") {
    activate(hit.layer);
    selected = { path: hit.path, index: hit.index };
    gesture = { kind: "handle", layer: hit.layer, path: hit.path, index: hit.index, which: hit.which, changed: false };
    hooks.syncStyle(styleOf(hit.path));
    hooks.overlay();
    return;
  }
  if (hit?.type === "anchor") {
    activate(hit.layer);
    const endpoint = !hit.path.closed && (hit.index === 0 || hit.index === hit.path.anchors.length - 1);
    if (endpoint && !m.meta) {
      backup = { path: hit.path, anchors: snapAnchors(hit.path), closed: hit.path.closed, isNew: false };
      if (hit.index === 0) reversePath(hit.path);
      building = hit.path;
      const index = hit.path.anchors.length - 1;
      selected = { path: hit.path, index };
      gesture = m.alt
        ? { kind: "pull", layer: hit.layer, path: hit.path, index, changed: false }
        : { kind: "handle", layer: hit.layer, path: hit.path, index, which: "out", changed: false };
      hooks.syncStyle(styleOf(hit.path));
      hooks.overlay();
      return;
    }
    selected = { path: hit.path, index: hit.index };
    gesture = m.alt
      ? { kind: "pull", layer: hit.layer, path: hit.path, index: hit.index, changed: false }
      : { kind: "anchor", layer: hit.layer, path: hit.path, index: hit.index, ox: p.x, oy: p.y, base: snapAnchors(hit.path), changed: false };
    hooks.syncStyle(styleOf(hit.path));
    hooks.overlay();
    return;
  }
  if (hit?.type === "segment") {
    activate(hit.layer);
    if (m.meta) {
      selected = { path: hit.path, index: hit.index };
      gesture = { kind: "path", layer: hit.layer, path: hit.path, ox: p.x, oy: p.y, base: snapAnchors(hit.path), changed: false };
      hooks.syncStyle(styleOf(hit.path));
      hooks.overlay();
      return;
    }
    const index = splitSegment(hit.path, hit.index, hit.t);
    selected = { path: hit.path, index };
    gesture = { kind: "anchor", layer: hit.layer, path: hit.path, index, ox: p.x, oy: p.y, base: snapAnchors(hit.path), changed: true };
    dirty = true;
    redraw(hit.layer);
    hooks.syncStyle(styleOf(hit.path));
    hooks.render(true);
    return;
  }

  const layer = targetLayer();
  const lp = toLocal(layer, p);
  const path: VecPath = {
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    anchors: [corner(lp.x, lp.y)],
    closed: false,
    stroke: "#000",
    strokeWidth: 1,
    fill: null,
  };
  applyStyle(path);
  layer.paths = layer.paths ?? [];
  layer.paths.push(path);
  building = path;
  backup = { path, anchors: [], closed: false, isNew: true };
  selected = { path, index: 0 };
  gesture = { kind: "place", layer, path, index: 0, altBroke: false, changed: false };
  dirty = true;
  hooks.overlay();
}

function styleOf(path: VecPath): PenStyle {
  return { stroke: path.stroke, width: path.strokeWidth, fill: path.fill };
}

/** Asas visibles mientras se traza: el punto nuevo, el anterior y el primero. */
function grabHandle(path: VecPath, lp: { x: number; y: number }): { index: number; which: "in" | "out" } | null {
  const hr = hitR();
  const n = path.anchors.length;
  const indexes = new Set([0, Math.max(0, n - 2), n - 1]);
  for (const i of indexes) {
    const a = path.anchors[i];
    if (!a) continue;
    for (const which of ["out", "in"] as const) {
      const hx = which === "out" ? a.outX : a.inX;
      const hy = which === "out" ? a.outY : a.inY;
      if (Math.hypot(hx - a.x, hy - a.y) < hr * 0.85) continue;
      if (Math.hypot(lp.x - hx, lp.y - hy) <= hr) return { index: i, which };
    }
  }
  return null;
}

type Hit =
  | { type: "anchor"; layer: Layer; path: VecPath; index: number }
  | { type: "handle"; layer: Layer; path: VecPath; index: number; which: "in" | "out" }
  | { type: "segment"; layer: Layer; path: VecPath; index: number; t: number };

function pick(p: { x: number; y: number }, meta: boolean): Hit | null {
  const d = doc();
  if (!d) return null;
  const hr = hitR();
  for (const layer of [...d.layers].reverse()) {
    if (!layer.visible || !layer.paths?.length) continue;
    const lp = toLocal(layer, p);
    const paths = selected ? [selected.path, ...layer.paths.filter((x) => x !== selected!.path)] : layer.paths;
    for (const path of paths) {
      if (!layer.paths.includes(path)) continue;
      const showHandles = path === selected?.path || path === building;
      if (showHandles) {
        for (let i = 0; i < path.anchors.length; i++) {
          if (selected && path === selected.path && i !== selected.index && path !== building) continue;
          if (building && path === building && i !== building.anchors.length - 1 && i !== 0) continue;
          const a = path.anchors[i];
          for (const which of ["out", "in"] as const) {
            const hx = which === "out" ? a.outX : a.inX;
            const hy = which === "out" ? a.outY : a.inY;
            if (Math.hypot(hx - a.x, hy - a.y) < hr * 0.85) continue;
            if (Math.hypot(lp.x - hx, lp.y - hy) <= hr) return { type: "handle", layer, path, index: i, which };
          }
        }
      }
    }
    for (const path of layer.paths) {
      for (let i = 0; i < path.anchors.length; i++) {
        const a = path.anchors[i];
        if (Math.hypot(lp.x - a.x, lp.y - a.y) <= hr) return { type: "anchor", layer, path, index: i };
      }
    }
    if (!meta) {
      let best: Hit | null = null;
      let bestD = Infinity;
      for (const path of layer.paths) {
        const c = closestOnPath(path, lp.x, lp.y);
        const reach = Math.max(hr, path.strokeWidth / 2);
        if (c && c.dist <= reach && c.dist < bestD && c.t > 0.04 && c.t < 0.96) {
          bestD = c.dist;
          best = { type: "segment", layer, path, index: c.index, t: c.t };
        }
      }
      if (best) return best;
    } else {
      for (const path of layer.paths) {
        const c = closestOnPath(path, lp.x, lp.y);
        const reach = Math.max(hr * 1.4, path.strokeWidth / 2);
        if (c && c.dist <= reach) return { type: "segment", layer, path, index: c.index, t: c.t };
      }
    }
  }
  return null;
}

function setOut(a: Anchor, x: number, y: number, shift: boolean) {
  const q = shift ? constrain45(a.x, a.y, x, y) : { x, y };
  a.outX = q.x; a.outY = q.y;
  return q;
}

function mirrorInFromOut(a: Anchor) {
  a.inX = a.x - (a.outX - a.x);
  a.inY = a.y - (a.outY - a.y);
}
function mirrorOutFromIn(a: Anchor) {
  a.outX = a.x - (a.inX - a.x);
  a.outY = a.y - (a.inY - a.y);
}

export function penPointerMove(p: { x: number; y: number }, m: { shift: boolean; alt: boolean }) {
  mods = m;
  hover = p;
  const g = gesture;
  if (!g) { hooks.overlay(); return; }
  const lp = toLocal(g.layer, p);
  if (g.kind === "place") {
    const a = g.path.anchors[g.index];
    if (Math.hypot(lp.x - a.x, lp.y - a.y) < hitR() * 0.45) { hooks.overlay(); return; }
    if (m.alt) g.altBroke = true;
    setOut(a, lp.x, lp.y, m.shift);
    if (!g.altBroke) { mirrorInFromOut(a); a.smooth = true; }
    else a.smooth = false;
    g.changed = true;
    dirty = true;
    redraw(g.layer);
    hooks.render(true);
    return;
  }
  if (g.kind === "close") {
    const a = g.path.anchors[0];
    if (Math.hypot(lp.x - a.x, lp.y - a.y) < hitR() * 0.45) { hooks.overlay(); return; }
    if (m.alt) g.altBroke = true;
    const q = m.shift ? constrain45(a.x, a.y, lp.x, lp.y) : lp;
    a.inX = q.x; a.inY = q.y;
    if (!g.altBroke) { mirrorOutFromIn(a); a.smooth = true; }
    else a.smooth = false;
    g.changed = true;
    dirty = true;
    redraw(g.layer);
    hooks.render(true);
    return;
  }
  if (g.kind === "handle") {
    const a = g.path.anchors[g.index];
    const q = m.shift ? constrain45(a.x, a.y, lp.x, lp.y) : lp;
    if (g.which === "out") {
      a.outX = q.x; a.outY = q.y;
      if (a.smooth && !m.alt) mirrorInFromOut(a);
      else a.smooth = false;
    } else {
      a.inX = q.x; a.inY = q.y;
      if (a.smooth && !m.alt) mirrorOutFromIn(a);
      else a.smooth = false;
    }
    g.changed = true;
    dirty = true;
    redraw(g.layer);
    hooks.render(true);
    return;
  }
  if (g.kind === "pull") {
    const a = g.path.anchors[g.index];
    if (Math.hypot(lp.x - a.x, lp.y - a.y) < hitR() * 0.45) { hooks.overlay(); return; }
    setOut(a, lp.x, lp.y, m.shift);
    mirrorInFromOut(a);
    a.smooth = true;
    g.changed = true;
    dirty = true;
    redraw(g.layer);
    hooks.render(true);
    return;
  }
  if (g.kind === "anchor" || g.kind === "path") {
    let dx = p.x - g.ox;
    let dy = p.y - g.oy;
    if (m.shift) {
      const c = constrain45(0, 0, dx, dy);
      dx = c.x;
      dy = c.y;
    }
    const src = g.base;
    const dst = g.path.anchors;
    if (g.kind === "anchor") {
      const b = src[g.index];
      const a = dst[g.index];
      a.x = b.x + dx; a.y = b.y + dy;
      a.inX = b.inX + dx; a.inY = b.inY + dy;
      a.outX = b.outX + dx; a.outY = b.outY + dy;
    } else {
      dst.forEach((a, i) => {
        const b = src[i];
        a.x = b.x + dx; a.y = b.y + dy;
        a.inX = b.inX + dx; a.inY = b.inY + dy;
        a.outX = b.outX + dx; a.outY = b.outY + dy;
      });
    }
    g.changed = Math.hypot(dx, dy) > 0.4;
    if (g.changed) dirty = true;
    redraw(g.layer);
    hooks.render(true);
  }
}

export function penPointerUp() {
  const g = gesture;
  gesture = null;
  if (!g) { hooks.overlay(); return; }
  if (g.kind === "place" && !g.changed) {
    const a = g.path.anchors[g.index];
    a.inX = a.outX = a.x; a.inY = a.outY = a.y; a.smooth = false;
  }
  if (g.kind === "pull" && !g.changed) {
    const a = g.path.anchors[g.index];
    a.inX = a.outX = a.x; a.inY = a.outY = a.y; a.smooth = false;
    g.changed = true;
    dirty = true;
  }
  if (g.kind === "close") {
    g.path.closed = true;
    penFinish(true);
    return;
  }
  if (g.changed) redraw(g.layer);
  if (g.changed && !building) {
    dirty = false;
    freshLayer = null;
    hooks.commit("Editar trazado");
  } else {
    hooks.render(false);
    if (building && dirty) hooks.touch();
  }
}

export function penFinish(commitChange: boolean) {
  if (!building) return;
  const path = building;
  const layer = layerOf(path);
  gesture = null;
  if (!layer || path.anchors.length < 2) { penCancel(); return; }
  building = null;
  backup = null;
  const should = commitChange && dirty;
  dirty = false;
  freshLayer = null;
  redraw(layer);
  if (should) hooks.commit(path.closed ? "Cerrar trazado" : "Trazado");
  else hooks.render(false);
}

export function penCancel() {
  const path = building;
  const saved = backup;
  building = null;
  gesture = null;
  selected = null;
  backup = null;
  dirty = false;
  if (!path || !saved) { hooks.overlay(); return; }
  const layer = layerOf(path);
  const d = doc();
  if (!layer || !d) return;
  if (saved.isNew) {
    layer.paths = (layer.paths ?? []).filter((p) => p !== path);
    if (layer.paths.length === 0 && freshLayer === layer && d.layers.length > 1) {
      d.removeLayer(layer);
      freshLayer = null;
    } else redraw(layer);
  } else {
    path.anchors = saved.anchors.map((a) => ({ ...a }));
    path.closed = saved.closed;
    redraw(layer);
  }
  freshLayer = null;
  hooks.refreshLayers();
  hooks.render(false);
}

/** Supr o ⌘Z mientras se está trazando: quita el último punto nuevo. */
export function penConsumeUndo(): boolean {
  if (!building) return false;
  const path = building;
  const layer = layerOf(path);
  if (!layer) return false;
  if (backup?.isNew) {
    if (path.anchors.length <= 1) { penCancel(); return true; }
    path.anchors.pop();
    selected = { path, index: path.anchors.length - 1 };
    redraw(layer);
    hooks.render(false);
    return true;
  }
  if (backup && path.anchors.length > backup.anchors.length) {
    path.anchors.pop();
    selected = { path, index: path.anchors.length - 1 };
    redraw(layer);
    hooks.render(false);
    return true;
  }
  penCancel();
  return true;
}

export function penDeleteSelection(): boolean {
  if (building) return penConsumeUndo();
  if (!selected) return false;
  const { path, index } = selected;
  const layer = layerOf(path);
  if (!layer) return false;
  path.anchors.splice(index, 1);
  if (path.anchors.length < 2) {
    layer.paths = (layer.paths ?? []).filter((p) => p !== path);
    selected = null;
    if ((layer.paths?.length ?? 0) === 0) layer.paths = [];
  } else {
    selected = { path, index: Math.min(index, path.anchors.length - 1) };
  }
  redraw(layer);
  freshLayer = null;
  hooks.commit("Quitar punto");
  return true;
}

export function penClose() {
  if (!building || building.anchors.length < 2) {
    hooks.toast("Hacen falta al menos dos puntos para cerrar");
    return;
  }
  building.closed = true;
  dirty = true;
  penFinish(true);
}

export function penApplyStyle(commitChange = false) {
  const path = building ?? selected?.path ?? null;
  if (!path) return;
  const layer = layerOf(path);
  if (!layer) return;
  applyStyle(path);
  if (path.anchors.length < 2) { hooks.overlay(); return; }
  redraw(layer);
  dirty = true;
  if (commitChange && !building) {
    dirty = false;
    hooks.commit("Estilo de trazado");
  } else hooks.render(false);
}

export function penDraw(ctx: CanvasRenderingContext2D) {
  const d = doc();
  if (!d) return;
  for (const layer of d.layers) {
    if (!layer.visible || !layer.paths) continue;
    for (const path of layer.paths) {
      const active = path === building || path === selected?.path;
      drawAnchors(ctx, layer, path, active);
    }
  }
  if (building && !gesture) drawRubber(ctx);
}

function screenOf(layer: Layer, x: number, y: number) {
  return hooks.toScreen(x + layer.x, y + layer.y);
}

function drawAnchors(ctx: CanvasRenderingContext2D, layer: Layer, path: VecPath, active: boolean) {
  const anchors = path.anchors;
  if (active && anchors.length >= 2) {
    ctx.beginPath();
    const s0 = screenOf(layer, anchors[0].x, anchors[0].y);
    ctx.moveTo(s0.x, s0.y);
    const n = path.closed ? anchors.length : anchors.length - 1;
    for (let i = 0; i < n; i++) {
      const p0 = anchors[i];
      const p1 = anchors[(i + 1) % anchors.length];
      const c1 = screenOf(layer, p0.outX, p0.outY);
      const c2 = screenOf(layer, p1.inX, p1.inY);
      const e = screenOf(layer, p1.x, p1.y);
      ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, e.x, e.y);
    }
    if (path.closed) ctx.closePath();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(0,0,0,.75)";
    ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,.9)";
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const handleIndexes = new Set<number>();
  if (selected?.path === path) handleIndexes.add(selected.index);
  if (building === path && anchors.length) {
    handleIndexes.add(anchors.length - 1);
    if (anchors.length >= 2) handleIndexes.add(anchors.length - 2);
  }

  for (const i of handleIndexes) {
    const a = anchors[i];
    if (!a) continue;
    for (const [hx, hy] of [[a.inX, a.inY], [a.outX, a.outY]] as const) {
      if (Math.hypot(hx - a.x, hy - a.y) < 0.5) continue;
      const p = screenOf(layer, a.x, a.y);
      const h = screenOf(layer, hx, hy);
      ctx.strokeStyle = "#7c5cff";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y); ctx.lineTo(h.x, h.y);
      ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.strokeStyle = "#7c5cff";
      ctx.beginPath();
      ctx.arc(h.x, h.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  anchors.forEach((a, i) => {
    const p = screenOf(layer, a.x, a.y);
    const sel = selected?.path === path && selected.index === i;
    const size = sel ? 8 : 6;
    ctx.fillStyle = sel ? "#7c5cff" : "#fff";
    ctx.strokeStyle = "#111";
    ctx.lineWidth = 1;
    ctx.fillRect(p.x - size / 2, p.y - size / 2, size, size);
    ctx.strokeRect(p.x - size / 2, p.y - size / 2, size, size);
  });

  if (building === path && anchors.length >= 2 && hover) {
    const first = screenOf(layer, anchors[0].x, anchors[0].y);
    const hp = hooks.toScreen(hover.x, hover.y);
    if (Math.hypot(first.x - hp.x, first.y - hp.y) <= 12) {
      ctx.strokeStyle = "#22d3ee";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(first.x, first.y, 10, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function drawRubber(ctx: CanvasRenderingContext2D) {
  if (!building || !hover) return;
  const layer = layerOf(building);
  if (!layer || !building.anchors.length) return;
  const last = building.anchors[building.anchors.length - 1];
  let lp = toLocal(layer, hover);
  if (mods.shift) lp = constrain45(last.x, last.y, lp.x, lp.y);
  const a = screenOf(layer, last.x, last.y);
  const c = screenOf(layer, last.outX, last.outY);
  const b = screenOf(layer, lp.x, lp.y);
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.bezierCurveTo(c.x, c.y, b.x, b.y, b.x, b.y);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255,255,255,.85)";
  ctx.setLineDash([5, 4]);
  ctx.stroke();
  ctx.strokeStyle = "rgba(0,0,0,.55)";
  ctx.lineDashOffset = 5;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;
}
