import "./style.css";
import {
  BLEND_MODES,
  Doc,
  Layer,
  cloneCanvas,
  createCanvas,
  ctx2d,
  normalizeRect,
  type BlendMode,
  type Rect,
} from "./editor/doc";
import {
  PRESETS,
  SLIDERS,
  applyAdjustments,
  defaultAdjustments,
  isIdentity,
  sanitizeAdjustments,
} from "./editor/adjustments";
import { FreeTransform, type Handle } from "./editor/transform";
import { deserialize, fromFile, loadAutosave, saveAutosave, serialize, toFile } from "./editor/project";
import { depthBlur, removeBackground, subjectMask } from "./ai/local";
import { askAssistant, type AiAction, type ChatTurn } from "./ai/assistant";
import { Collab, PEER_COLORS, ROOM_RE, newRoomId, type CollabHost } from "./collab/collab";
import {
  initPen,
  penApplyStyle,
  penBusy,
  penCancel,
  penClose,
  penConsumeUndo,
  penDeleteSelection,
  penDraw,
  penFinish,
  penIsBuilding,
  penPointerDown,
  penPointerMove,
  penPointerUp,
  penReset,
} from "./editor/pen";
import { brushPressure, coalesced, isEraserTip, isGhostMouse, isPalmTouch, noteTablet, tabletActive } from "./editor/stylus";

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

const viewport = $("#viewport");
const stage = $("#stage");
const compositeCanvas = $<HTMLCanvasElement>("#composite");
const overlay = $<HTMLCanvasElement>("#overlay");
const octx = overlay.getContext("2d")!;
const textEditor = $<HTMLTextAreaElement>("#text-editor");
const fileInput = $<HTMLInputElement>("#file-input");

const MAX_SIDE = 4096;

// ---------------------------------------------------------------------------
// Estado

type ToolId = "move" | "marquee" | "crop" | "brush" | "pen" | "eraser" | "clone" | "fill" | "text" | "eyedropper" | "hand";

let doc: Doc | null = null;
let zoom = 1;
let panX = 0;
let panY = 0;
let tool: ToolId = "brush";
let primary = "#7c5cff";
let secondary = "#ffffff";
let busy = false;
let spaceHeld = false;
let altHeld = false;
let pointerDoc: { x: number; y: number } | null = null;
let cropRect: Rect | null = null;
let cloneSource: { x: number; y: number } | null = null;
let cloneOffset: { x: number; y: number } | null = null;
let placeNextAsLayer = false;
let transform: FreeTransform | null = null;
let comparing = false;
let collab: Collab | null = null;
const chatHistory: ChatTurn[] = [];

const opts = {
  size: 40,
  hardness: 70,
  opacity: 100,
  tolerance: 32,
  contiguous: true,
  font: "Inter, system-ui, sans-serif",
  fontSize: 72,
  bold: true,
  penWidth: 6,
  penFill: false,
  smoothing: 0,
};
let smoothingTouched = false;
let tabletAnnounced = false;
let smoothCursor: { x: number; y: number } | null = null;

const TOOLS: { id: ToolId; label: string; key: string; icon: string }[] = [
  { id: "move", label: "Mover", key: "V", icon: '<path d="M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3"/>' },
  { id: "marquee", label: "Marco rectangular", key: "M", icon: '<rect x="4" y="4" width="16" height="16" stroke-dasharray="3 3"/>' },
  { id: "crop", label: "Recortar", key: "C", icon: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>' },
  { id: "brush", label: "Pincel", key: "B", icon: '<path d="M18.4 2.6a2 2 0 0 1 3 3L12 15l-3-3z"/><path d="M9 12c-2 0-4 1.5-4 4 0 1.5-1 3-3 3 2 2 5 3 8 1 2-1.3 2-3.5 2-5"/>' },
  { id: "pen", label: "Pluma", key: "P", icon: '<path d="M12 19 19 12 22 15 15 22 12 19z"/><path d="M18 13 16.5 5.5 2 2l3.5 14.5L13 18l5-5z"/><path d="m2 2 7.6 7.6"/><circle cx="11" cy="11" r="2"/>' },
  { id: "eraser", label: "Borrador", key: "E", icon: '<path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l10-10a1 1 0 0 1 1.4 0l5.6 5.6a1 1 0 0 1 0 1.4L13 19"/><path d="M22 21H7"/><path d="m5 11 9 9"/>' },
  { id: "clone", label: "Tampón de clonar (Alt+clic = origen)", key: "S", icon: '<path d="M5 22h14"/><path d="M19.3 14.6c0-1.6-1.3-2.6-2.8-2.6H7.5C6 12 4.7 13 4.7 14.6V18h14.6z"/><path d="M15 12V8.5a3 3 0 1 0-6 0V12"/>' },
  { id: "fill", label: "Bote de pintura", key: "G", icon: '<path d="m19 11-8-8-8.6 8.6a2 2 0 0 0 0 2.8l5.2 5.2c.8.8 2 .8 2.8 0L19 11z"/><path d="m5 2 5 5"/><path d="M2 13h15"/><path d="M22 20a2 2 0 1 1-4 0c0-1.6 1.7-2.4 2-4 .3 1.6 2 2.4 2 4z"/>' },
  { id: "text", label: "Texto", key: "T", icon: '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>' },
  { id: "eyedropper", label: "Cuentagotas", key: "I", icon: '<path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4z"/>' },
  { id: "hand", label: "Mano", key: "H", icon: '<path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-6-2.4l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15"/>' },
];

// ---------------------------------------------------------------------------
// Utilidades de UI

let toastTimer = 0;
function toast(msg: string) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), 2600);
}

function setBusy(text: string | null, pct?: number) {
  const el = $("#busy");
  if (text === null) { el.hidden = true; return; }
  el.hidden = false;
  $("#busy-text").textContent = text;
  $("#busy-bar").style.width = pct === undefined ? "0%" : `${Math.round(pct)}%`;
  ($("#busy-bar").parentElement as HTMLElement).style.visibility = pct === undefined ? "hidden" : "visible";
}

async function withBusy<T>(label: string, fn: (progress: (m: string, p?: number) => void) => Promise<T>) {
  if (busy) { toast("Espera a que termine la operación actual"); return; }
  busy = true;
  setBusy(label);
  try {
    return await fn((m, p) => setBusy(m, p));
  } catch (err) {
    console.error(err);
    toast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    busy = false;
    setBusy(null);
  }
}

function requireDoc(): Doc | null {
  if (!doc) toast("Abre una imagen o crea un documento primero");
  return doc;
}

const hexToRgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
};
const rgbToHex = (r: number, g: number, b: number) =>
  "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");

// ---------------------------------------------------------------------------
// Render

let renderQueued = false;
let renderFast = true;
/**
 * `fast` = vista previa a resolución reducida para los ajustes, mientras el
 * usuario arrastra. Al soltar se pide un render normal a calidad completa.
 */
function requestRender(fast = false) {
  if (!fast) renderFast = false;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const f = renderFast;
    renderFast = true;
    doc?.render(liveStroke, f);
    drawOverlay();
  });
}

function applyView() {
  stage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  stage.classList.toggle("pixelated", zoom >= 2);
  $("#st-zoom").textContent = `${Math.round(zoom * 100)}%`;
  drawOverlay();
}

function fitView() {
  if (!doc) return;
  const r = viewport.getBoundingClientRect();
  const m = 40;
  zoom = Math.min(1, (r.width - m * 2) / doc.width, (r.height - m * 2) / doc.height);
  zoom = Math.max(0.02, zoom);
  panX = (r.width - doc.width * zoom) / 2;
  panY = (r.height - doc.height * zoom) / 2;
  applyView();
}

function zoomAt(factor: number, cx?: number, cy?: number) {
  const r = viewport.getBoundingClientRect();
  const x = cx ?? r.width / 2;
  const y = cy ?? r.height / 2;
  const nz = Math.min(32, Math.max(0.02, zoom * factor));
  panX = x - (x - panX) * (nz / zoom);
  panY = y - (y - panY) * (nz / zoom);
  zoom = nz;
  applyView();
}

function toDoc(e: { clientX: number; clientY: number }) {
  const r = viewport.getBoundingClientRect();
  return { x: (e.clientX - r.left - panX) / zoom, y: (e.clientY - r.top - panY) / zoom };
}
const toScreen = (x: number, y: number) => ({ x: panX + x * zoom, y: panY + y * zoom });

function resizeOverlay() {
  const dpr = window.devicePixelRatio || 1;
  const r = viewport.getBoundingClientRect();
  overlay.width = Math.round(r.width * dpr);
  overlay.height = Math.round(r.height * dpr);
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOverlay();
}

let antsOffset = 0;
function drawOverlay() {
  const r = viewport.getBoundingClientRect();
  octx.clearRect(0, 0, r.width, r.height);
  if (!doc) return;

  const rectPath = (rc: Rect) => {
    const a = toScreen(rc.x, rc.y);
    octx.beginPath();
    octx.rect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(rc.w * zoom), Math.round(rc.h * zoom));
  };

  // Contorno de la capa activa con la herramienta mover
  if (tool === "move" && doc.active && !transform) {
    const l = doc.active;
    rectPath({ x: l.x, y: l.y, w: l.canvas.width, h: l.canvas.height });
    octx.strokeStyle = "rgba(34,211,238,.8)";
    octx.setLineDash([]);
    octx.lineWidth = 1;
    octx.stroke();
  }

  if (doc.selection) {
    const s = normalizeRect(doc.selection, doc.width, doc.height);
    if (s) {
      rectPath(s);
      octx.lineWidth = 1;
      octx.setLineDash([5, 5]);
      octx.strokeStyle = "#000";
      octx.lineDashOffset = antsOffset;
      octx.stroke();
      octx.strokeStyle = "#fff";
      octx.lineDashOffset = antsOffset + 5;
      octx.stroke();
      octx.setLineDash([]);
    }
  }

  if (cropRect) {
    const c = normalizeRect(cropRect, doc.width, doc.height);
    if (c) {
      const a = toScreen(c.x, c.y);
      const w = c.w * zoom;
      const h = c.h * zoom;
      octx.fillStyle = "rgba(0,0,0,.55)";
      octx.beginPath();
      octx.rect(0, 0, r.width, r.height);
      octx.rect(a.x, a.y, w, h);
      octx.fill("evenodd");
      octx.strokeStyle = "rgba(255,255,255,.35)";
      octx.beginPath();
      for (let i = 1; i < 3; i++) {
        octx.moveTo(a.x + (w * i) / 3, a.y); octx.lineTo(a.x + (w * i) / 3, a.y + h);
        octx.moveTo(a.x, a.y + (h * i) / 3); octx.lineTo(a.x + w, a.y + (h * i) / 3);
      }
      octx.stroke();
      octx.strokeStyle = "#fff";
      octx.lineWidth = 1.5;
      octx.strokeRect(a.x, a.y, w, h);
      octx.font = "12px system-ui";
      octx.fillStyle = "#fff";
      octx.fillText(`${c.w} × ${c.h}  ·  Enter para aplicar`, a.x + 4, a.y - 6);
    }
  }

  if (transform) {
    const { corners, handles } = transform.points();
    octx.setLineDash([]);
    octx.lineWidth = 1;
    octx.strokeStyle = "#22d3ee";
    octx.beginPath();
    corners.forEach((c, i) => {
      const sp = toScreen(c.x, c.y);
      if (i) octx.lineTo(sp.x, sp.y); else octx.moveTo(sp.x, sp.y);
    });
    octx.closePath();
    octx.stroke();
    for (const h of Object.values(handles)) {
      const sp = toScreen(h.x, h.y);
      octx.fillStyle = "#fff";
      octx.fillRect(sp.x - 4, sp.y - 4, 8, 8);
      octx.strokeRect(sp.x - 4.5, sp.y - 4.5, 9, 9);
    }
    const st = transform.state;
    const top = toScreen(handles.n.x, handles.n.y);
    const label = `${Math.round(Math.abs(st.sx) * 100)}% × ${Math.round(Math.abs(st.sy) * 100)}%  ·  ${Math.round((st.angle * 180) / Math.PI)}°`;
    octx.font = "12px system-ui";
    const tw = octx.measureText(label).width;
    octx.fillStyle = "rgba(15,16,20,.85)";
    octx.fillRect(top.x - tw / 2 - 6, top.y - 30, tw + 12, 20);
    octx.fillStyle = "#fff";
    octx.fillText(label, top.x - tw / 2, top.y - 16);
  }

  // Cursor de pincel: círculo del tamaño real + cruz central (siempre visible,
  // aunque el pincel sea diminuto o el zoom muy bajo).
  if (pointerDoc && usesBrushCursor() && !(tool === "clone" && altHeld)) {
    const p = toScreen(pointerDoc.x, pointerDoc.y);
    const x = Math.round(p.x) + 0.5;
    const y = Math.round(p.y) + 0.5;
    const rad = (opts.size / 2) * zoom;
    const ring = (color: string, r: number) => {
      octx.strokeStyle = color;
      octx.beginPath(); octx.arc(x, y, r, 0, Math.PI * 2); octx.stroke();
    };
    const cross = (color: string, w: number) => {
      octx.strokeStyle = color;
      octx.lineWidth = w;
      octx.beginPath();
      octx.moveTo(x - 5, y); octx.lineTo(x + 5, y);
      octx.moveTo(x, y - 5); octx.lineTo(x, y + 5);
      octx.stroke();
    };
    octx.setLineDash([]);
    if (rad >= 4) {
      octx.lineWidth = 1;
      ring("rgba(0,0,0,.75)", rad + 1);
      ring("rgba(255,255,255,.95)", rad);
    }
    cross("rgba(0,0,0,.75)", 3);
    cross("rgba(255,255,255,.95)", 1);
  }

  if (tool === "clone" && cloneSource) {
    let src = cloneSource;
    if (stroke && cloneOffset && pointerDoc) src = { x: pointerDoc.x + cloneOffset.x, y: pointerDoc.y + cloneOffset.y };
    const p = toScreen(src.x, src.y);
    octx.strokeStyle = "#22d3ee";
    octx.lineWidth = 1.5;
    octx.beginPath();
    octx.moveTo(p.x - 8, p.y); octx.lineTo(p.x + 8, p.y);
    octx.moveTo(p.x, p.y - 8); octx.lineTo(p.x, p.y + 8);
    octx.stroke();
  }

  if (tool === "pen") penDraw(octx);

  collab?.drawOverlay(octx, toScreen, zoom);
}

setInterval(() => {
  if (doc?.selection) { antsOffset = (antsOffset + 1) % 10; drawOverlay(); }
}, 90);

// ---------------------------------------------------------------------------
// Documento

function setDoc(d: Doc, label: string, fromRemote = false) {
  penReset();
  transform = null;
  setCompare(false);
  doc = d;
  cropRect = null;
  cloneSource = null;
  cloneOffset = null;
  $("#welcome").hidden = true;
  stage.hidden = false;
  d.commit(label);
  fitView();
  refreshAll();
  renderPresets();
  renderOptions();
  updateCursor();
  if (!fromRemote) collab?.localChange(label);
}

function newDocument(w: number, h: number, bg: string) {
  const d = new Doc(w, h, compositeCanvas);
  const base = createCanvas(w, h);
  if (bg !== "transparent") {
    const c = ctx2d(base);
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);
  }
  d.addLayer(new Layer(bg === "transparent" ? "Capa 1" : "Fondo", base));
  setDoc(d, "Nuevo documento");
}

async function imageToCanvas(src: Blob): Promise<HTMLCanvasElement> {
  const bmp = await createImageBitmap(src);
  const s = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = createCanvas(bmp.width * s, bmp.height * s);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  if (s < 1) toast(`Imagen reducida a ${c.width}×${c.height} para mantener el rendimiento`);
  return c;
}

async function openBlob(blob: Blob, name = "Imagen", asLayer = false) {
  const canvas = await imageToCanvas(blob);
  if (asLayer && doc) {
    const l = new Layer(name, canvas);
    l.x = Math.round((doc.width - canvas.width) / 2);
    l.y = Math.round((doc.height - canvas.height) / 2);
    doc.addLayer(l, doc.active);
    doc.commit("Colocar imagen");
    refreshAll();
    return;
  }
  const d = new Doc(canvas.width, canvas.height, compositeCanvas);
  d.addLayer(new Layer("Fondo", canvas));
  setDoc(d, "Abrir imagen");
}

async function loadSample() {
  await withBusy("Descargando foto de ejemplo…", async () => {
    try {
      const res = await fetch("https://picsum.photos/id/64/1600/1067");
      if (!res.ok) throw new Error();
      await openBlob(await res.blob(), "Fondo");
    } catch {
      // Sin red: genera un paisaje procedural.
      const c = createCanvas(1600, 1000);
      const ctx = ctx2d(c);
      const sky = ctx.createLinearGradient(0, 0, 0, 1000);
      sky.addColorStop(0, "#1e3a8a"); sky.addColorStop(0.55, "#f59e0b"); sky.addColorStop(1, "#7c2d12");
      ctx.fillStyle = sky; ctx.fillRect(0, 0, 1600, 1000);
      ctx.fillStyle = "#fde68a"; ctx.beginPath(); ctx.arc(1100, 560, 90, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#1c1917";
      ctx.beginPath(); ctx.moveTo(0, 1000); ctx.lineTo(0, 700); ctx.lineTo(400, 480); ctx.lineTo(760, 720); ctx.lineTo(1150, 520); ctx.lineTo(1600, 760); ctx.lineTo(1600, 1000); ctx.fill();
      c.toBlob((b) => b && openBlob(b, "Fondo"));
    }
  });
}

function exportImage(type: "png" | "jpg" | "webp") {
  const d = requireDoc();
  if (!d) return;
  const mime = type === "jpg" ? "image/jpeg" : `image/${type}`;
  const flat = d.flatten(type === "jpg" ? "#ffffff" : undefined);
  flat.toBlob((blob) => {
    if (!blob) return toast("No se pudo exportar");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `lumina-${Date.now()}.${type}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`Exportado ${type.toUpperCase()} (${d.width}×${d.height})`);
  }, mime, 0.92);
}

function commit(label: string) {
  doc?.commit(label);
  refreshAll();
  scheduleAutosave();
  collab?.localChange(label);
}

/** Tras deshacer, rehacer o saltar en el historial. */
function afterHistoryJump(label: string) {
  penReset();
  refreshAll();
  scheduleAutosave();
  collab?.localChange(label);
}

// Autoguardado: guarda el proyecto con capas en IndexedDB tras cada cambio.
let autosaveTimer = 0;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(async () => {
    if (!doc) return;
    if (stroke || drag || transform || busy || penBusy()) return scheduleAutosave();
    try {
      await saveAutosave(await serialize(doc));
      $("#st-msg").textContent = `Guardado automáticamente · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    } catch (err) {
      console.warn("Autoguardado falló", err);
    }
  }, 1500);
}

async function saveProjectFile() {
  const d = requireDoc();
  if (!d) return;
  await withBusy("Guardando proyecto…", async () => {
    const blob = await toFile(await serialize(d));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `proyecto-${new Date().toISOString().slice(0, 10)}.lumina`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast("Proyecto guardado con todas sus capas");
  });
}

async function openProjectFile(file: Blob) {
  await withBusy("Abriendo proyecto…", async () => {
    setDoc(await deserialize(await fromFile(file), compositeCanvas), "Abrir proyecto");
  });
}

/** Evita perder trabajo al reemplazar el documento. */
const confirmReplace = () =>
  collab && doc
    ? confirm("Estás en una sala compartida: esto reemplazará el documento para todas las personas conectadas. ¿Continuar?")
    : !doc || doc.history.length <= 1 || confirm("¿Reemplazar el documento actual? Si quieres conservarlo, guárdalo antes como proyecto (⇧⌘S).");

// ---------------------------------------------------------------------------
// Transformación libre

function startTransform() {
  if (tool === "pen") penFinish(true);
  const d = requireDoc();
  const l = d?.active;
  if (!d || !l || transform) return;
  if (!l.visible) return toast("La capa activa está oculta");
  cropRect = null;
  transform = new FreeTransform(l);
  renderOptions();
  updateCursor();
  drawOverlay();
}

function applyTransform() {
  if (!transform) return;
  const layer = doc?.active;
  const changed = transform.apply();
  if (changed && layer) layer.paths = undefined;
  transform = null;
  renderOptions();
  updateCursor();
  if (changed) commit("Transformación libre");
  else requestRender();
}

function cancelTransform() {
  if (!transform) return;
  transform.cancel();
  transform = null;
  renderOptions();
  updateCursor();
  requestRender();
}

function syncTransformOptions() {
  if (!transform) return;
  const st = transform.state;
  const vals: Record<string, number> = {
    sx: Math.round(Math.abs(st.sx) * 1000) / 10,
    sy: Math.round(Math.abs(st.sy) * 1000) / 10,
    angle: Math.round(((st.angle * 180) / Math.PI) * 10) / 10,
  };
  document.querySelectorAll<HTMLInputElement>("[data-tf]").forEach((i) => {
    if (document.activeElement !== i) i.value = String(vals[i.dataset.tf!]);
  });
}

// ---------------------------------------------------------------------------
// Comparar con el original (mantener presionado)

const compareCanvas = $<HTMLCanvasElement>("#compare");
function setCompare(on: boolean) {
  if (!doc || on === comparing) return;
  if (on) {
    const snap = doc.renderSnapshot(0);
    if (!snap) return;
    compareCanvas.width = doc.width;
    compareCanvas.height = doc.height;
    const ctx = ctx2d(compareCanvas);
    ctx.clearRect(0, 0, doc.width, doc.height);
    // Si la imagen se recortó o rotó, el original se muestra completo y centrado.
    const s = Math.min(doc.width / snap.width, doc.height / snap.height);
    ctx.drawImage(snap, (doc.width - snap.width * s) / 2, (doc.height - snap.height * s) / 2, snap.width * s, snap.height * s);
  }
  comparing = on;
  compareCanvas.hidden = !on;
  compositeCanvas.style.visibility = on ? "hidden" : "";
  $("#compare-badge").hidden = !on;
}
const compareBtn = $("#compare-btn");
compareBtn.addEventListener("pointerdown", () => setCompare(true));
compareBtn.addEventListener("pointerup", () => setCompare(false));
compareBtn.addEventListener("pointerleave", () => setCompare(false));

function refreshAll() {
  renderLayers();
  syncLayerProps();
  syncSliders();
  renderHistory();
  updateStatus();
  requestRender();
}

function updateStatus() {
  $("#st-size").textContent = doc ? `${doc.width} × ${doc.height} px` : "—";
}

// ---------------------------------------------------------------------------
// Barra de herramientas y opciones

function renderToolbar() {
  const tb = $("#toolbar");
  tb.innerHTML = "";
  const groups: ToolId[][] = [
    ["move", "marquee", "crop"],
    ["brush", "pen", "eraser", "clone", "fill"],
    ["text", "eyedropper", "hand"],
  ];
  groups.forEach((ids, gi) => {
    if (gi) tb.insertAdjacentHTML("beforeend", '<div class="tool-sep"></div>');
    for (const id of ids) {
      const t = TOOLS.find((x) => x.id === id)!;
    const b = document.createElement("button");
    b.className = `tool${t.id === tool ? " active" : ""}`;
    b.title = `${t.label} (${t.key})`;
    b.innerHTML = `<svg viewBox="0 0 24 24">${t.icon}</svg>`;
    b.onclick = () => setTool(t.id);
    tb.append(b);
    }
  });
  tb.insertAdjacentHTML(
    "beforeend",
    `<div class="swatches">
      <label class="swatch primary" style="background:${primary}" title="Color principal"><input type="color" id="c-primary" value="${primary}"></label>
      <label class="swatch secondary" style="background:${secondary}" title="Color secundario"><input type="color" id="c-secondary" value="${secondary}"></label>
    </div>
    <button class="swap-colors" id="swap-colors" title="Intercambiar (X)">⇄</button>`,
  );
  $<HTMLInputElement>("#c-primary").oninput = (e) => setColors((e.target as HTMLInputElement).value, secondary, false);
  $<HTMLInputElement>("#c-secondary").oninput = (e) => setColors(primary, (e.target as HTMLInputElement).value, false);
  $<HTMLInputElement>("#c-primary").addEventListener("change", () => { if (tool === "pen") penApplyStyle(true); });
  $<HTMLInputElement>("#c-secondary").addEventListener("change", () => { if (tool === "pen") penApplyStyle(true); });
  $("#swap-colors").onclick = () => setColors(secondary, primary);
}

function setColors(p: string, s: string, rerender = true) {
  primary = p;
  secondary = s;
  if (rerender) renderToolbar();
  else {
    ($(".swatch.primary") as HTMLElement).style.background = p;
    ($(".swatch.secondary") as HTMLElement).style.background = s;
  }
  if (!textEditor.hidden) textEditor.style.color = primary;
  if (tool === "pen") penApplyStyle(rerender);
}

const CURSORS: Record<ToolId, string> = {
  move: "move", marquee: "crosshair", crop: "crosshair", brush: "none", pen: "crosshair", eraser: "none", clone: "none", // el overlay dibuja el pincel

  fill: "crosshair", text: "text", eyedropper: "crosshair", hand: "grab",
};

function setTool(t: ToolId) {
  if (!textEditor.hidden) commitText();
  if (transform) applyTransform();
  if (tool === "pen") penFinish(true);
  if (tool === "crop" && t !== "crop") { cropRect = null; }
  tool = t;
  renderToolbar();
  renderOptions();
  updateCursor();
  drawOverlay();
}

/** Herramientas que dibujan su propio cursor (círculo del pincel) en el overlay. */
const usesBrushCursor = () => !!doc && !transform && !spaceHeld && ["brush", "eraser", "clone"].includes(tool);

function updateCursor(e?: { clientX: number; clientY: number }) {
  let c: string;
  if (!doc) c = "default"; // pantalla de bienvenida: nunca ocultar el puntero
  else if (spaceHeld) c = "grab";
  else if (transform) c = e ? transformCursor(transformHit(e) ?? "move") : "move";
  else if (tool === "clone" && altHeld) c = "copy";
  else c = CURSORS[tool];
  viewport.style.cursor = c;
}

function renderOptions() {
  const el = $("#options");
  if (transform) {
    el.innerHTML = `<span class="opt"><b>Transformación libre</b></span>
      <label class="opt">Ancho <input type="number" data-tf="sx" step="1" min="1">%</label>
      <label class="opt">Alto <input type="number" data-tf="sy" step="1" min="1">%</label>
      <label class="opt">Ángulo <input type="number" data-tf="angle" step="1">°</label>
      <button class="btn" data-cmd="transform-flip-h" title="Voltear horizontal">⇋</button>
      <button class="btn" data-cmd="transform-flip-v" title="Voltear vertical">⇵</button>
      <button class="btn primary" data-cmd="transform-apply">Aplicar ↵</button>
      <button class="btn" data-cmd="transform-cancel">Cancelar</button>
      <span class="hint">Esquinas: escalar (⇧ libre · ⌥ desde el centro) · fuera del cuadro: rotar (⇧ = 15°)</span>`;
    el.querySelectorAll<HTMLInputElement>("[data-tf]").forEach((input) => {
      input.addEventListener("change", () => {
        if (!transform) return;
        const v = Number(input.value);
        if (!Number.isFinite(v)) return;
        const st = transform.state;
        if (input.dataset.tf === "angle") transform.setAngle(v);
        else if (input.dataset.tf === "sx") transform.setScale((Math.sign(st.sx) || 1) * v / 100, st.sy);
        else transform.setScale(st.sx, (Math.sign(st.sy) || 1) * v / 100);
        requestRender();
      });
    });
    syncTransformOptions();
    return;
  }
  const t = TOOLS.find((x) => x.id === tool)!;
  const range = (key: "size" | "hardness" | "opacity" | "tolerance" | "fontSize" | "penWidth" | "smoothing", label: string, min: number, max: number, unit = "") =>
    `<label class="opt">${label} <input type="range" data-opt="${key}" min="${min}" max="${max}" value="${opts[key]}"><b data-out="${key}">${opts[key]}${unit}</b></label>`;
  let html = `<span class="opt"><b>${t.label.split(" (")[0]}</b></span>`;
  switch (tool) {
    case "brush":
    case "eraser":
    case "clone":
      html += range("size", "Tamaño", 1, 500, "px") + range("hardness", "Dureza", 0, 100, "%") + range("opacity", "Opacidad", 1, 100, "%") + range("smoothing", "Suavizado", 0, 100, "%");
      if (tool === "clone") html += `<span class="hint">Alt + clic para fijar el origen</span>`;
      else html += `<span class="hint">[ ] tamaño · la presión del lápiz cambia el grosor · botón lateral: borrar</span>`;
      break;
    case "pen":
      html += range("penWidth", "Trazo", 1, 200, "px") +
        `<label class="opt"><input type="checkbox" data-opt="penFill" ${opts.penFill ? "checked" : ""}> Relleno</label>` +
        `<button class="btn" data-cmd="pen-close">Cerrar</button>` +
        `<button class="btn" data-cmd="pen-delete">Quitar punto</button>` +
        `<span class="hint">Clic: esquina · arrastrar: curva · ⌥ rompe el asa · ⇧ 45° · clic en el inicio cierra · Enter confirma · Esc cancela · ⌘ arrastra el trazado</span>`;
      break;
    case "fill":
      html += range("tolerance", "Tolerancia", 0, 255) + range("opacity", "Opacidad", 1, 100, "%") +
        `<label class="opt"><input type="checkbox" data-opt="contiguous" ${opts.contiguous ? "checked" : ""}> Contiguo</label>`;
      break;
    case "text":
      html += `<label class="opt">Fuente <select data-opt="font">
        ${["Inter, system-ui, sans-serif", "Georgia, serif", "'Courier New', monospace", "Impact, sans-serif", "'Brush Script MT', cursive"]
          .map((f) => `<option value="${f}" ${f === opts.font ? "selected" : ""}>${f.split(",")[0].replace(/'/g, "")}</option>`).join("")}
        </select></label>` +
        range("fontSize", "Tamaño", 8, 400, "px") +
        `<label class="opt"><input type="checkbox" data-opt="bold" ${opts.bold ? "checked" : ""}> Negrita</label>
        <span class="hint">Clic en el lienzo para escribir · ⌘Enter para confirmar</span>`;
      break;
    case "marquee":
      html += `<button class="btn" data-cmd="crop-selection">Recortar</button>
        <button class="btn" data-cmd="fill-selection">Rellenar</button>
        <button class="btn" data-cmd="clear-selection">Borrar</button>
        <button class="btn" data-cmd="deselect">Deseleccionar</button>`;
      break;
    case "crop":
      html += `<button class="btn primary" data-cmd="crop-apply">Aplicar recorte</button>
        <button class="btn" data-cmd="crop-cancel">Cancelar</button>
        <span class="hint">Arrastra para definir el área · Enter aplica · Esc cancela</span>`;
      break;
    case "move":
      html += `<span class="hint">Arrastra para mover la capa activa · flechas para desplazar 1px (⇧ = 10px)</span>`;
      break;
    case "eyedropper":
      html += `<span class="hint">Clic para tomar el color de la imagen</span>`;
      break;
    case "hand":
      html += `<span class="hint">Arrastra para desplazar · rueda/pellizco con ⌘ o Ctrl para zoom</span>`;
      break;
  }
  el.innerHTML = html;
  el.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-opt]").forEach((input) => {
    input.addEventListener("input", () => {
      const key = input.dataset.opt as keyof typeof opts;
      if (input instanceof HTMLInputElement && input.type === "checkbox") (opts as any)[key] = input.checked;
      else if (input instanceof HTMLSelectElement) (opts as any)[key] = input.value;
      else (opts as any)[key] = Number(input.value);
      const out = el.querySelector(`[data-out="${key}"]`);
      if (out) {
        const unit = key === "size" || key === "fontSize" || key === "penWidth" ? "px" : key === "tolerance" ? "" : "%";
        out.textContent = `${opts[key]}${unit}`;
      }
      if (key === "smoothing") smoothingTouched = true;
      if (tool === "pen" && (key === "penWidth" || key === "penFill")) penApplyStyle(false);
      if (!textEditor.hidden) styleTextEditor();
      drawOverlay();
    });
    input.addEventListener("change", () => {
      if (tool === "pen" && (input.dataset.opt === "penWidth" || input.dataset.opt === "penFill")) penApplyStyle(true);
    });
  });
}

// ---------------------------------------------------------------------------
// Pinceles (pincel, borrador, tampón)

interface Stroke {
  layer: Layer;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  mode: "brush" | "eraser" | "clone";
  last: { x: number; y: number };
  pressure: number;
  /** Último punto real del lápiz, antes del suavizado. */
  raw: { x: number; y: number };
  source?: HTMLCanvasElement;
}
let stroke: Stroke | null = null;
const scratch = createCanvas(1, 1);
const dabCanvas = createCanvas(1, 1);

function liveStroke(l: Layer): HTMLCanvasElement | null {
  if (!stroke || stroke.layer !== l) return null;
  if (scratch.width !== l.canvas.width || scratch.height !== l.canvas.height) {
    scratch.width = l.canvas.width;
    scratch.height = l.canvas.height;
  }
  const c = ctx2d(scratch);
  c.globalCompositeOperation = "copy";
  c.drawImage(l.canvas, 0, 0);
  c.globalAlpha = opts.opacity / 100;
  c.globalCompositeOperation = stroke.mode === "eraser" ? "destination-out" : "source-over";
  c.drawImage(stroke.canvas, 0, 0);
  c.globalAlpha = 1;
  c.globalCompositeOperation = "source-over";
  return scratch;
}

/** El suavizado va un poco por detrás del lápiz para quitar el temblor de la Bamboo. */
function stabilized(p: { x: number; y: number }) {
  const amount = opts.smoothing / 100;
  if (amount <= 0 || !smoothCursor) {
    smoothCursor = { x: p.x, y: p.y };
    return { x: p.x, y: p.y };
  }
  const follow = 1 - Math.min(0.9, amount * 0.85);
  smoothCursor = {
    x: smoothCursor.x + (p.x - smoothCursor.x) * follow,
    y: smoothCursor.y + (p.y - smoothCursor.y) * follow,
  };
  return { x: smoothCursor.x, y: smoothCursor.y };
}

function announceTablet(e: PointerEvent) {
  noteTablet(e);
  if (tabletAnnounced || !tabletActive()) return;
  tabletAnnounced = true;
  if (!smoothingTouched && opts.smoothing === 0) opts.smoothing = 28;
  toast("Tableta detectada. El pincel usa la presión; el botón lateral del lápiz borra y el central desplaza.");
  if (tool === "brush" || tool === "eraser" || tool === "clone") renderOptions();
}

function showStylus(e: PointerEvent) {
  const el = $("#st-pen");
  const penLike = e.pointerType === "pen" || (tabletActive() && e.pointerType === "mouse" && e.pressure > 0 && Math.abs(e.pressure - 0.5) > 0.04);
  if (!penLike) {
    if (e.pointerType === "mouse" && !stroke) el.hidden = true;
    return;
  }
  el.hidden = false;
  const pct = e.pressure > 0 ? Math.round(Math.min(1, e.pressure) * 100) : 0;
  el.textContent = pct > 0 ? `Lápiz ${pct}%` : "Lápiz";
}

function beginStroke(p: { x: number; y: number }, pressure: number, modeOverride?: Stroke["mode"]) {
  const d = doc!;
  const layer = d.active;
  if (!layer) return;
  if (!layer.visible) { toast("La capa activa está oculta"); return; }
  const mode = modeOverride ?? (tool as Stroke["mode"]);
  if (mode === "clone") {
    if (!cloneSource) { toast("Alt + clic para fijar el origen del tampón"); return; }
    if (!cloneOffset) cloneOffset = { x: cloneSource.x - p.x, y: cloneSource.y - p.y };
  }
  const c = createCanvas(layer.canvas.width, layer.canvas.height);
  const ctx = ctx2d(c);
  if (d.selection) {
    const s = normalizeRect(d.selection, d.width, d.height);
    if (s) { ctx.beginPath(); ctx.rect(s.x - layer.x, s.y - layer.y, s.w, s.h); ctx.clip(); }
  }
  stroke = {
    layer, canvas: c, ctx, mode,
    last: { x: p.x - layer.x, y: p.y - layer.y },
    pressure,
    raw: p,
    source: mode === "clone" ? cloneCanvas(layer.canvas) : undefined,
  };
  smoothCursor = { x: p.x, y: p.y };
  dab(stroke.last.x, stroke.last.y, pressure);
  requestRender(true);
  collab?.strokePoint(mode, primary, opts.size, p);
}

function dab(x: number, y: number, pressure: number) {
  if (!stroke) return;
  const size = Math.max(0.6, opts.size * pressure);
  const r = size / 2;
  const d = Math.ceil(size) + 2;
  if (dabCanvas.width !== d) { dabCanvas.width = d; dabCanvas.height = d; }
  const dc = ctx2d(dabCanvas);
  dc.globalCompositeOperation = "source-over";
  dc.clearRect(0, 0, d, d);
  const cx = d / 2;
  const grad = dc.createRadialGradient(cx, cx, 0, cx, cx, r);
  const hard = Math.min(0.99, opts.hardness / 100);
  const [cr, cg, cb] = hexToRgb(primary);
  const col = (a: number) => `rgba(${cr},${cg},${cb},${a})`;
  grad.addColorStop(0, col(1));
  grad.addColorStop(hard, col(1));
  grad.addColorStop(1, col(0));
  if (stroke.mode === "clone" && stroke.source && cloneOffset) {
    dc.drawImage(stroke.source, -(x + cloneOffset.x - cx), -(y + cloneOffset.y - cx));
    dc.globalCompositeOperation = "destination-in";
  }
  dc.fillStyle = grad;
  dc.beginPath();
  dc.arc(cx, cx, r, 0, Math.PI * 2);
  dc.fill();
  stroke.ctx.drawImage(dabCanvas, x - cx, y - cx);
}

function continueStroke(p: { x: number; y: number }, pressure: number) {
  if (!stroke) return;
  const x = p.x - stroke.layer.x;
  const y = p.y - stroke.layer.y;
  const { last } = stroke;
  const dist = Math.hypot(x - last.x, y - last.y);
  // El paso no depende de la presión: si no, un toque leve abre huecos en el trazo.
  const step = Math.max(0.75, opts.size * 0.07);
  if (dist < step * 0.35) return;
  const n = Math.max(1, Math.floor(dist / step));
  const from = stroke.pressure;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    dab(last.x + (x - last.x) * t, last.y + (y - last.y) * t, from + (pressure - from) * t);
  }
  stroke.last = { x, y };
  stroke.pressure = pressure;
  requestRender(true);
  collab?.strokePoint(stroke.mode, primary, opts.size, p);
}

function endStroke() {
  if (!stroke) return;
  if (opts.smoothing > 0 && stroke.raw) {
    const target = stroke.raw;
    for (let i = 0; i < 5; i++) continueStroke(stabilized(target), stroke.pressure);
  }
  const { layer, canvas, mode } = stroke;
  const ctx = layer.ctx;
  ctx.globalAlpha = opts.opacity / 100;
  ctx.globalCompositeOperation = mode === "eraser" ? "destination-out" : "source-over";
  ctx.drawImage(canvas, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  // Pintar encima funde el trazado vectorial en píxeles: si no, el siguiente
  // retoque de la pluma borraría esta pincelada al redibujar desde las curvas.
  layer.paths = undefined;
  layer.touch();
  stroke = null;
  smoothCursor = null;
  collab?.strokeEnd();
  commit({ brush: "Pincel", eraser: "Borrador", clone: "Tampón de clonar" }[mode]);
}

// ---------------------------------------------------------------------------
// Bote de pintura

function floodFill(p: { x: number; y: number }) {
  const d = doc!;
  const layer = d.active;
  if (!layer) return;
  const w = layer.canvas.width;
  const h = layer.canvas.height;
  const sx = Math.floor(p.x - layer.x);
  const sy = Math.floor(p.y - layer.y);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;
  let bx0 = 0, by0 = 0, bx1 = w, by1 = h;
  if (d.selection) {
    const s = normalizeRect(d.selection, d.width, d.height);
    if (s) {
      bx0 = Math.max(0, s.x - layer.x); by0 = Math.max(0, s.y - layer.y);
      bx1 = Math.min(w, s.x + s.w - layer.x); by1 = Math.min(h, s.y + s.h - layer.y);
      if (sx < bx0 || sy < by0 || sx >= bx1 || sy >= by1) return;
    }
  }
  const img = layer.ctx.getImageData(0, 0, w, h);
  const px = img.data;
  const i0 = (sy * w + sx) * 4;
  const tr = px[i0], tg = px[i0 + 1], tb = px[i0 + 2], ta = px[i0 + 3];
  const tol = opts.tolerance;
  const match = (i: number) =>
    Math.abs(px[i] - tr) <= tol && Math.abs(px[i + 1] - tg) <= tol && Math.abs(px[i + 2] - tb) <= tol && Math.abs(px[i + 3] - ta) <= tol;
  const [fr, fg, fb] = hexToRgb(primary);
  const a = opts.opacity / 100;
  const mark = new Uint8Array(w * h);

  if (opts.contiguous) {
    const stack = [sx, sy];
    while (stack.length) {
      const y = stack.pop()!;
      let x = stack.pop()!;
      while (x >= bx0 && !mark[y * w + x] && match((y * w + x) * 4)) x--;
      x++;
      let up = false, down = false;
      while (x < bx1 && !mark[y * w + x] && match((y * w + x) * 4)) {
        mark[y * w + x] = 1;
        if (y > by0) {
          const m = !mark[(y - 1) * w + x] && match(((y - 1) * w + x) * 4);
          if (m && !up) { stack.push(x, y - 1); up = true; } else if (!m) up = false;
        }
        if (y < by1 - 1) {
          const m = !mark[(y + 1) * w + x] && match(((y + 1) * w + x) * 4);
          if (m && !down) { stack.push(x, y + 1); down = true; } else if (!m) down = false;
        }
        x++;
      }
    }
  } else {
    for (let y = by0; y < by1; y++) for (let x = bx0; x < bx1; x++) if (match((y * w + x) * 4)) mark[y * w + x] = 1;
  }

  for (let i = 0; i < mark.length; i++) {
    if (!mark[i]) continue;
    const j = i * 4;
    const da = px[j + 3] / 255;
    const oa = a + da * (1 - a);
    if (oa <= 0) continue;
    px[j] = (fr * a + px[j] * da * (1 - a)) / oa;
    px[j + 1] = (fg * a + px[j + 1] * da * (1 - a)) / oa;
    px[j + 2] = (fb * a + px[j + 2] * da * (1 - a)) / oa;
    px[j + 3] = oa * 255;
  }
  layer.ctx.putImageData(img, 0, 0);
  layer.paths = undefined;
  layer.touch();
  commit("Bote de pintura");
}

// ---------------------------------------------------------------------------
// Texto

let textPos: { x: number; y: number } | null = null;

function styleTextEditor() {
  if (!textPos) return;
  const s = toScreen(textPos.x, textPos.y);
  Object.assign(textEditor.style, {
    left: `${s.x}px`,
    top: `${s.y}px`,
    fontFamily: opts.font,
    fontSize: `${opts.fontSize * zoom}px`,
    fontWeight: opts.bold ? "700" : "400",
    color: primary,
  });
  textEditor.style.height = "auto";
  textEditor.style.width = "auto";
  textEditor.style.height = `${textEditor.scrollHeight}px`;
  textEditor.style.width = `${Math.max(40, textEditor.scrollWidth + 4)}px`;
}

function openTextEditor(p: { x: number; y: number }) {
  textPos = p;
  textEditor.value = "";
  textEditor.hidden = false;
  styleTextEditor();
  setTimeout(() => textEditor.focus(), 0);
}

function commitText() {
  const value = textEditor.value.replace(/\s+$/, "");
  textEditor.hidden = true;
  const d = doc;
  if (!d || !textPos || !value) { textPos = null; return; }
  const l = new Layer(`T: ${value.slice(0, 18)}`, createCanvas(d.width, d.height));
  const ctx = l.ctx;
  ctx.font = `${opts.bold ? "700" : "400"} ${opts.fontSize}px ${opts.font}`;
  ctx.fillStyle = primary;
  ctx.textBaseline = "top";
  value.split("\n").forEach((line, i) => ctx.fillText(line, textPos!.x, textPos!.y + i * opts.fontSize * 1.2));
  l.touch();
  d.addLayer(l, d.active);
  textPos = null;
  commit("Texto");
}

textEditor.addEventListener("input", styleTextEditor);
textEditor.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") { textEditor.value = ""; commitText(); }
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commitText(); }
});
textEditor.addEventListener("blur", () => { if (!textEditor.hidden) commitText(); });

// ---------------------------------------------------------------------------
// Interacción con el lienzo

type Drag =
  | { kind: "pan"; sx: number; sy: number; px: number; py: number }
  | { kind: "move"; sx: number; sy: number; lx: number; ly: number; layer: Layer }
  | { kind: "rect"; target: "selection" | "crop"; sx: number; sy: number }
  | { kind: "rectmove"; target: "selection" | "crop"; sx: number; sy: number; rect: Rect }
  | { kind: "transform" };
let drag: Drag | null = null;

// Pellizco (dos dedos) para zoom y desplazamiento en pantallas táctiles.
const touches = new Map<number, { x: number; y: number }>();
let pinch: { dist: number; cx: number; cy: number } | null = null;
function pinchInfo() {
  const [a, b] = [...touches.values()];
  const r = viewport.getBoundingClientRect();
  return { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2 - r.left, cy: (a.y + b.y) / 2 - r.top };
}

const inRect = (p: { x: number; y: number }, r: Rect | null) =>
  !!r && p.x >= r.x && p.y >= r.y && p.x <= r.x + r.w && p.y <= r.y + r.h;

// Flecha curva para rotar (como en Photoshop), con contorno para verse sobre cualquier fondo.
const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
  '<g stroke="#000" stroke-width="4"><path d="M5 12a7 7 0 1 1 7 7"/><path d="M9 19h3v-3"/></g>' +
  '<g stroke="#fff" stroke-width="1.6"><path d="M5 12a7 7 0 1 1 7 7"/><path d="M9 19h3v-3"/></g></svg>',
)}") 12 12, crosshair`;
const RESIZE_CURSORS = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"];
const HANDLE_ANGLE: Partial<Record<Handle, number>> = { e: 0, se: 45, s: 90, sw: 135, w: 180, nw: 225, n: 270, ne: 315 };

/** Cursor de cada manija, girado según el ángulo actual de la transformación. */
function transformCursor(h: Handle) {
  if (h === "move") return "move";
  if (h === "rotate") return ROTATE_CURSOR;
  const deg = HANDLE_ANGLE[h]! + (transform!.state.angle * 180) / Math.PI;
  return RESIZE_CURSORS[((Math.round(deg / 45) % 4) + 4) % 4];
}
function transformHit(e: { clientX: number; clientY: number }) {
  const r = viewport.getBoundingClientRect();
  return transform!.hit(
    { x: e.clientX - r.left, y: e.clientY - r.top },
    toScreen,
    (sp) => ({ x: (sp.x - panX) / zoom, y: (sp.y - panY) / zoom }),
  );
}

let activePointer: number | null = null;
let activePointerType = "";
/** Chrome manda pointerrawupdate además de pointermove. Firefox (donde se usa la Bamboo) no. */
let sawRawPen = false;

function onCanvasPointer(e: PointerEvent) {
  return e.target === viewport || e.target === overlay || stage.contains(e.target as Node);
}

function dropStroke() {
  if (!stroke) return;
  stroke = null;
  smoothCursor = null;
  requestRender();
}

function paintStroke(e: PointerEvent) {
  if (!stroke || (activePointer !== null && e.pointerId !== activePointer)) return;
  for (const ev of coalesced(e)) {
    noteTablet(ev);
    const raw = toDoc(ev);
    stroke.raw = raw;
    continueStroke(stabilized(raw), brushPressure(ev));
  }
}

function onPointerMove(e: PointerEvent) {
  if (!doc) return;
  if (sawRawPen && e.pointerType === "pen" && e.type === "pointermove") return;
  if (isGhostMouse(e)) return;
  if (isPalmTouch(e) && !touches.has(e.pointerId)) return;
  if (activePointer !== null && e.pointerId !== activePointer && (stroke || drag || penBusy())) return;

  if (e.pointerType === "pen" || e.pointerType === "mouse") announceTablet(e);
  showStylus(e);
  const p = toDoc(e);
  pointerDoc = p;
  $("#st-pos").textContent = `${Math.round(p.x)}, ${Math.round(p.y)}`;
  if (e.pointerType !== "touch") collab?.setCursor(p);

  if (touches.has(e.pointerId)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && touches.size === 2) {
      const now = pinchInfo();
      panX += now.cx - pinch.cx;
      panY += now.cy - pinch.cy;
      if (pinch.dist > 0) zoomAt(now.dist / pinch.dist, now.cx, now.cy);
      else applyView();
      pinch = now;
      return;
    }
  }

  if (transform && !drag) {
    updateCursor(e);
    return;
  }

  if (stroke) { paintStroke(e); return; }

  if (tool === "pen" && !drag) {
    penPointerMove(p, { shift: e.shiftKey, alt: e.altKey });
    return;
  }
  if (!drag) { drawOverlay(); return; }

  switch (drag.kind) {
    case "pan":
      panX = drag.px + (e.clientX - drag.sx);
      panY = drag.py + (e.clientY - drag.sy);
      applyView();
      break;
    case "move":
      drag.layer.x = Math.round(drag.lx + p.x - drag.sx);
      drag.layer.y = Math.round(drag.ly + p.y - drag.sy);
      requestRender();
      break;
    case "transform":
      transform?.update(p, { shift: e.shiftKey, alt: e.altKey });
      syncTransformOptions();
      requestRender(true);
      break;
    case "rectmove": {
      const r = { ...drag.rect, x: Math.round(drag.rect.x + p.x - drag.sx), y: Math.round(drag.rect.y + p.y - drag.sy) };
      if (drag.target === "selection") doc.selection = r; else cropRect = r;
      drawOverlay();
      break;
    }
    case "rect": {
      let w = p.x - drag.sx;
      let h = p.y - drag.sy;
      if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w) * m; h = Math.sign(h) * m; }
      const r = { x: drag.sx, y: drag.sy, w, h };
      if (drag.target === "selection") doc.selection = r; else cropRect = r;
      drawOverlay();
      break;
    }
  }
}

viewport.addEventListener("pointerdown", (e) => {
  if (!onCanvasPointer(e)) return;
  if (!doc) return;
  if (isPalmTouch(e)) return;
  if (isGhostMouse(e)) return;
  if (e.pointerType !== "mouse") e.preventDefault();

  if (activePointer !== null && e.pointerId !== activePointer) {
    // El driver de la Bamboo a veces manda el clic de ratón un instante antes que el lápiz.
    if (e.pointerType === "pen" && activePointerType === "mouse" && (stroke || drag)) {
      dropStroke();
      drag = null;
      activePointer = null;
    } else if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) {
        dropStroke();
        drag = null;
        pinch = pinchInfo();
      }
      return;
    } else return;
  }

  if (!textEditor.hidden) { commitText(); return; }
  closeMenus();
  announceTablet(e);
  showStylus(e);
  try { viewport.setPointerCapture(e.pointerId); } catch { /* el puntero ya se soltó */ }
  activePointer = e.pointerId;
  activePointerType = e.pointerType;
  const p = toDoc(e);
  pointerDoc = p;

  if (e.pointerType === "touch") {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) {
      dropStroke();
      drag = null;
      pinch = pinchInfo();
      return;
    }
    if (touches.size > 2) return;
  }

  if (e.button === 1 || spaceHeld || tool === "hand") {
    drag = { kind: "pan", sx: e.clientX, sy: e.clientY, px: panX, py: panY };
    viewport.style.cursor = "grabbing";
    return;
  }
  // Botón lateral (clic derecho) o punta de borrar: borra, sin menú contextual.
  if (e.button === 2 || isEraserTip(e)) {
    if (tool === "brush" || tool === "eraser") beginStroke(p, brushPressure(e), "eraser");
    return;
  }
  if (e.button !== 0) return;
  const pressure = brushPressure(e);

  if (transform) {
    const handle = transformHit(e);
    if (handle) { transform.begin(handle, p); drag = { kind: "transform" }; }
    return;
  }

  switch (tool) {
    case "move": {
      const layer = doc.active;
      if (layer) drag = { kind: "move", sx: p.x, sy: p.y, lx: layer.x, ly: layer.y, layer };
      break;
    }
    case "marquee": {
      const sel = doc.selection && normalizeRect(doc.selection, doc.width, doc.height);
      if (sel && inRect(p, sel) && !e.shiftKey) {
        drag = { kind: "rectmove", target: "selection", sx: p.x, sy: p.y, rect: sel };
        break;
      }
      drag = { kind: "rect", target: "selection", sx: p.x, sy: p.y };
      doc.selection = { x: p.x, y: p.y, w: 0, h: 0 };
      break;
    }
    case "crop": {
      const c = cropRect && normalizeRect(cropRect, doc.width, doc.height);
      if (c && inRect(p, c)) {
        drag = { kind: "rectmove", target: "crop", sx: p.x, sy: p.y, rect: c };
        break;
      }
      drag = { kind: "rect", target: "crop", sx: p.x, sy: p.y };
      cropRect = { x: p.x, y: p.y, w: 0, h: 0 };
      break;
    }
    case "clone":
      if (e.altKey) {
        cloneSource = { x: p.x, y: p.y };
        cloneOffset = null;
        toast("Origen del tampón fijado");
        drawOverlay();
        break;
      }
      beginStroke(p, pressure);
      break;
    case "brush":
    case "eraser":
      beginStroke(p, pressure);
      break;
    case "pen":
      penPointerDown(p, { shift: e.shiftKey, alt: e.altKey, meta: e.metaKey || e.ctrlKey, detail: e.detail });
      break;
    case "fill":
      floodFill(p);
      break;
    case "eyedropper": {
      const x = Math.floor(p.x), y = Math.floor(p.y);
      if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) break;
      const [r, g, b] = ctx2d(doc.composite).getImageData(x, y, 1, 1).data;
      setColors(rgbToHex(r, g, b), secondary);
      toast(`Color ${rgbToHex(r, g, b)}`);
      break;
    }
    case "text":
      openTextEditor(p);
      break;
  }
}, { passive: false });

viewport.addEventListener("pointermove", onPointerMove);
viewport.addEventListener("pointerrawupdate", (e) => {
  const ev = e as PointerEvent;
  if (ev.pointerType !== "pen") return;
  sawRawPen = true;
  onPointerMove(ev);
});

function endPointer(e?: PointerEvent) {
  if (e && isGhostMouse(e)) return;
  if (e && activePointer !== null && e.pointerId !== activePointer) {
    if (touches.has(e.pointerId)) {
      touches.delete(e.pointerId);
      if (pinch && touches.size < 2) pinch = null;
    }
    return;
  }
  if (e && touches.has(e.pointerId)) {
    touches.delete(e.pointerId);
    if (pinch) { if (touches.size < 2) pinch = null; activePointer = null; return; }
  }
  if (e && tool === "pen") penPointerUp();
  if (stroke) endStroke();
  if (drag?.kind === "transform") { transform?.end(); requestRender(); }
  if (drag && doc) {
    if (drag.kind === "move" && (drag.layer.x !== drag.lx || drag.layer.y !== drag.ly)) commit("Mover");
    if (drag.kind === "rect") {
      if (drag.target === "selection") {
        const s = doc.selection && normalizeRect(doc.selection, doc.width, doc.height);
        doc.selection = s && s.w > 2 && s.h > 2 ? s : null;
      } else {
        const c = cropRect && normalizeRect(cropRect, doc.width, doc.height);
        cropRect = c && c.w > 2 && c.h > 2 ? c : null;
      }
      drawOverlay();
    }
  }
  drag = null;
  activePointer = null;
  activePointerType = "";
  updateCursor(e);
  drawOverlay();
}
viewport.addEventListener("pointerup", endPointer);
viewport.addEventListener("pointercancel", endPointer);
viewport.addEventListener("pointerleave", () => {
  collab?.setCursor(null);
  if (!drag && !stroke && !penBusy()) {
    pointerDoc = null;
    $("#st-pen").hidden = true;
    drawOverlay();
  }
});
viewport.addEventListener("contextmenu", (e) => e.preventDefault());

viewport.addEventListener("wheel", (e) => {
  if (!doc) return;
  e.preventDefault();
  const r = viewport.getBoundingClientRect();
  if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
  else { panX -= e.deltaX; panY -= e.deltaY; applyView(); }
  // El círculo del pincel (y la goma de la pluma) deben seguir bajo el puntero.
  pointerDoc = toDoc(e);
  if (tool === "pen") penPointerMove(pointerDoc, { shift: e.shiftKey, alt: e.altKey });
  else drawOverlay();
  if (!textEditor.hidden) styleTextEditor();
}, { passive: false });

// Arrastrar y soltar / pegar
viewport.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  viewport.classList.add("dragover");
});
viewport.addEventListener("dragleave", () => viewport.classList.remove("dragover"));
viewport.addEventListener("drop", (e) => {
  e.preventDefault();
  viewport.classList.remove("dragover");
  const files = [...(e.dataTransfer?.files ?? [])];
  const project = files.find((f) => f.name.toLowerCase().endsWith(".lumina"));
  if (project) { if (confirmReplace()) openProjectFile(project); return; }
  const file = files.find((f) => f.type.startsWith("image/"));
  if (file) openBlob(file, file.name.replace(/\.\w+$/, ""), !!doc).catch((err) => toast(String(err)));
});
window.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith("image/"));
  const file = item?.getAsFile();
  if (file) openBlob(file, "Pegado", !!doc).catch((err) => toast(String(err)));
});

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file?.name.toLowerCase().endsWith(".lumina")) openProjectFile(file);
  else if (file) openBlob(file, file.name.replace(/\.\w+$/, ""), placeNextAsLayer).catch((err) => toast(String(err)));
  fileInput.value = "";
});

// ---------------------------------------------------------------------------
// Panel de capas

function renderLayers() {
  const ul = $("#layers");
  ul.innerHTML = "";
  if (!doc) return;
  const d = doc;
  collab?.setActiveLayer(d.active?.uid ?? null);
  const peers = collab?.peers() ?? [];
  [...d.layers].reverse().forEach((l) => {
    const li = document.createElement("li");
    li.className = `layer${l === d.active ? " active" : ""}${l.visible ? "" : " hidden-layer"}`;
    const thumb = createCanvas(80, 60);
    thumb.className = "thumb";
    const tctx = ctx2d(thumb);
    const s = Math.min(80 / l.canvas.width, 60 / l.canvas.height);
    tctx.drawImage(l.rendered(), (80 - l.canvas.width * s) / 2, (60 - l.canvas.height * s) / 2, l.canvas.width * s, l.canvas.height * s);
    const eye = document.createElement("button");
    eye.className = "icon-btn eye";
    eye.title = l.visible ? "Ocultar" : "Mostrar";
    eye.innerHTML = l.visible
      ? '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="m3 3 18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.8M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/></svg>';
    eye.onclick = (ev) => { ev.stopPropagation(); l.visible = !l.visible; commit(l.visible ? "Mostrar capa" : "Ocultar capa"); };
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = l.name;
    name.title = "Doble clic para renombrar";
    name.ondblclick = () => {
      const input = document.createElement("input");
      input.value = l.name;
      name.replaceChildren(input);
      input.focus();
      input.select();
      const done = () => { const v = input.value.trim(); if (v && v !== l.name) { l.name = v; commit("Renombrar capa"); } else renderLayers(); };
      input.onblur = done;
      input.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Enter") input.blur(); if (ev.key === "Escape") { input.value = l.name; input.blur(); } };
    };
    li.append(eye, thumb, name);
    const here = peers.filter((p) => p.layer === l.uid);
    if (here.length) {
      const dots = document.createElement("span");
      dots.className = "peer-dots";
      for (const p of here) {
        const dot = document.createElement("i");
        dot.style.background = p.color;
        dot.title = `${p.name} está en esta capa`;
        dots.append(dot);
      }
      li.append(dots);
    }
    if (!isIdentity(l.adj)) {
      const fx = document.createElement("button");
      fx.className = `fx${l.adjEnabled ? "" : " off"}`;
      fx.textContent = "fx";
      fx.title = l.adjEnabled ? "Ocultar ajustes de la capa" : "Mostrar ajustes de la capa";
      fx.onclick = (ev) => { ev.stopPropagation(); l.adjEnabled = !l.adjEnabled; commit(l.adjEnabled ? "Mostrar ajustes" : "Ocultar ajustes"); };
      li.append(fx);
    }
    li.onclick = () => {
      if (transform) applyTransform();
      d.activeId = l.id; renderLayers(); syncLayerProps(); syncSliders(); drawOverlay();
    };
    // Arrastrar para reordenar
    li.draggable = true;
    li.ondragstart = (ev) => { ev.dataTransfer?.setData("text/x-layer", String(l.id)); li.classList.add("dragging"); };
    li.ondragend = () => li.classList.remove("dragging");
    li.ondragover = (ev) => { if (ev.dataTransfer?.types.includes("text/x-layer")) { ev.preventDefault(); li.classList.add("drop-target"); } };
    li.ondragleave = () => li.classList.remove("drop-target");
    li.ondrop = (ev) => {
      ev.preventDefault();
      li.classList.remove("drop-target");
      const id = Number(ev.dataTransfer?.getData("text/x-layer"));
      const dragged = d.layers.find((x) => x.id === id);
      if (!dragged || dragged === l) return;
      if (transform) applyTransform();
      const to = d.layers.indexOf(l);
      d.layers.splice(d.layers.indexOf(dragged), 1);
      d.layers.splice(to, 0, dragged);
      d.activeId = dragged.id;
      commit("Reordenar capas");
    };
    ul.append(li);
  });
}

const blendSelect = $<HTMLSelectElement>("#layer-blend");
blendSelect.innerHTML = BLEND_MODES.map((b) => `<option value="${b.value}">${b.label}</option>`).join("");
blendSelect.onchange = () => {
  const l = doc?.active;
  if (!l) return;
  l.blend = blendSelect.value as BlendMode;
  commit("Modo de fusión");
};
const opacityInput = $<HTMLInputElement>("#layer-opacity");
opacityInput.oninput = () => {
  const l = doc?.active;
  if (!l) return;
  l.opacity = Math.min(100, Math.max(0, Number(opacityInput.value))) / 100;
  requestRender();
  collab?.localChange(null);
};
opacityInput.onchange = () => doc?.active && commit("Opacidad de capa");

function syncLayerProps() {
  const l = doc?.active;
  blendSelect.value = l?.blend ?? "source-over";
  opacityInput.value = String(Math.round((l?.opacity ?? 1) * 100));
}

// ---------------------------------------------------------------------------
// Panel de ajustes

const sliderEls = new Map<string, { input: HTMLInputElement; out: HTMLInputElement; row: HTMLElement }>();

function buildSliders() {
  const root = $("#sliders");
  const groups = [...new Set(SLIDERS.map((s) => s.group))];
  for (const g of groups) {
    root.insertAdjacentHTML("beforeend", `<div class="section-title">${g}</div>`);
    const wrap = document.createElement("div");
    wrap.className = "slider-group";
    for (const s of SLIDERS.filter((x) => x.group === g)) {
      const row = document.createElement("div");
      row.className = "slider-row";
      row.innerHTML = `<label>${s.label}<input class="num" type="number" min="${s.min}" max="${s.max}" value="0"></label><input type="range" min="${s.min}" max="${s.max}" value="0" title="Doble clic para restablecer">`;
      const input = row.querySelector<HTMLInputElement>('input[type="range"]')!;
      const out = row.querySelector<HTMLInputElement>("input.num")!;
      input.oninput = () => {
        const l = doc?.active;
        if (!l) return;
        l.adj[s.key] = Number(input.value);
        out.value = input.value;
        row.classList.toggle("changed", input.value !== "0");
        requestRender(true); // vista previa rápida mientras se arrastra
        collab?.localChange(null);
      };
      out.onchange = () => {
        const v = Math.round(Math.min(s.max, Math.max(s.min, Number(out.value) || 0)));
        input.value = String(v);
        input.oninput?.(new Event("input"));
        input.onchange?.(new Event("change"));
      };
      input.onchange = () => doc?.active && commit(`Ajuste: ${s.label}`);
      input.ondblclick = () => { input.value = "0"; input.oninput?.(new Event("input")); input.onchange?.(new Event("change")); };
      sliderEls.set(s.key, { input, out, row });
      wrap.append(row);
    }
    root.append(wrap);
  }
  const inv = $<HTMLInputElement>("#adj-invert");
  inv.onchange = () => {
    const l = doc?.active;
    if (!l) return;
    l.adj.invert = inv.checked;
    commit("Invertir");
  };
  $("#adj-reset").onclick = () => {
    const l = doc?.active;
    if (!l) return;
    l.adj = defaultAdjustments();
    commit("Restablecer ajustes");
  };
}

function syncSliders() {
  const a = doc?.active?.adj ?? defaultAdjustments();
  for (const s of SLIDERS) {
    const el = sliderEls.get(s.key)!;
    el.input.value = String(a[s.key]);
    el.out.value = String(a[s.key]);
    el.row.classList.toggle("changed", a[s.key] !== 0);
  }
  $<HTMLInputElement>("#adj-invert").checked = a.invert;
}

function renderPresets() {
  const root = $("#presets");
  root.innerHTML = "";
  const base = doc?.active;
  let thumb: ImageData | null = null;
  if (base) {
    const c = createCanvas(120, 80);
    const ctx = ctx2d(c);
    const s = Math.max(120 / base.canvas.width, 80 / base.canvas.height);
    ctx.drawImage(base.canvas, (120 - base.canvas.width * s) / 2, (80 - base.canvas.height * s) / 2, base.canvas.width * s, base.canvas.height * s);
    thumb = ctx.getImageData(0, 0, 120, 80);
  }
  for (const [name, preset] of Object.entries(PRESETS)) {
    const b = document.createElement("button");
    const c = createCanvas(120, 80);
    if (thumb) {
      const img = new ImageData(new Uint8ClampedArray(thumb.data), 120, 80);
      applyAdjustments(img, sanitizeAdjustments({ ...preset, blur: (preset.blur ?? 0) / 8 }));
      ctx2d(c).putImageData(img, 0, 0);
    }
    b.append(c);
    b.insertAdjacentHTML("beforeend", `<span>${name}</span>`);
    b.onclick = () => {
      const l = requireDoc()?.active;
      if (!l) return;
      l.adj = sanitizeAdjustments(preset);
      commit(`Preajuste: ${name}`);
    };
    root.append(b);
  }
}

// ---------------------------------------------------------------------------
// Historial

function renderHistory() {
  const ol = $("#history");
  ol.innerHTML = "";
  if (!doc) return;
  const d = doc;
  d.history.forEach((h, i) => {
    const li = document.createElement("li");
    li.textContent = h.label;
    li.className = i === d.historyIndex ? "current" : i > d.historyIndex ? "future" : "";
    li.onclick = () => { if (transform) cancelTransform(); d.restore(i); afterHistoryJump(`Volver a: ${h.label}`); };
    ol.append(li);
  });
  ol.lastElementChild?.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------------------
// IA

const depthStrength = $<HTMLInputElement>("#depth-strength");
const depthFocus = $<HTMLInputElement>("#depth-focus");
let depthFocusAuto = true;
depthStrength.oninput = () => ($("#depth-strength-out").textContent = depthStrength.value);
depthFocus.oninput = () => {
  depthFocusAuto = false;
  $("#depth-focus-out").textContent = `${depthFocus.value}% ${Number(depthFocus.value) > 50 ? "(cerca)" : "(lejos)"}`;
};
depthFocus.ondblclick = () => { depthFocusAuto = true; depthFocus.value = "100"; $("#depth-focus-out").textContent = "Auto"; };

async function aiRemoveBackground() {
  const l = requireDoc()?.active;
  if (!l) return;
  await withBusy("Quitando fondo…", async (progress) => {
    await removeBackground(l, progress);
    l.paths = undefined;
    commit("IA: Quitar fondo");
  });
}

async function aiIsolateSubject() {
  const d = requireDoc();
  const l = d?.active;
  if (!d || !l) return;
  await withBusy("Detectando sujeto…", async (progress) => {
    const mask = await subjectMask(l, progress);
    const c = cloneCanvas(l.canvas);
    const ctx = ctx2d(c);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(mask, 0, 0);
    const subject = new Layer("Sujeto (IA)", c);
    subject.x = l.x;
    subject.y = l.y;
    subject.adj = { ...l.adj };
    d.addLayer(subject, l);
    commit("IA: Aislar sujeto");
  });
}

async function aiDepthBlur() {
  const l = requireDoc()?.active;
  if (!l) return;
  await withBusy("Calculando profundidad…", async (progress) => {
    await depthBlur(l, Number(depthStrength.value), depthFocusAuto ? null : Number(depthFocus.value) / 100, progress);
    l.paths = undefined;
    commit("IA: Desenfoque de profundidad");
  });
}

const chat = $("#chat");
function addMsg(role: "user" | "assistant" | "error" | "thinking", text: string) {
  const div = document.createElement("div");
  div.className = `msg ${role === "user" ? "user" : "assistant"} ${role === "error" || role === "thinking" ? role : ""}`;
  div.textContent = text;
  chat.append(div);
  chat.scrollTop = chat.scrollHeight;
  return div;
}

async function runAiActions(actions: AiAction[]) {
  const d = doc!;
  for (const a of actions) {
    switch (a) {
      case "remove_background": await aiRemoveBackground(); break;
      case "depth_blur": await aiDepthBlur(); break;
      case "flip_horizontal": d.flip(true); commit("Voltear horizontal"); break;
      case "flip_vertical": d.flip(false); commit("Voltear vertical"); break;
      case "rotate_cw": d.rotate(1); commit("Rotar 90°"); fitView(); break;
      case "rotate_ccw": d.rotate(-1); commit("Rotar -90°"); fitView(); break;
    }
  }
}

let chatBusy = false;
async function sendPrompt(prompt: string) {
  const d = requireDoc();
  if (!d || !prompt.trim() || chatBusy) return;
  if (transform) applyTransform();
  const layer = d.active;
  if (!layer) return;
  chatBusy = true;
  $<HTMLButtonElement>("#chat-send").disabled = true;
  addMsg("user", prompt);
  const thinking = addMsg("thinking", "Analizando la imagen…");
  try {
    const res = await askAssistant(prompt, d.flatten(), layer.adj, chatHistory);
    thinking.remove();
    addMsg("assistant", res.reply);
    chatHistory.push({ role: "user", content: prompt }, { role: "assistant", content: res.reply });

    const next = sanitizeAdjustments(res.adjustments);
    const changed = JSON.stringify(next) !== JSON.stringify(layer.adj);
    if (changed) layer.adj = next;
    let cropped = false;
    if (res.crop && res.crop.width > 0.05 && res.crop.height > 0.05) {
      cropped = d.crop({ x: res.crop.x * d.width, y: res.crop.y * d.height, w: res.crop.width * d.width, h: res.crop.height * d.height });
    }
    if (changed || cropped) commit("IA: Asistente");
    if (cropped) fitView();
    if (res.actions?.length) await runAiActions(res.actions);
  } catch (err) {
    thinking.remove();
    addMsg("error", err instanceof Error ? err.message : String(err));
  } finally {
    chatBusy = false;
    $<HTMLButtonElement>("#chat-send").disabled = false;
  }
}

const chatInput = $<HTMLTextAreaElement>("#chat-input");
$("#chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = chatInput.value;
  chatInput.value = "";
  sendPrompt(v);
});
chatInput.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $<HTMLFormElement>("#chat-form").requestSubmit(); }
});
$("#chips").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-prompt]");
  if (b) sendPrompt(b.dataset.prompt!);
});

// ---------------------------------------------------------------------------
// Comandos

function selectionOrNull() {
  return doc?.selection ? normalizeRect(doc.selection, doc.width, doc.height) : null;
}

const dlgNew = $<HTMLDialogElement>("#dlg-new");
dlgNew.addEventListener("close", () => {
  if (dlgNew.returnValue !== "ok") return;
  const f = new FormData(dlgNew.querySelector("form")!);
  const w = Math.min(8000, Math.max(1, Number(f.get("w"))));
  const h = Math.min(8000, Math.max(1, Number(f.get("h"))));
  newDocument(w, h, String(f.get("bg")));
});

const dlgResize = $<HTMLDialogElement>("#dlg-resize");
const rzW = dlgResize.querySelector<HTMLInputElement>('[name="w"]')!;
const rzH = dlgResize.querySelector<HTMLInputElement>('[name="h"]')!;
const rzLock = dlgResize.querySelector<HTMLInputElement>('[name="lock"]')!;
rzW.oninput = () => { if (doc && rzLock.checked) rzH.value = String(Math.round((Number(rzW.value) * doc.height) / doc.width)); };
rzH.oninput = () => { if (doc && rzLock.checked) rzW.value = String(Math.round((Number(rzH.value) * doc.width) / doc.height)); };
dlgResize.addEventListener("close", () => {
  if (dlgResize.returnValue !== "ok" || !doc) return;
  const w = Math.min(8000, Math.max(1, Math.round(Number(rzW.value))));
  const h = Math.min(8000, Math.max(1, Math.round(Number(rzH.value))));
  doc.resizeImage(w, h);
  commit("Tamaño de imagen");
  fitView();
});

const COMMANDS: Record<string, () => void> = {
  new: () => { if (confirmReplace()) dlgNew.showModal(); },
  open: () => { if (confirmReplace()) { placeNextAsLayer = false; fileInput.click(); } },
  "open-project": () => { if (confirmReplace()) { placeNextAsLayer = false; fileInput.click(); } },
  "save-project": () => void saveProjectFile(),
  transform: () => startTransform(),
  "transform-apply": () => applyTransform(),
  "transform-cancel": () => cancelTransform(),
  "transform-flip-h": () => { transform?.flip(true); requestRender(); },
  "transform-flip-v": () => { transform?.flip(false); requestRender(); },
  help: () => $<HTMLDialogElement>("#dlg-help").showModal(),
  share: () => openShareDialog(),
  place: () => { if (requireDoc()) { placeNextAsLayer = true; fileInput.click(); } },
  sample: () => void loadSample(),
  "export-png": () => exportImage("png"),
  "export-jpg": () => exportImage("jpg"),
  "export-webp": () => exportImage("webp"),
  undo: () => {
    if (penConsumeUndo()) return;
    if (doc && doc.historyIndex > 0) { doc.undo(); afterHistoryJump("Deshacer"); }
  },
  "pen-close": () => penClose(),
  "pen-delete": () => { if (!penDeleteSelection()) toast("No hay un punto de la pluma que quitar"); },
  redo: () => { if (doc && doc.historyIndex < doc.history.length - 1) { doc.redo(); afterHistoryJump("Rehacer"); } },
  "select-all": () => { const d = requireDoc(); if (d) { d.selection = { x: 0, y: 0, w: d.width, h: d.height }; drawOverlay(); } },
  deselect: () => { if (doc) { doc.selection = null; drawOverlay(); } },
  "fill-selection": () => {
    const d = requireDoc(); const l = d?.active; const s = selectionOrNull();
    if (!l || !s) return toast("Haz una selección primero (M)");
    const ctx = l.ctx; ctx.globalAlpha = opts.opacity / 100; ctx.fillStyle = primary;
    ctx.fillRect(s.x - l.x, s.y - l.y, s.w, s.h); ctx.globalAlpha = 1; l.touch(); commit("Rellenar selección");
  },
  "clear-selection": () => {
    const l = doc?.active; const s = selectionOrNull();
    if (!l || !s) return toast("Haz una selección primero (M)");
    l.ctx.clearRect(s.x - l.x, s.y - l.y, s.w, s.h); l.touch(); commit("Borrar selección");
  },
  "crop-selection": () => {
    const d = requireDoc(); const s = selectionOrNull();
    if (!d || !s) return toast("Haz una selección primero (M)");
    if (d.crop(s)) { commit("Recortar"); fitView(); }
  },
  "crop-apply": () => {
    const d = requireDoc();
    if (!d || !cropRect) return toast("Arrastra sobre la imagen para definir el recorte");
    if (d.crop(cropRect)) { cropRect = null; commit("Recortar"); fitView(); }
  },
  "crop-cancel": () => { cropRect = null; drawOverlay(); },
  "rotate-cw": () => { const d = requireDoc(); if (d) { d.rotate(1); commit("Rotar 90°"); fitView(); } },
  "rotate-ccw": () => { const d = requireDoc(); if (d) { d.rotate(-1); commit("Rotar -90°"); fitView(); } },
  "flip-h": () => { const d = requireDoc(); if (d) { d.flip(true); commit("Voltear horizontal"); } },
  "flip-v": () => { const d = requireDoc(); if (d) { d.flip(false); commit("Voltear vertical"); } },
  resize: () => { const d = requireDoc(); if (d) { rzW.value = String(d.width); rzH.value = String(d.height); dlgResize.showModal(); } },
  "layer-new": () => { const d = requireDoc(); if (d) { d.newBlankLayer(); commit("Nueva capa"); } },
  "layer-dup": () => { const d = requireDoc(); const l = d?.active; if (d && l) { d.duplicateLayer(l); commit("Duplicar capa"); } },
  "layer-del": () => {
    const d = requireDoc(); const l = d?.active;
    if (!d || !l) return;
    if (d.layers.length <= 1) return toast("El documento necesita al menos una capa");
    d.removeLayer(l); commit("Eliminar capa");
  },
  "layer-up": () => { const d = doc; const l = d?.active; if (d && l) { d.moveLayer(l, 1); commit("Subir capa"); } },
  "layer-down": () => { const d = doc; const l = d?.active; if (d && l) { d.moveLayer(l, -1); commit("Bajar capa"); } },
  "layer-merge": () => {
    const d = requireDoc(); const l = d?.active;
    if (!d || !l || d.layers.indexOf(l) === 0) return toast("No hay capa debajo para combinar");
    d.mergeDown(l); commit("Combinar hacia abajo");
  },
  "layer-flatten": () => { const d = requireDoc(); if (d) { d.flattenAll(); commit("Acoplar imagen"); } },
  "layer-bake": () => { const l = requireDoc()?.active; if (l) { l.bakeAdjustments(); commit("Aplicar ajustes"); } },
  "ai-auto": () => void sendPrompt("Auto-mejora esta foto: corrige exposición, balance de blancos y contraste."),
  "ai-bg": () => void aiRemoveBackground(),
  "ai-subject": () => void aiIsolateSubject(),
  "ai-depth": () => void aiDepthBlur(),
  "zoom-in": () => zoomAt(1.25),
  "zoom-out": () => zoomAt(0.8),
  "zoom-fit": () => fitView(),
  "zoom-100": () => {
    if (!doc) return;
    const r = viewport.getBoundingClientRect();
    zoom = 1; panX = (r.width - doc.width) / 2; panY = (r.height - doc.height) / 2; applyView();
  },
};

function runCommand(name: string) {
  const fn = COMMANDS[name];
  if (!fn) return;
  if (transform) {
    // Deshacer durante la transformación la cancela; el resto de comandos la aplican primero.
    if (name === "undo") return cancelTransform();
    if (!name.startsWith("transform") && !name.startsWith("zoom") && name !== "help") applyTransform();
  }
  if (
    penIsBuilding() && name !== "undo" && name !== "redo" &&
    !name.startsWith("pen-") && !name.startsWith("zoom") && name !== "help"
  ) penFinish(true);
  fn();
}

document.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-cmd]");
  if (el) { closeMenus(); runCommand(el.dataset.cmd!); }
});

// Menús desplegables
const menus = [...document.querySelectorAll<HTMLElement>(".menu")];
function closeMenus() { menus.forEach((m) => m.classList.remove("open")); }
menus.forEach((m) => {
  const btn = m.querySelector<HTMLButtonElement>(".menu-btn")!;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const wasOpen = m.classList.contains("open");
    closeMenus();
    if (!wasOpen) m.classList.add("open");
  });
  btn.addEventListener("pointerenter", () => {
    if (menus.some((x) => x.classList.contains("open")) && !m.classList.contains("open")) { closeMenus(); m.classList.add("open"); }
  });
});
document.addEventListener("pointerdown", (e) => { if (!(e.target as HTMLElement).closest(".menu")) closeMenus(); });

// Pestañas
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll<HTMLElement>(".tab-body").forEach((b) => (b.hidden = b.dataset.body !== tab.dataset.tab));
    if (tab.dataset.tab === "adjust") renderPresets();
  };
});
$("#panel-toggle").onclick = () => $("#sidebar").classList.toggle("open");

// ---------------------------------------------------------------------------
// Atajos de teclado

window.addEventListener("keydown", (e) => {
  const target = e.target;
  if ((target instanceof Element && target.matches("input, textarea, select")) || document.querySelector("dialog[open]")) return;
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();

  if (e.code === "Space" && !spaceHeld) { spaceHeld = true; updateCursor(); drawOverlay(); e.preventDefault(); return; }
  if (e.key === "Alt" && !altHeld) { altHeld = true; updateCursor(); drawOverlay(); }
  if ((e.code === "Backslash" || e.code === "IntlBackslash") && !mod) { e.preventDefault(); setCompare(true); return; }
  if (transform && !mod) {
    if (e.key === "Enter") { e.preventDefault(); return applyTransform(); }
    if (e.key === "Escape") return cancelTransform();
  }
  if (e.key === "?") return runCommand("help");
  if (tool === "pen" && !mod) {
    if (e.key === "Enter") { e.preventDefault(); penFinish(true); return; }
    if (e.key === "Escape") { e.preventDefault(); penCancel(); return; }
    if (e.key === "Delete" || e.key === "Backspace") {
      if (penDeleteSelection()) { e.preventDefault(); return; }
    }
  }

  if (mod) {
    const map: Record<string, string> = {
      z: e.shiftKey ? "redo" : "undo", y: "redo", a: "select-all", d: "deselect", o: "open", s: e.shiftKey ? "save-project" : "export-png", t: "transform",
      j: "layer-dup", e: "layer-merge", "0": "zoom-fit", "1": "zoom-100", "=": "zoom-in", "+": "zoom-in", "-": "zoom-out",
    };
    if (k === "n" && e.shiftKey) { e.preventDefault(); return runCommand("layer-new"); }
    if (map[k]) { e.preventDefault(); runCommand(map[k]); }
    return;
  }
  if (e.altKey && k === "n") { e.preventDefault(); return runCommand("new"); }

  // 1…9, 0 = opacidad (del pincel o de la capa), como en Photoshop
  if (/^[0-9]$/.test(e.key) && doc && tool !== "pen") {
    const v = e.key === "0" ? 100 : Number(e.key) * 10;
    if (["brush", "eraser", "clone", "fill"].includes(tool)) {
      opts.opacity = v;
      renderOptions();
      toast(`Opacidad de la herramienta: ${v}%`);
    } else if (doc.active) {
      doc.active.opacity = v / 100;
      commit(`Opacidad de capa ${v}%`);
      toast(`Opacidad de la capa: ${v}%`);
    }
    return;
  }

  const t = TOOLS.find((x) => x.key.toLowerCase() === k);
  if (t) return setTool(t.id);

  switch (e.key) {
    case "x": case "X": setColors(secondary, primary); break;
    case "d": case "D": setColors("#000000", "#ffffff"); break;
    case "[":
      if (tool === "pen") { opts.penWidth = Math.max(1, Math.round(opts.penWidth / 1.15)); renderOptions(); penApplyStyle(true); break; }
      opts.size = Math.max(1, Math.round(opts.size / 1.15)); renderOptions(); drawOverlay(); break;
    case "]":
      if (tool === "pen") { opts.penWidth = Math.min(200, Math.round(opts.penWidth * 1.15) + 1); renderOptions(); penApplyStyle(true); break; }
      opts.size = Math.min(500, Math.round(opts.size * 1.15) + 1); renderOptions(); drawOverlay(); break;
    case "Enter": if (tool === "crop") runCommand("crop-apply"); break;
    case "Escape": cropRect = null; if (doc) doc.selection = null; drawOverlay(); break;
    case "Delete": case "Backspace": if (doc?.selection) { e.preventDefault(); runCommand("clear-selection"); } break;
    case "ArrowLeft": case "ArrowRight": case "ArrowUp": case "ArrowDown": {
      const l = doc?.active;
      if (tool !== "move" || !l) break;
      e.preventDefault();
      const n = e.shiftKey ? 10 : 1;
      if (e.key === "ArrowLeft") l.x -= n;
      if (e.key === "ArrowRight") l.x += n;
      if (e.key === "ArrowUp") l.y -= n;
      if (e.key === "ArrowDown") l.y += n;
      nudgeCommit();
      requestRender();
      break;
    }
  }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "Space") { spaceHeld = false; updateCursor(); drawOverlay(); }
  if (e.key === "Alt") { altHeld = false; updateCursor(); drawOverlay(); }
  if (e.code === "Backslash" || e.code === "IntlBackslash") setCompare(false);
});
window.addEventListener("blur", () => { setCompare(false); spaceHeld = false; altHeld = false; updateCursor(); drawOverlay(); });

let nudgeTimer = 0;
function nudgeCommit() {
  clearTimeout(nudgeTimer);
  nudgeTimer = window.setTimeout(() => commit("Mover"), 400);
}

// ---------------------------------------------------------------------------
// Colaboración en tiempo real

let remoteRenderTimer = 0;
const collabHost: CollabHost = {
  composite: compositeCanvas,
  getDoc: () => doc,
  adoptDoc: (d) => setDoc(d, "Unirse a la sala", true),
  remoteChanged(label, pixels) {
    if (!doc) return;
    if (label) { doc.commit(label); scheduleAutosave(); }
    if (label || pixels) {
      refreshAll();
      requestRender();
    } else {
      // Cambio en vivo de otra persona (p. ej. arrastra un control): vista previa rápida.
      syncLayerProps();
      syncSliders();
      requestRender(true);
      clearTimeout(remoteRenderTimer);
      remoteRenderTimer = window.setTimeout(() => requestRender(), 300);
    }
  },
  isEditing: () => !!stroke || !!drag || !!transform || penBusy(),
  peersChanged() {
    renderAvatars();
    drawOverlay();
  },
  statusChanged(text, live) {
    const el = $("#st-collab");
    el.hidden = !collab;
    el.classList.toggle("live", live);
    const n = collab?.peers().length ?? 0;
    el.textContent = live ? `${text}${n ? ` · ${n + 1} personas` : ""}` : text;
  },
  redraw: () => drawOverlay(),
  toast,
  progress(text, pct) {
    if (!doc) { setBusy(text, pct); return; } // entrando en la sala
    $("#st-msg").textContent = text ? `${text}${pct === undefined ? "" : ` ${Math.round(pct)}%`}` : "";
  },
};

const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

let avatarsKey = "";
let layerPeersKey = "";
function renderAvatars() {
  const peers = collab?.peers() ?? [];
  const key = collab ? JSON.stringify([collab.me, peers.map((p) => [p.connectionId, p.name, p.color])]) : "";
  if (key !== avatarsKey) {
    avatarsKey = key;
    const root = $("#avatars");
    root.innerHTML = "";
    if (collab) {
      const all = [{ name: `${collab.me.name} (tú)`, color: collab.me.color, connectionId: -1, cursor: null }, ...peers];
      for (const p of all.slice(0, 6)) {
        const b = document.createElement("button");
        b.className = "avatar";
        b.style.background = p.color;
        b.textContent = initials(p.name.replace(" (tú)", ""));
        b.title = p.connectionId === -1 ? p.name : `${p.name} · clic para ir a su cursor`;
        if (p.connectionId !== -1) b.onclick = () => goToPeer(p.connectionId);
        root.append(b);
      }
      if (all.length > 6) root.insertAdjacentHTML("beforeend", `<span class="avatar more">+${all.length - 6}</span>`);
    }
    const st = $("#st-collab");
    if (collab && st.classList.contains("live")) st.textContent = `En vivo${peers.length ? ` · ${peers.length + 1} personas` : ""}`;
    renderSharePeople();
  }
  // Puntos de color en el panel de capas cuando alguien cambia de capa.
  const lk = peers.map((p) => `${p.connectionId}:${p.layer}`).join();
  if (lk !== layerPeersKey) { layerPeersKey = lk; renderLayers(); }
}

function goToPeer(connectionId: number) {
  const p = collab?.peers().find((x) => x.connectionId === connectionId);
  if (!p?.cursor) return toast(`${p?.name ?? "Esa persona"} no tiene el cursor sobre el lienzo`);
  const r = viewport.getBoundingClientRect();
  panX = r.width / 2 - p.cursor.x * zoom;
  panY = r.height / 2 - p.cursor.y * zoom;
  applyView();
}

const shareDlg = $<HTMLDialogElement>("#dlg-share");
const shareName = $<HTMLInputElement>("#share-name");
let pendingJoin: string | null = null;

function savedIdentity() {
  let color = "";
  let name = "";
  try { name = localStorage.getItem("lumina-name") ?? ""; color = localStorage.getItem("lumina-color") ?? ""; } catch { /* sin almacenamiento */ }
  if (!PEER_COLORS.includes(color)) color = PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
  return { name, color };
}

function renderSharePeople() {
  const ul = $("#share-people");
  ul.innerHTML = "";
  if (!collab) return;
  for (const p of [{ name: `${collab.me.name} (tú)`, color: collab.me.color }, ...collab.peers()]) {
    const li = document.createElement("li");
    const dot = document.createElement("i");
    dot.style.background = p.color;
    li.append(dot, p.name);
    ul.append(li);
  }
}

function openShareDialog() {
  const inRoom = !!collab;
  const joining = !inRoom && !!pendingJoin;
  shareName.value = collab?.me.name ?? savedIdentity().name;
  $("#share-intro").textContent = inRoom
    ? "Cualquiera con este enlace puede ver y editar el documento contigo, en vivo."
    : joining
      ? "Te invitaron a editar una imagen en tiempo real. Escribe tu nombre para que los demás te reconozcan."
      : "Crea un enlace: quien lo abra verá tu documento y podrá editarlo contigo en vivo, con cursores y cambios al instante.";
  $("#share-link").hidden = !inRoom;
  $("#share-leave").hidden = !inRoom;
  $("#share-ok").textContent = inRoom ? "Listo" : joining ? "Entrar" : "Crear enlace";
  if (inRoom) $<HTMLInputElement>("#share-url").value = location.href;
  renderSharePeople();
  if (!shareDlg.open) shareDlg.showModal();
  if (!inRoom) shareName.focus();
}

function startCollab(roomId: string, name: string) {
  collab?.leave();
  const { color } = savedIdentity();
  try { localStorage.setItem("lumina-name", name); localStorage.setItem("lumina-color", color); } catch { /* opcional */ }
  collab = new Collab(roomId, { name, color }, collabHost);
  const url = new URL(location.href);
  url.searchParams.set("sala", roomId);
  history.replaceState(null, "", url);
  collabHost.statusChanged("Conectando…", false);
  renderAvatars();
}

$("#share-ok").onclick = () => {
  const name = shareName.value.trim().slice(0, 32) || "Invitado";
  if (collab) {
    if (name !== collab.me.name) { collab.rename(name); try { localStorage.setItem("lumina-name", name); } catch { /* opcional */ } renderAvatars(); }
    shareDlg.close();
    return;
  }
  const room = pendingJoin ?? newRoomId();
  const joining = !!pendingJoin;
  pendingJoin = null;
  startCollab(room, name);
  if (joining) shareDlg.close();
  else openShareDialog(); // muestra el enlace para copiarlo
};
shareName.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("#share-ok").click(); } };
$("#share-copy").onclick = async () => {
  const input = $<HTMLInputElement>("#share-url");
  try { await navigator.clipboard.writeText(input.value); toast("Enlace copiado"); }
  catch { input.select(); toast("Selecciona y copia el enlace (⌘C)"); }
};
$("#share-leave").onclick = () => {
  collab?.leave();
  collab = null;
  const url = new URL(location.href);
  url.searchParams.delete("sala");
  history.replaceState(null, "", url);
  $("#st-collab").hidden = true;
  renderAvatars();
  renderLayers();
  drawOverlay();
  shareDlg.close();
  toast("Saliste de la sala. Tu copia del documento sigue aquí.");
};

// ---------------------------------------------------------------------------
// Inicio

initPen({
  getDoc: () => doc,
  getZoom: () => zoom,
  getStyle: () => ({ stroke: primary, width: opts.penWidth, fill: opts.penFill ? secondary : null }),
  toScreen,
  render: (fast) => requestRender(!!fast),
  overlay: () => drawOverlay(),
  refreshLayers: () => { renderLayers(); syncLayerProps(); },
  commit: (label) => commit(label),
  touch: () => scheduleAutosave(),
  toast,
  syncStyle: (s) => {
    const sameFill = (s.fill == null) === !opts.penFill && (s.fill == null || s.fill === secondary);
    if (s.stroke === primary && s.width === opts.penWidth && sameFill) return;
    opts.penWidth = Math.max(1, Math.round(s.width));
    opts.penFill = s.fill != null;
    primary = s.stroke;
    if (s.fill) secondary = s.fill;
    renderToolbar();
    if (tool === "pen") renderOptions();
  },
});

new ResizeObserver(() => resizeOverlay()).observe(viewport);
renderToolbar();
renderOptions();
updateCursor();
buildSliders();
renderPresets();
resizeOverlay();

loadAutosave().then((data) => {
  if (!data || doc) return;
  const when = new Date(data.savedAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
  const btn = document.createElement("button");
  btn.className = "btn resume";
  btn.innerHTML = `↺ Continuar donde lo dejaste <small>${data.width}×${data.height} · ${data.layers.length} capa${data.layers.length === 1 ? "" : "s"} · ${when}</small>`;
  btn.onclick = () => withBusy("Recuperando sesión…", async () => {
    setDoc(await deserialize(data, compositeCanvas), "Recuperar sesión");
  });
  $(".welcome-actions").prepend(btn);
});

{
  const sala = new URLSearchParams(location.search).get("sala");
  if (sala && ROOM_RE.test(sala)) { pendingJoin = sala; openShareDialog(); }
}

if (!import.meta.env.DEV) {
  window.addEventListener("beforeunload", (e) => { if (doc && doc.history.length > 1) e.preventDefault(); });
}
