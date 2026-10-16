// Ajustes no destructivos por capa. Todo se calcula en JS puro sobre ImageData
// (ctx.filter no está disponible en Safari), así que funciona en cualquier navegador.

export interface Adjustments {
  exposure: number;
  brightness: number;
  contrast: number;
  highlights: number;
  shadows: number;
  saturation: number;
  vibrance: number;
  hue: number;
  temperature: number;
  tint: number;
  sharpen: number;
  blur: number;
  vignette: number;
  grain: number;
  grayscale: number;
  sepia: number;
  invert: boolean;
}

export type NumericAdjustment = Exclude<keyof Adjustments, "invert">;

export interface SliderDef {
  key: NumericAdjustment;
  label: string;
  min: number;
  max: number;
  group: "Luz" | "Color" | "Detalle" | "Efectos";
}

export const SLIDERS: SliderDef[] = [
  { key: "exposure", label: "Exposición", min: -100, max: 100, group: "Luz" },
  { key: "brightness", label: "Brillo", min: -100, max: 100, group: "Luz" },
  { key: "contrast", label: "Contraste", min: -100, max: 100, group: "Luz" },
  { key: "highlights", label: "Altas luces", min: -100, max: 100, group: "Luz" },
  { key: "shadows", label: "Sombras", min: -100, max: 100, group: "Luz" },
  { key: "temperature", label: "Temperatura", min: -100, max: 100, group: "Color" },
  { key: "tint", label: "Matiz verde/magenta", min: -100, max: 100, group: "Color" },
  { key: "saturation", label: "Saturación", min: -100, max: 100, group: "Color" },
  { key: "vibrance", label: "Intensidad", min: -100, max: 100, group: "Color" },
  { key: "hue", label: "Tono", min: -180, max: 180, group: "Color" },
  { key: "sharpen", label: "Enfoque", min: 0, max: 100, group: "Detalle" },
  { key: "blur", label: "Desenfoque", min: 0, max: 40, group: "Detalle" },
  { key: "vignette", label: "Viñeta", min: 0, max: 100, group: "Efectos" },
  { key: "grain", label: "Grano", min: 0, max: 100, group: "Efectos" },
  { key: "grayscale", label: "Blanco y negro", min: 0, max: 100, group: "Efectos" },
  { key: "sepia", label: "Sepia", min: 0, max: 100, group: "Efectos" },
];

export const defaultAdjustments = (): Adjustments => ({
  exposure: 0,
  brightness: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  saturation: 0,
  vibrance: 0,
  hue: 0,
  temperature: 0,
  tint: 0,
  sharpen: 0,
  blur: 0,
  vignette: 0,
  grain: 0,
  grayscale: 0,
  sepia: 0,
  invert: false,
});

export const PRESETS: Record<string, Partial<Adjustments>> = {
  Original: {},
  Vívido: { contrast: 18, vibrance: 40, saturation: 8, sharpen: 20 },
  Cinematográfico: { contrast: 22, highlights: -25, shadows: 10, temperature: -12, tint: 6, saturation: -12, vignette: 35 },
  Vintage: { contrast: -10, brightness: 6, temperature: 22, saturation: -25, sepia: 30, grain: 30, vignette: 40 },
  "B&N dramático": { grayscale: 100, contrast: 40, highlights: -20, shadows: -10, sharpen: 25, vignette: 30 },
  Cálido: { temperature: 35, tint: 5, vibrance: 15 },
  Frío: { temperature: -35, tint: -4, contrast: 8 },
  Mate: { contrast: -22, shadows: 30, saturation: -15, brightness: 5 },
  Película: { contrast: 12, highlights: -15, temperature: 8, saturation: -8, grain: 45, vignette: 20 },
};

export function sanitizeAdjustments(input: Partial<Adjustments>): Adjustments {
  const out = defaultAdjustments();
  for (const s of SLIDERS) {
    const v = Number(input[s.key]);
    if (Number.isFinite(v)) out[s.key] = Math.round(Math.min(s.max, Math.max(s.min, v)));
  }
  out.invert = Boolean(input.invert);
  return out;
}

export function isIdentity(a: Adjustments): boolean {
  if (a.invert) return false;
  return SLIDERS.every((s) => a[s.key] === 0);
}

export const adjustmentsKey = (a: Adjustments) => JSON.stringify(a);

// ---------------------------------------------------------------------------
// Operaciones espaciales

/** Desenfoque de caja separable en 3 pasadas (≈ gaussiano). Modifica `data` in-place. */
export function boxBlur(data: Uint8ClampedArray, w: number, h: number, radius: number) {
  const r = Math.max(1, Math.round(radius));
  const tmp = new Uint8ClampedArray(data.length);
  for (let pass = 0; pass < 3; pass++) {
    blurH(data, tmp, w, h, r);
    blurV(tmp, data, w, h, r);
  }
}

function blurH(src: Uint8ClampedArray, dst: Uint8ClampedArray, w: number, h: number, r: number) {
  const div = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let c = 0; c < 4; c++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += src[row + Math.min(w - 1, Math.max(0, i)) * 4 + c];
      for (let x = 0; x < w; x++) {
        dst[row + x * 4 + c] = acc / div;
        const add = Math.min(w - 1, x + r + 1);
        const sub = Math.max(0, x - r);
        acc += src[row + add * 4 + c] - src[row + sub * 4 + c];
      }
    }
  }
}

function blurV(src: Uint8ClampedArray, dst: Uint8ClampedArray, w: number, h: number, r: number) {
  const div = 2 * r + 1;
  const stride = w * 4;
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 4; c++) {
      const col = x * 4 + c;
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += src[Math.min(h - 1, Math.max(0, i)) * stride + col];
      for (let y = 0; y < h; y++) {
        dst[y * stride + col] = acc / div;
        const add = Math.min(h - 1, y + r + 1);
        const sub = Math.max(0, y - r);
        acc += src[add * stride + col] - src[sub * stride + col];
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pipeline principal

const hash = (x: number, y: number) => {
  let n = (x * 374761393 + y * 668265263) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
};

function hueMatrix(deg: number): number[] {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [
    0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
  ];
}

/**
 * Aplica los ajustes sobre una ImageData (in-place).
 * `scale` < 1 cuando se procesa una versión reducida (vista previa rápida),
 * para que el radio del desenfoque se vea igual que a tamaño completo.
 */
export function applyAdjustments(img: ImageData, a: Adjustments, scale = 1) {
  const { data, width: w, height: h } = img;

  if (a.blur > 0) boxBlur(data, w, h, Math.max(0.5, (a.blur / 2) * scale));
  if (a.sharpen > 0) {
    const blurred = new Uint8ClampedArray(data);
    boxBlur(blurred, w, h, 1);
    const amt = (a.sharpen / 100) * 1.6;
    for (let i = 0; i < data.length; i += 4) {
      data[i] += (data[i] - blurred[i]) * amt;
      data[i + 1] += (data[i + 1] - blurred[i + 1]) * amt;
      data[i + 2] += (data[i + 2] - blurred[i + 2]) * amt;
    }
  }

  const exposure = Math.pow(2, (a.exposure / 100) * 1.5);
  const bright = (a.brightness / 100) * 0.25;
  const c = a.contrast / 100;
  const contrast = c > 0 ? 1 + c * 1.5 : 1 + c;
  const temp = a.temperature / 100;
  const tint = a.tint / 100;
  const rMul = exposure * (1 + temp * 0.18) * (1 + tint * 0.06);
  const gMul = exposure * (1 - tint * 0.14);
  const bMul = exposure * (1 - temp * 0.18) * (1 + tint * 0.06);
  const hl = (a.highlights / 100) * 0.45;
  const sh = (a.shadows / 100) * 0.45;
  const sat = 1 + a.saturation / 100;
  const vib = a.vibrance / 100;
  const hm = a.hue !== 0 ? hueMatrix(a.hue) : null;
  const gray = a.grayscale / 100;
  const sepia = a.sepia / 100;
  const vig = a.vignette / 100;
  const grain = (a.grain / 100) * 0.22;
  const cx = w / 2;
  const cy = h / 2;
  const maxD = Math.sqrt(cx * cx + cy * cy);

  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      if (data[i + 3] === 0) continue;
      let r = (data[i] / 255) * rMul;
      let g = (data[i + 1] / 255) * gMul;
      let b = (data[i + 2] / 255) * bMul;

      if (hl !== 0 || sh !== 0) {
        const L = Math.min(1, Math.max(0, 0.299 * r + 0.587 * g + 0.114 * b));
        const d = hl * L * L + sh * (1 - L) * (1 - L);
        r += d; g += d; b += d;
      }

      r += bright; g += bright; b += bright;
      r = (r - 0.5) * contrast + 0.5;
      g = (g - 0.5) * contrast + 0.5;
      b = (b - 0.5) * contrast + 0.5;

      if (sat !== 1 || vib !== 0) {
        const L = 0.299 * r + 0.587 * g + 0.114 * b;
        const mx = Math.max(r, g, b);
        const mn = Math.min(r, g, b);
        const curSat = Math.min(1, Math.max(0, mx - mn));
        const f = sat * (1 + vib * (1 - curSat) * 1.2);
        r = L + (r - L) * f;
        g = L + (g - L) * f;
        b = L + (b - L) * f;
      }

      if (hm) {
        const nr = hm[0] * r + hm[1] * g + hm[2] * b;
        const ng = hm[3] * r + hm[4] * g + hm[5] * b;
        const nb = hm[6] * r + hm[7] * g + hm[8] * b;
        r = nr; g = ng; b = nb;
      }

      if (gray > 0) {
        const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r += (L - r) * gray; g += (L - g) * gray; b += (L - b) * gray;
      }

      if (sepia > 0) {
        const sr = 0.393 * r + 0.769 * g + 0.189 * b;
        const sg = 0.349 * r + 0.686 * g + 0.168 * b;
        const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        r += (sr - r) * sepia; g += (sg - g) * sepia; b += (sb - b) * sepia;
      }

      if (a.invert) { r = 1 - r; g = 1 - g; b = 1 - b; }

      if (vig > 0) {
        const dx = x - cx;
        const dy = y - cy;
        const d = Math.sqrt(dx * dx + dy * dy) / maxD;
        const t = Math.min(1, Math.max(0, (d - 0.35) / 0.75));
        const m = 1 - vig * t * t * (3 - 2 * t) * 0.85;
        r *= m; g *= m; b *= m;
      }

      if (grain > 0) {
        const n = (hash(x, y) - 0.5) * grain;
        r += n; g += n; b += n;
      }

      data[i] = r * 255;
      data[i + 1] = g * 255;
      data[i + 2] = b * 255;
    }
  }
}
