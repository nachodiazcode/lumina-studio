// Transformación libre (⌘T): mover, escalar y rotar una capa con manijas.
// Siempre se dibuja desde el original para no perder calidad entre ajustes.
import { createCanvas, ctx2d, type Layer } from "./doc";

export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move" | "rotate";
type Pt = { x: number; y: number };

const SIGNS: Record<Exclude<Handle, "move" | "rotate">, [number, number]> = {
  nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0],
};

const rot = (p: Pt, a: number): Pt => ({
  x: p.x * Math.cos(a) - p.y * Math.sin(a),
  y: p.x * Math.sin(a) + p.y * Math.cos(a),
});

interface State { cx: number; cy: number; sx: number; sy: number; angle: number }

export class FreeTransform {
  readonly layer: Layer;
  private readonly orig: HTMLCanvasElement;
  private readonly ox: number;
  private readonly oy: number;
  private readonly w: number;
  private readonly h: number;
  private readonly preview: HTMLCanvasElement;
  state: State;
  private drag: { handle: Handle; start: Pt; from: State } | null = null;

  constructor(layer: Layer) {
    this.layer = layer;
    this.orig = layer.canvas;
    this.ox = layer.x;
    this.oy = layer.y;
    this.w = layer.canvas.width;
    this.h = layer.canvas.height;
    this.preview = createCanvas(1, 1);
    this.state = { cx: layer.x + this.w / 2, cy: layer.y + this.h / 2, sx: 1, sy: 1, angle: 0 };
  }

  get changed() {
    const s = this.state;
    return s.sx !== 1 || s.sy !== 1 || s.angle !== 0 || s.cx !== this.ox + this.w / 2 || s.cy !== this.oy + this.h / 2;
  }

  /** Esquinas y puntos de control en coordenadas del documento. */
  points() {
    const { cx, cy, sx, sy, angle } = this.state;
    const hw = Math.abs(this.w * sx) / 2;
    const hh = Math.abs(this.h * sy) / 2;
    const at = (lx: number, ly: number) => { const p = rot({ x: lx, y: ly }, angle); return { x: cx + p.x, y: cy + p.y }; };
    const handles = {} as Record<Exclude<Handle, "move" | "rotate">, Pt>;
    for (const [k, [ix, iy]] of Object.entries(SIGNS)) handles[k as keyof typeof SIGNS] = at(ix * hw, iy * hh);
    return { corners: [handles.nw, handles.ne, handles.se, handles.sw], handles };
  }

  /** Qué manija hay bajo el puntero (posición en pantalla). */
  hit(screen: Pt, toScreen: (x: number, y: number) => Pt, toDocLocal: (p: Pt) => Pt): Handle | null {
    const { handles } = this.points();
    for (const [k, p] of Object.entries(handles)) {
      const s = toScreen(p.x, p.y);
      if (Math.hypot(s.x - screen.x, s.y - screen.y) <= 9) return k as Handle;
    }
    // ¿Dentro del rectángulo transformado?
    const d = toDocLocal(screen);
    const { cx, cy, sx, sy, angle } = this.state;
    const l = rot({ x: d.x - cx, y: d.y - cy }, -angle);
    const hw = Math.abs(this.w * sx) / 2;
    const hh = Math.abs(this.h * sy) / 2;
    if (Math.abs(l.x) <= hw && Math.abs(l.y) <= hh) return "move";
    return "rotate"; // fuera: rotar (como en Photoshop)
  }

  begin(handle: Handle, p: Pt) {
    this.drag = { handle, start: p, from: { ...this.state } };
  }

  update(p: Pt, opts: { shift: boolean; alt: boolean }) {
    if (!this.drag) return;
    const { handle, start, from } = this.drag;
    const s: State = { ...from };

    if (handle === "move") {
      s.cx = from.cx + p.x - start.x;
      s.cy = from.cy + p.y - start.y;
    } else if (handle === "rotate") {
      const a0 = Math.atan2(start.y - from.cy, start.x - from.cx);
      const a1 = Math.atan2(p.y - from.cy, p.x - from.cx);
      let a = from.angle + a1 - a0;
      if (opts.shift) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12); // pasos de 15°
      s.angle = a;
    } else {
      const [hx, hy] = SIGNS[handle];
      const fx = Math.sign(from.sx) || 1; // conservar volteos
      const fy = Math.sign(from.sy) || 1;
      const W = Math.abs(this.w * from.sx);
      const H = Math.abs(this.h * from.sy);
      const L = rot({ x: p.x - from.cx, y: p.y - from.cy }, -from.angle);
      let nW: number;
      let nH: number;
      let ax = 0;
      let ay = 0;
      if (opts.alt) {
        // Alt: escala desde el centro.
        nW = hx ? Math.abs(L.x) * 2 : W;
        nH = hy ? Math.abs(L.y) * 2 : H;
      } else {
        // Desde la manija opuesta (ancla).
        ax = (-hx * W) / 2;
        ay = (-hy * H) / 2;
        nW = hx ? (L.x - ax) * hx : W;
        nH = hy ? (L.y - ay) * hy : H;
      }
      // Las esquinas mantienen la proporción salvo con Shift (como Photoshop actual).
      if (hx && hy && !opts.shift) {
        const f = Math.max(nW / W, nH / H);
        nW = W * f;
        nH = H * f;
      }
      nW = Math.max(2, nW);
      nH = Math.max(2, nH);
      if (!opts.alt) {
        const c = rot({ x: hx ? ax + (hx * nW) / 2 : 0, y: hy ? ay + (hy * nH) / 2 : 0 }, from.angle);
        s.cx = from.cx + c.x;
        s.cy = from.cy + c.y;
      }
      s.sx = (fx * nW) / this.w;
      s.sy = (fy * nH) / this.h;
    }
    this.state = s;
    this.render();
  }

  end() { this.drag = null; }

  setScale(sx: number, sy: number) { this.state = { ...this.state, sx: Math.max(0.01, sx), sy: Math.max(0.01, sy) }; this.render(); }
  setAngle(deg: number) { this.state = { ...this.state, angle: (deg * Math.PI) / 180 }; this.render(); }
  flip(horizontal: boolean) {
    this.state = horizontal ? { ...this.state, sx: -this.state.sx } : { ...this.state, sy: -this.state.sy };
    this.render();
  }

  /** Dibuja la capa transformada (en el lienzo de vista previa). */
  render(target: HTMLCanvasElement = this.preview) {
    const { corners } = this.points();
    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    const minX = Math.floor(Math.min(...xs));
    const minY = Math.floor(Math.min(...ys));
    const w = Math.max(1, Math.ceil(Math.max(...xs)) - minX);
    const h = Math.max(1, Math.ceil(Math.max(...ys)) - minY);
    if (target.width !== w || target.height !== h) { target.width = w; target.height = h; }
    const ctx = ctx2d(target);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingQuality = "high";
    const { cx, cy, sx, sy, angle } = this.state;
    ctx.translate(cx - minX, cy - minY);
    ctx.rotate(angle);
    ctx.scale(sx, sy);
    ctx.drawImage(this.orig, -this.w / 2, -this.h / 2);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.layer.canvas = target;
    this.layer.x = minX;
    this.layer.y = minY;
    this.layer.touch();
  }

  /** Aplica: la capa se queda con un lienzo nuevo e independiente. */
  apply() {
    if (!this.changed) { this.cancel(); return false; }
    this.render(createCanvas(1, 1));
    return true;
  }

  cancel() {
    this.layer.canvas = this.orig;
    this.layer.x = this.ox;
    this.layer.y = this.oy;
    this.layer.touch();
  }
}
