import {
  type Adjustments,
  adjustmentsKey,
  applyAdjustments,
  defaultAdjustments,
  isIdentity,
} from "./adjustments";
import { clonePaths, mapPathPoints, type VecPath } from "./paths";

export type BlendMode = GlobalCompositeOperation;

export const BLEND_MODES: { value: BlendMode; label: string }[] = [
  { value: "source-over", label: "Normal" },
  { value: "multiply", label: "Multiplicar" },
  { value: "screen", label: "Trama" },
  { value: "overlay", label: "Superponer" },
  { value: "darken", label: "Oscurecer" },
  { value: "lighten", label: "Aclarar" },
  { value: "color-dodge", label: "Sobreexponer color" },
  { value: "color-burn", label: "Subexponer color" },
  { value: "hard-light", label: "Luz fuerte" },
  { value: "soft-light", label: "Luz suave" },
  { value: "difference", label: "Diferencia" },
  { value: "exclusion", label: "Exclusión" },
  { value: "hue", label: "Tono" },
  { value: "saturation", label: "Saturación" },
  { value: "color", label: "Color" },
  { value: "luminosity", label: "Luminosidad" },
];

export interface Rect { x: number; y: number; w: number; h: number }

export function createCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export const ctx2d = (c: HTMLCanvasElement) =>
  c.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D;

export function cloneCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = createCanvas(src.width, src.height);
  ctx2d(c).drawImage(src, 0, 0);
  return c;
}

let nextId = 1;
const PROXY_SIDE = 1100;

export const newUid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

export class Layer {
  id = nextId++;
  /** Identificador estable entre usuarios (colaboración en tiempo real). */
  uid = newUid();
  name: string;
  canvas: HTMLCanvasElement;
  x = 0;
  y = 0;
  visible = true;
  opacity = 1;
  blend: BlendMode = "source-over";
  adj: Adjustments = defaultAdjustments();
  /** Permite ocultar temporalmente los ajustes sin perderlos. */
  adjEnabled = true;
  /** Se incrementa cada vez que cambian los píxeles. */
  version = 0;
  /**
   * Trazados de la pluma, en coordenadas de esta capa.
   * Si está definido, la capa se vuelve a dibujar desde aquí al editarla.
   * `undefined` quiere decir que los píxeles ya no tienen un trazado editable
   * (por ejemplo, después de pintar encima con el pincel).
   */
  paths?: VecPath[];

  private cache: HTMLCanvasElement | null = null;
  private cacheKey = "";
  private proxy: HTMLCanvasElement | null = null;

  constructor(name: string, canvas: HTMLCanvasElement) {
    this.name = name;
    this.canvas = canvas;
  }

  get ctx() { return ctx2d(this.canvas); }

  touch() { this.version++; }

  get hasAdjustments() { return this.adjEnabled && !isIdentity(this.adj); }

  /**
   * Vista previa rápida: aplica los ajustes a una copia reducida (máx. PROXY_SIDE px).
   * Se usa mientras el usuario arrastra un control, pinta o transforma.
   */
  renderedFast(source: HTMLCanvasElement = this.canvas): HTMLCanvasElement {
    if (!this.hasAdjustments) return source;
    const s = Math.min(1, PROXY_SIDE / Math.max(source.width, source.height));
    if (s === 1) return this.rendered(source, true);
    const w = Math.max(1, Math.round(source.width * s));
    const h = Math.max(1, Math.round(source.height * s));
    if (!this.proxy || this.proxy.width !== w || this.proxy.height !== h) this.proxy = createCanvas(w, h);
    const pctx = ctx2d(this.proxy);
    pctx.globalCompositeOperation = "copy";
    pctx.drawImage(source, 0, 0, w, h);
    pctx.globalCompositeOperation = "source-over";
    const img = pctx.getImageData(0, 0, w, h);
    applyAdjustments(img, this.adj, s);
    pctx.putImageData(img, 0, 0);
    return this.proxy;
  }

  /** Devuelve el lienzo con los ajustes aplicados (cacheado). */
  rendered(source: HTMLCanvasElement = this.canvas, live = false): HTMLCanvasElement {
    if (!this.hasAdjustments) return source;
    const key = `${this.version}|${source.width}x${source.height}|${adjustmentsKey(this.adj)}`;
    if (!live && this.cache && this.cacheKey === key) return this.cache;
    const out = this.cache && this.cache.width === source.width && this.cache.height === source.height
      ? this.cache
      : createCanvas(source.width, source.height);
    const octx = ctx2d(out);
    const img = ctx2d(source).getImageData(0, 0, source.width, source.height);
    applyAdjustments(img, this.adj);
    octx.putImageData(img, 0, 0);
    this.cache = out;
    this.cacheKey = live ? "" : key;
    return out;
  }

  /** Convierte los ajustes en píxeles definitivos. */
  bakeAdjustments() {
    if (!this.hasAdjustments) { this.adj = defaultAdjustments(); this.adjEnabled = true; return; }
    const img = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
    applyAdjustments(img, this.adj);
    this.ctx.putImageData(img, 0, 0);
    this.adj = defaultAdjustments();
    this.touch();
  }
}

interface LayerSnapshot {
  id: number;
  uid: string;
  name: string;
  x: number;
  y: number;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  adj: Adjustments;
  adjEnabled: boolean;
  version: number;
  pixels: HTMLCanvasElement;
  paths?: VecPath[];
}

export interface Snapshot {
  label: string;
  width: number;
  height: number;
  activeId: number;
  layers: LayerSnapshot[];
}

/** Hook opcional para dibujar el trazo en curso sobre la capa activa. */
export type LiveOverlay = (layer: Layer) => HTMLCanvasElement | null;

export class Doc {
  width: number;
  height: number;
  layers: Layer[] = [];
  activeId = 0;
  selection: Rect | null = null;

  readonly composite: HTMLCanvasElement;
  history: Snapshot[] = [];
  historyIndex = -1;
  private readonly maxHistory = 40;

  constructor(width: number, height: number, composite: HTMLCanvasElement) {
    this.width = width;
    this.height = height;
    this.composite = composite;
    composite.width = width;
    composite.height = height;
  }

  get active(): Layer | undefined {
    return this.layers.find((l) => l.id === this.activeId) ?? this.layers[this.layers.length - 1];
  }

  addLayer(layer: Layer, above?: Layer) {
    const idx = above ? this.layers.indexOf(above) + 1 : this.layers.length;
    this.layers.splice(idx, 0, layer);
    this.activeId = layer.id;
    return layer;
  }

  newBlankLayer(name = `Capa ${this.layers.length + 1}`) {
    return this.addLayer(new Layer(name, createCanvas(this.width, this.height)), this.active);
  }

  removeLayer(layer: Layer) {
    if (this.layers.length <= 1) return;
    const idx = this.layers.indexOf(layer);
    this.layers.splice(idx, 1);
    this.activeId = this.layers[Math.max(0, idx - 1)].id;
  }

  duplicateLayer(layer: Layer) {
    const copy = new Layer(`${layer.name} copia`, cloneCanvas(layer.canvas));
    Object.assign(copy, { x: layer.x, y: layer.y, opacity: layer.opacity, blend: layer.blend, adj: { ...layer.adj }, adjEnabled: layer.adjEnabled });
    copy.paths = clonePaths(layer.paths);
    return this.addLayer(copy, layer);
  }

  moveLayer(layer: Layer, dir: 1 | -1) {
    const i = this.layers.indexOf(layer);
    const j = i + dir;
    if (j < 0 || j >= this.layers.length) return;
    [this.layers[i], this.layers[j]] = [this.layers[j], this.layers[i]];
  }

  /** Dibuja una lista de capas en un contexto del tamaño del documento. */
  private drawLayers(ctx: CanvasRenderingContext2D, layers: Layer[], live?: LiveOverlay, fast = false) {
    for (const l of layers) {
      if (!l.visible || l.opacity <= 0) continue;
      const base = live?.(l) ?? l.canvas;
      const src = fast ? l.renderedFast(base) : l.rendered(base, base !== l.canvas);
      ctx.globalAlpha = l.opacity;
      ctx.globalCompositeOperation = l.blend;
      // Si `src` es una vista previa reducida, se escala al tamaño real.
      ctx.drawImage(src, l.x, l.y, base.width, base.height);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  render(live?: LiveOverlay, fast = false) {
    const ctx = ctx2d(this.composite);
    ctx.imageSmoothingQuality = fast ? "low" : "high";
    ctx.clearRect(0, 0, this.width, this.height);
    this.drawLayers(ctx, this.layers, live, fast);
  }

  /** Composición de un estado del historial (para comparar antes/después). */
  renderSnapshot(index: number): HTMLCanvasElement | null {
    const snap = this.history[index];
    if (!snap) return null;
    const out = createCanvas(snap.width, snap.height);
    const ctx = ctx2d(out);
    for (const s of snap.layers) {
      if (!s.visible || s.opacity <= 0) continue;
      const l = new Layer(s.name, s.pixels);
      l.adj = { ...s.adj };
      l.adjEnabled = s.adjEnabled;
      ctx.globalAlpha = s.opacity;
      ctx.globalCompositeOperation = s.blend;
      ctx.drawImage(l.rendered(), s.x, s.y);
    }
    return out;
  }

  /** Imagen final acoplada (para exportar o enviar a la IA). */
  flatten(background?: string): HTMLCanvasElement {
    const out = createCanvas(this.width, this.height);
    const ctx = ctx2d(out);
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, this.width, this.height);
    }
    this.drawLayers(ctx, this.layers);
    return out;
  }

  mergeDown(layer: Layer) {
    const i = this.layers.indexOf(layer);
    if (i <= 0) return;
    const below = this.layers[i - 1];
    below.bakeAdjustments();
    // El resultado ocupa el área de ambas capas.
    const x0 = Math.min(below.x, layer.x);
    const y0 = Math.min(below.y, layer.y);
    const x1 = Math.max(below.x + below.canvas.width, layer.x + layer.canvas.width);
    const y1 = Math.max(below.y + below.canvas.height, layer.y + layer.canvas.height);
    const merged = createCanvas(x1 - x0, y1 - y0);
    const ctx = ctx2d(merged);
    ctx.drawImage(below.canvas, below.x - x0, below.y - y0);
    ctx.globalAlpha = layer.opacity;
    ctx.globalCompositeOperation = layer.blend;
    ctx.drawImage(layer.rendered(), layer.x - x0, layer.y - y0);
    below.canvas = merged;
    below.x = x0;
    below.y = y0;
    below.paths = undefined;
    below.touch();
    this.layers.splice(i, 1);
    this.activeId = below.id;
  }

  flattenAll() {
    const flat = new Layer("Fondo", this.flatten());
    this.layers = [flat];
    this.activeId = flat.id;
  }

  crop(r: Rect) {
    const rect = normalizeRect(r, this.width, this.height);
    if (!rect || rect.w < 2 || rect.h < 2) return false;
    for (const l of this.layers) { l.x -= rect.x; l.y -= rect.y; l.touch(); }
    this.resizeCanvas(rect.w, rect.h);
    this.selection = null;
    return true;
  }

  resizeCanvas(w: number, h: number) {
    this.width = Math.round(w);
    this.height = Math.round(h);
    this.composite.width = this.width;
    this.composite.height = this.height;
  }

  /** Rota 90° todo el documento. */
  rotate(dir: 1 | -1) {
    const W = this.width;
    const H = this.height;
    for (const l of this.layers) {
      const src = l.canvas;
      const w = src.width;
      const h = src.height;
      if (dir === 1) mapPathPoints(l.paths, (x, y) => ({ x: y, y: w - x }));
      else mapPathPoints(l.paths, (x, y) => ({ x: h - y, y: x }));
      const out = createCanvas(h, w);
      const ctx = ctx2d(out);
      ctx.translate(out.width / 2, out.height / 2);
      ctx.rotate((dir * Math.PI) / 2);
      ctx.drawImage(src, -src.width / 2, -src.height / 2);
      const { x, y } = l;
      if (dir === 1) { l.x = H - (y + h); l.y = x; }
      else { l.x = y; l.y = W - (x + w); }
      l.canvas = out;
      l.touch();
    }
    this.resizeCanvas(H, W);
    this.selection = null;
  }

  flip(horizontal: boolean) {
    for (const l of this.layers) {
      const src = l.canvas;
      const w = src.width;
      const h = src.height;
      if (horizontal) mapPathPoints(l.paths, (x, y) => ({ x: w - x, y }));
      else mapPathPoints(l.paths, (x, y) => ({ x, y: h - y }));
      const out = createCanvas(w, h);
      const ctx = ctx2d(out);
      if (horizontal) { ctx.translate(w, 0); ctx.scale(-1, 1); l.x = this.width - (l.x + w); }
      else { ctx.translate(0, h); ctx.scale(1, -1); l.y = this.height - (l.y + h); }
      ctx.drawImage(src, 0, 0);
      l.canvas = out;
      l.touch();
    }
  }

  resizeImage(w: number, h: number) {
    const sx = w / this.width;
    const sy = h / this.height;
    for (const l of this.layers) {
      mapPathPoints(l.paths, (x, y) => ({ x: x * sx, y: y * sy }));
      const out = createCanvas(l.canvas.width * sx, l.canvas.height * sy);
      const ctx = ctx2d(out);
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(l.canvas, 0, 0, out.width, out.height);
      l.canvas = out;
      l.x = Math.round(l.x * sx);
      l.y = Math.round(l.y * sy);
      l.touch();
    }
    this.resizeCanvas(w, h);
    this.selection = null;
  }

  // -------------------------------------------------------------------------
  // Historial (instantáneas; reutiliza píxeles de capas que no cambiaron)

  commit(label: string) {
    const prev = this.history[this.historyIndex];
    const layers: LayerSnapshot[] = this.layers.map((l) => {
      const old = prev?.layers.find((s) => s.id === l.id && s.version === l.version && s.pixels.width === l.canvas.width);
      return {
        id: l.id, uid: l.uid, name: l.name, x: l.x, y: l.y, visible: l.visible, opacity: l.opacity,
        blend: l.blend, adj: { ...l.adj }, adjEnabled: l.adjEnabled, version: l.version,
        pixels: old ? old.pixels : cloneCanvas(l.canvas),
        paths: clonePaths(l.paths),
      };
    });
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push({ label, width: this.width, height: this.height, activeId: this.activeId, layers });
    if (this.history.length > this.maxHistory) this.history.shift();
    this.historyIndex = this.history.length - 1;
  }

  restore(index: number) {
    const snap = this.history[index];
    if (!snap) return;
    this.historyIndex = index;
    this.resizeCanvas(snap.width, snap.height);
    this.layers = snap.layers.map((s) => {
      const l = new Layer(s.name, cloneCanvas(s.pixels));
      Object.assign(l, {
        id: s.id, uid: s.uid, x: s.x, y: s.y, visible: s.visible, opacity: s.opacity,
        blend: s.blend, adj: { ...s.adj }, adjEnabled: s.adjEnabled, version: s.version,
        paths: clonePaths(s.paths),
      });
      return l;
    });
    this.activeId = snap.activeId;
    this.selection = null;
  }

  undo() { if (this.historyIndex > 0) this.restore(this.historyIndex - 1); }
  redo() { if (this.historyIndex < this.history.length - 1) this.restore(this.historyIndex + 1); }
}

export function normalizeRect(r: Rect, maxW: number, maxH: number): Rect | null {
  let x = Math.round(Math.min(r.x, r.x + r.w));
  let y = Math.round(Math.min(r.y, r.y + r.h));
  let x2 = Math.round(Math.max(r.x, r.x + r.w));
  let y2 = Math.round(Math.max(r.y, r.y + r.h));
  x = Math.max(0, x); y = Math.max(0, y);
  x2 = Math.min(maxW, x2); y2 = Math.min(maxH, y2);
  if (x2 - x < 1 || y2 - y < 1) return null;
  return { x, y, w: x2 - x, h: y2 - y };
}
