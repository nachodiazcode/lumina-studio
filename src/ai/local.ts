// Cliente del worker de IA local + utilidades que aplican sus resultados a capas.
import { boxBlur } from "../editor/adjustments";
import { createCanvas, ctx2d, type Layer } from "../editor/doc";

type Progress = (msg: string, pct?: number) => void;

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; onProgress?: Progress }>();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const msg = e.data;
      const p = pending.get(msg.id);
      if (!p) return;
      if (msg.type === "progress") p.onProgress?.("Descargando modelo…", msg.progress);
      else if (msg.type === "status") p.onProgress?.(msg.message);
      else if (msg.type === "done") { pending.delete(msg.id); p.resolve(msg); }
      else if (msg.type === "error") { pending.delete(msg.id); p.reject(new Error(msg.message)); }
    };
  }
  return worker;
}

const MAX_SIDE = 1024;

/** Reduce la capa para el modelo (los modelos trabajan a ~512–1024 px). */
function downscale(src: HTMLCanvasElement) {
  const s = Math.min(1, MAX_SIDE / Math.max(src.width, src.height));
  const c = createCanvas(src.width * s, src.height * s);
  const ctx = ctx2d(c);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return ctx.getImageData(0, 0, c.width, c.height);
}

function run(task: "background" | "depth", src: HTMLCanvasElement, onProgress?: Progress) {
  const img = downscale(src);
  const id = ++seq;
  return new Promise<{ data: Uint8ClampedArray; width: number; height: number }>((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    onProgress?.("Cargando modelo de IA…");
    getWorker().postMessage({ id, task, data: img.data, width: img.width, height: img.height }, [img.data.buffer]);
  });
}

/** Convierte una máscara de 1 canal en un canvas escalado al tamaño destino. */
function maskToCanvas(mask: { data: Uint8ClampedArray; width: number; height: number }, w: number, h: number) {
  const small = createCanvas(mask.width, mask.height);
  const sctx = ctx2d(small);
  const img = sctx.createImageData(mask.width, mask.height);
  for (let i = 0; i < mask.data.length; i++) {
    const v = mask.data[i];
    img.data[i * 4] = v; img.data[i * 4 + 1] = v; img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = v;
  }
  sctx.putImageData(img, 0, 0);
  const big = createCanvas(w, h);
  const bctx = ctx2d(big);
  bctx.imageSmoothingQuality = "high";
  bctx.drawImage(small, 0, 0, w, h);
  return big;
}

/** Devuelve la máscara del sujeto (alfa) al tamaño de la capa. */
export async function subjectMask(layer: Layer, onProgress?: Progress) {
  const res = await run("background", layer.canvas, onProgress);
  return maskToCanvas(res, layer.canvas.width, layer.canvas.height);
}

/** Quita el fondo de la capa in-place. */
export async function removeBackground(layer: Layer, onProgress?: Progress) {
  const mask = await subjectMask(layer, onProgress);
  const ctx = layer.ctx;
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  layer.touch();
}

const depthCache = new Map<string, Uint8ClampedArray>();

export async function depthMap(layer: Layer, onProgress?: Progress) {
  const key = `${layer.id}:${layer.version}:${layer.canvas.width}x${layer.canvas.height}`;
  const cached = depthCache.get(key);
  if (cached) return cached;
  const res = await run("depth", layer.canvas, onProgress);
  const c = maskToCanvas(res, layer.canvas.width, layer.canvas.height);
  const px = ctx2d(c).getImageData(0, 0, c.width, c.height).data;
  const depth = new Uint8ClampedArray(c.width * c.height);
  for (let i = 0; i < depth.length; i++) depth[i] = px[i * 4];
  depthCache.clear();
  depthCache.set(key, depth);
  return depth;
}

/**
 * Efecto retrato: desenfoca según la distancia al plano de enfoque.
 * focus: 0..1 (1 = lo más cercano) o null para auto (sujeto principal).
 */
export async function depthBlur(layer: Layer, strength: number, focus: number | null, onProgress?: Progress) {
  const depth = await depthMap(layer, onProgress);
  onProgress?.("Aplicando desenfoque…");
  const { width: w, height: h } = layer.canvas;
  const ctx = layer.ctx;
  const orig = ctx.getImageData(0, 0, w, h);
  const mid = new Uint8ClampedArray(orig.data);
  const far = new Uint8ClampedArray(orig.data);
  boxBlur(mid, w, h, Math.max(1, strength / 3));
  boxBlur(far, w, h, Math.max(1, strength));

  let f: number;
  if (focus === null) {
    // Auto: percentil 90 de la profundidad ≈ sujeto en primer plano.
    const hist = new Uint32Array(256);
    for (let i = 0; i < depth.length; i++) hist[depth[i]]++;
    let acc = 0;
    let p = 255;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > depth.length * 0.1) { p = v; break; } }
    f = p / 255;
  } else f = focus;

  const out = orig.data;
  for (let i = 0; i < depth.length; i++) {
    const dist = Math.abs(depth[i] / 255 - f);
    const t = Math.min(1, Math.max(0, (dist - 0.06) / 0.4));
    const j = i * 4;
    if (t <= 0) continue;
    if (t < 0.5) {
      const k = t * 2;
      for (let c = 0; c < 4; c++) out[j + c] = out[j + c] + (mid[j + c] - out[j + c]) * k;
    } else {
      const k = (t - 0.5) * 2;
      for (let c = 0; c < 4; c++) out[j + c] = mid[j + c] + (far[j + c] - mid[j + c]) * k;
    }
  }
  ctx.putImageData(orig, 0, 0);
  layer.touch();
}
