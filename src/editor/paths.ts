// Trazados Bézier de la pluma. Coordenadas en el espacio de la capa.

export interface Anchor {
  x: number;
  y: number;
  inX: number;
  inY: number;
  outX: number;
  outY: number;
  /** Si es true, mover un asa refleja la otra. */
  smooth: boolean;
}

export interface VecPath {
  id: string;
  anchors: Anchor[];
  closed: boolean;
  stroke: string;
  strokeWidth: number;
  /** null = sin relleno. En un trazado abierto el relleno cierra la forma solo al pintar. */
  fill: string | null;
}

export function corner(x: number, y: number): Anchor {
  return { x, y, inX: x, inY: y, outX: x, outY: y, smooth: false };
}

export function clonePaths(paths: VecPath[] | undefined): VecPath[] | undefined {
  if (!paths) return undefined;
  return paths.map((p) => ({ ...p, fill: p.fill, anchors: p.anchors.map((a) => ({ ...a })) }));
}

export function mapPathPoints(paths: VecPath[] | undefined, fn: (x: number, y: number) => { x: number; y: number }) {
  if (!paths) return;
  for (const path of paths) {
    for (const a of path.anchors) {
      const p = fn(a.x, a.y);
      const i = fn(a.inX, a.inY);
      const o = fn(a.outX, a.outY);
      a.x = p.x; a.y = p.y;
      a.inX = i.x; a.inY = i.y;
      a.outX = o.x; a.outY = o.y;
    }
  }
}

export function constrain45(ax: number, ay: number, x: number, y: number) {
  const dx = x - ax;
  const dy = y - ay;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return { x, y };
  const step = Math.PI / 4;
  const ang = Math.round(Math.atan2(dy, dx) / step) * step;
  return { x: ax + Math.cos(ang) * len, y: ay + Math.sin(ang) * len };
}

export function reversePath(path: VecPath) {
  path.anchors.reverse();
  for (const a of path.anchors) {
    const ix = a.inX, iy = a.inY;
    a.inX = a.outX; a.inY = a.outY;
    a.outX = ix; a.outY = iy;
  }
}

function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function lerpP(a: { x: number; y: number }, b: { x: number; y: number }, t: number) {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
}

/** Parte el segmento `index` en `t` e inserta un ancla. Devuelve su índice. */
export function splitSegment(path: VecPath, index: number, t: number): number {
  const a = path.anchors;
  const p0 = a[index];
  const p1 = a[(index + 1) % a.length];
  const A = { x: p0.x, y: p0.y };
  const B = { x: p0.outX, y: p0.outY };
  const C = { x: p1.inX, y: p1.inY };
  const D = { x: p1.x, y: p1.y };
  const ab = lerpP(A, B, t);
  const bc = lerpP(B, C, t);
  const cd = lerpP(C, D, t);
  const abc = lerpP(ab, bc, t);
  const bcd = lerpP(bc, cd, t);
  const mid = lerpP(abc, bcd, t);
  p0.outX = ab.x; p0.outY = ab.y;
  p1.inX = cd.x; p1.inY = cd.y;
  a.splice(index + 1, 0, {
    x: mid.x, y: mid.y, inX: abc.x, inY: abc.y, outX: bcd.x, outY: bcd.y, smooth: true,
  });
  return index + 1;
}

export function bezierPoint(p0: Anchor, p1: Anchor, t: number) {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p0.outX + 3 * u * t * t * p1.inX + t * t * t * p1.x,
    y: u * u * u * p0.y + 3 * u * u * t * p0.outY + 3 * u * t * t * p1.inY + t * t * t * p1.y,
  };
}

/** Segmento más cercano. `index` es el ancla de origen. */
export function closestOnPath(path: VecPath, x: number, y: number): { index: number; t: number; dist: number } | null {
  const a = path.anchors;
  if (a.length < 2) return null;
  const n = path.closed ? a.length : a.length - 1;
  let best: { index: number; t: number; dist: number } | null = null;
  for (let i = 0; i < n; i++) {
    const p0 = a[i];
    const p1 = a[(i + 1) % a.length];
    for (let s = 1; s < 24; s++) {
      const t = s / 24;
      const q = bezierPoint(p0, p1, t);
      const d = Math.hypot(q.x - x, q.y - y);
      if (!best || d < best.dist) best = { index: i, t, dist: d };
    }
  }
  if (!best) return null;
  // Ajuste local del parámetro para insertar el punto donde se hizo clic.
  let t = best.t;
  const p0 = a[best.index];
  const p1 = a[(best.index + 1) % a.length];
  let span = 1 / 24;
  for (let k = 0; k < 6; k++) {
    const left = Math.max(0.02, t - span);
    const right = Math.min(0.98, t + span);
    const dl = Math.hypot(bezierPoint(p0, p1, left).x - x, bezierPoint(p0, p1, left).y - y);
    const dr = Math.hypot(bezierPoint(p0, p1, right).x - x, bezierPoint(p0, p1, right).y - y);
    t = dl < dr ? left : right;
    span /= 2;
  }
  const q = bezierPoint(p0, p1, t);
  return { index: best.index, t, dist: Math.hypot(q.x - x, q.y - y) };
}

export function tracePath(ctx: CanvasRenderingContext2D, path: VecPath) {
  const a = path.anchors;
  if (!a.length) return;
  ctx.beginPath();
  ctx.moveTo(a[0].x, a[0].y);
  const n = path.closed ? a.length : a.length - 1;
  for (let i = 0; i < n; i++) {
    const p0 = a[i];
    const p1 = a[(i + 1) % a.length];
    ctx.bezierCurveTo(p0.outX, p0.outY, p1.inX, p1.inY, p1.x, p1.y);
  }
  if (path.closed) ctx.closePath();
}

export function rasterizePaths(ctx: CanvasRenderingContext2D, w: number, h: number, paths: VecPath[]) {
  ctx.save();
  ctx.clearRect(0, 0, w, h);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const path of paths) {
    if (path.anchors.length < 2) continue;
    tracePath(ctx, path);
    if (path.fill) {
      ctx.fillStyle = path.fill;
      ctx.fill();
    }
    if (path.strokeWidth > 0) {
      ctx.strokeStyle = path.stroke;
      ctx.lineWidth = path.strokeWidth;
      ctx.stroke();
    }
  }
  ctx.restore();
}

function num(v: unknown, fallback: number) {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function sanitizePaths(input: unknown): VecPath[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: VecPath[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { anchors?: unknown }).anchors)) continue;
    const r = raw as Record<string, unknown>;
    const anchors: Anchor[] = [];
    for (const item of r.anchors as unknown[]) {
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      const x = num(a.x, NaN);
      const y = num(a.y, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      anchors.push({
        x, y,
        inX: num(a.inX, x), inY: num(a.inY, y),
        outX: num(a.outX, x), outY: num(a.outY, y),
        smooth: !!a.smooth,
      });
    }
    if (!anchors.length) continue;
    out.push({
      id: typeof r.id === "string" && r.id ? r.id : Math.random().toString(36).slice(2, 10),
      anchors,
      closed: !!r.closed,
      stroke: typeof r.stroke === "string" ? r.stroke : "#000000",
      strokeWidth: Math.max(0, Math.min(500, num(r.strokeWidth, 4))),
      fill: typeof r.fill === "string" ? r.fill : null,
    });
  }
  return out.length ? out : undefined;
}
