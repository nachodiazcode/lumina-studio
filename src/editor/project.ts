// Guardar / abrir proyectos con capas: autoguardado en IndexedDB y archivo .lumina.
import { sanitizeAdjustments, type Adjustments } from "./adjustments";
import { Doc, Layer, createCanvas, ctx2d, type BlendMode } from "./doc";
import { sanitizePaths, type VecPath } from "./paths";

interface LayerData {
  uid?: string;
  name: string;
  x: number;
  y: number;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  adj: Adjustments;
  adjEnabled: boolean;
  image: Blob;
  paths?: VecPath[];
}

export interface ProjectData {
  format: "lumina";
  version: 1;
  width: number;
  height: number;
  activeIndex: number;
  savedAt: number;
  layers: LayerData[];
}

const toBlob = (c: HTMLCanvasElement) =>
  new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("No se pudo codificar la capa"))), "image/png"));

// Evita recodificar capas que no cambiaron entre autoguardados.
const blobCache = new WeakMap<Layer, { key: string; blob: Blob }>();

async function layerBlob(l: Layer) {
  const key = `${l.version}:${l.canvas.width}x${l.canvas.height}`;
  const hit = blobCache.get(l);
  if (hit && hit.key === key) return hit.blob;
  const blob = await toBlob(l.canvas);
  blobCache.set(l, { key, blob });
  return blob;
}

export async function serialize(doc: Doc): Promise<ProjectData> {
  const layers: LayerData[] = [];
  for (const l of doc.layers) {
    layers.push({
      uid: l.uid, name: l.name, x: l.x, y: l.y, visible: l.visible, opacity: l.opacity,
      blend: l.blend, adj: { ...l.adj }, adjEnabled: l.adjEnabled, image: await layerBlob(l),
      paths: l.paths,
    });
  }
  return {
    format: "lumina", version: 1, width: doc.width, height: doc.height,
    activeIndex: doc.layers.findIndex((l) => l === doc.active), savedAt: Date.now(), layers,
  };
}

export async function deserialize(data: ProjectData, composite: HTMLCanvasElement): Promise<Doc> {
  if (data?.format !== "lumina" || !Array.isArray(data.layers) || !data.layers.length) {
    throw new Error("El archivo no es un proyecto de Lumina válido");
  }
  const doc = new Doc(data.width, data.height, composite);
  for (const ld of data.layers) {
    const bmp = await createImageBitmap(ld.image);
    const c = createCanvas(bmp.width, bmp.height);
    ctx2d(c).drawImage(bmp, 0, 0);
    bmp.close();
    const l = new Layer(ld.name, c);
    Object.assign(l, {
      x: ld.x, y: ld.y, visible: ld.visible, opacity: ld.opacity, blend: ld.blend,
      adj: sanitizeAdjustments(ld.adj ?? {}), adjEnabled: ld.adjEnabled ?? true,
    });
    if (typeof ld.uid === "string" && /^[a-f0-9]{16}$/.test(ld.uid)) l.uid = ld.uid;
    const paths = sanitizePaths(ld.paths);
    if (paths) l.paths = paths;
    doc.layers.push(l);
  }
  doc.activeId = (doc.layers[data.activeIndex] ?? doc.layers[doc.layers.length - 1]).id;
  return doc;
}

// ---------------------------------------------------------------------------
// Archivo .lumina (JSON con las capas en PNG base64)

const blobToDataURL = (b: Blob) =>
  new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(b);
  });

export async function toFile(data: ProjectData): Promise<Blob> {
  const layers = await Promise.all(data.layers.map(async (l) => ({ ...l, image: await blobToDataURL(l.image) })));
  return new Blob([JSON.stringify({ ...data, layers })], { type: "application/json" });
}

export async function fromFile(file: Blob): Promise<ProjectData> {
  const json = JSON.parse(await file.text());
  const layers = await Promise.all(
    (json.layers ?? []).map(async (l: any) => ({ ...l, image: await (await fetch(l.image)).blob() })),
  );
  return { ...json, layers };
}

// ---------------------------------------------------------------------------
// Autoguardado en IndexedDB

const DB = "lumina-studio";
const STORE = "projects";
const KEY = "autosave";

function openDB() {
  return new Promise<IDBDatabase>((res, rej) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDB();
  try {
    return await new Promise<T>((res, rej) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  } finally {
    db.close();
  }
}

export const saveAutosave = (data: ProjectData) => tx("readwrite", (s) => s.put(data, KEY));
export const loadAutosave = () => tx<ProjectData | undefined>("readonly", (s) => s.get(KEY)).catch(() => undefined);
export const clearAutosave = () => tx("readwrite", (s) => s.delete(KEY)).catch(() => undefined);
