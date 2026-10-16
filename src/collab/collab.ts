// Colaboración en tiempo real al estilo Figma (Liveblocks + Netlify Blobs).
//
// - Presencia (Liveblocks): cursor, nombre, color y capa activa de cada persona.
// - Storage (Liveblocks): estructura del documento — tamaño, orden de capas y sus
//   propiedades (nombre, posición, opacidad, fusión, ajustes) y, por capa, un mapa
//   de mosaicos 512×512 → hash de su contenido.
// - Píxeles (Netlify Blobs, /api/tiles): cada mosaico como PNG, direccionado por hash.
//   Tras cada cambio solo se suben los mosaicos que cambiaron.
//
// Fusión a tres bandas: lo último sincronizado es la base. Un valor remoto solo se
// aplica si cambió respecto a esa base, así los cambios locales aún sin enviar no se pierden.
import { createClient, LiveList, LiveMap, LiveObject, type Room } from "@liveblocks/client";
import { sanitizeAdjustments } from "../editor/adjustments";
import { Doc, Layer, createCanvas, ctx2d, type BlendMode } from "../editor/doc";

export const ROOM_RE = /^lumina-[a-z0-9]{12}$/;
const TILE = 512;
const EMPTY = "0"; // mosaico completamente transparente: no se sube

type Pt = { x: number; y: number };
type Presence = { name: string; color: string; cursor: Pt | null; layer: string | null };
type Fields = {
  name: string; x: number; y: number; w: number; h: number; visible: boolean;
  opacity: number; blend: string; adj: string; adjEnabled: boolean;
};
type LayerNode = LiveObject<Fields & { tiles: LiveMap<string, string> }>;
type Meta = { width: number; height: number; rev: number; label: string; by: string };
type Storage = { meta: LiveObject<Meta>; layers: LiveMap<string, LayerNode>; order: LiveList<string> };
type StrokeEvent = { t: "s"; m: string; c: string; z: number; p: number[] } | { t: "e" };

declare global {
  interface Liveblocks {
    Presence: Presence;
    Storage: Storage;
    UserMeta: { id: string; info: { name: string; color: string } };
    RoomEvent: StrokeEvent;
  }
}

export interface Peer { connectionId: number; name: string; color: string; cursor: Pt | null; layer: string | null }

export interface CollabHost {
  composite: HTMLCanvasElement;
  getDoc(): Doc | null;
  /** Primer documento recibido al entrar en una sala con contenido. */
  adoptDoc(d: Doc): void;
  /** Se aplicaron cambios remotos; `label` ≠ null si es un paso de historial nuevo. */
  remoteChanged(label: string | null, pixels: boolean): void;
  /** true mientras el usuario pinta, arrastra o transforma (se pospone lo remoto). */
  isEditing(): boolean;
  peersChanged(): void;
  statusChanged(text: string, live: boolean): void;
  redraw(): void;
  toast(msg: string): void;
  progress(text: string | null, pct?: number): void;
}

interface Synced { w: number; h: number; tiles: Map<string, string>; canvas: HTMLCanvasElement | null; version: number; fields: Fields }

export const PEER_COLORS = ["#f43f5e", "#f59e0b", "#10b981", "#06b6d4", "#3b82f6", "#8b5cf6", "#ec4899", "#84cc16"];

export function newRoomId() {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return "lumina-" + [...bytes].map((b) => abc[b % abc.length]).join("");
}

// ---------------------------------------------------------------------------
// Mosaicos

const tileKey = (tx: number, ty: number) => `${tx}_${ty}`;

async function hashTile(img: ImageData): Promise<string> {
  const u32 = new Uint32Array(img.data.buffer, img.data.byteOffset, img.data.byteLength / 4);
  let empty = true;
  for (let i = 0; i < u32.length; i++) if (u32[i] !== 0) { empty = false; break; }
  if (empty) return EMPTY;
  // Las dimensiones forman parte del hash (mosaicos de borde con los mismos bytes).
  const buf = new Uint8Array(img.data.byteLength + 8);
  buf.set(img.data, 0);
  new DataView(buf.buffer).setUint32(img.data.byteLength, img.width);
  new DataView(buf.buffer).setUint32(img.data.byteLength + 4, img.height);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Copia los píxeles de la capa (síncrono) y calcula el hash de cada mosaico. */
async function snapshotTiles(c: HTMLCanvasElement) {
  const ctx = ctx2d(c);
  const raw: [string, ImageData][] = [];
  for (let y = 0, ty = 0; y < c.height; y += TILE, ty++) {
    for (let x = 0, tx = 0; x < c.width; x += TILE, tx++) {
      raw.push([tileKey(tx, ty), ctx.getImageData(x, y, Math.min(TILE, c.width - x), Math.min(TILE, c.height - y))]);
    }
  }
  const out = new Map<string, { hash: string; img: ImageData }>();
  for (const [k, img] of raw) out.set(k, { hash: await hashTile(img), img });
  return out;
}

const encodePng = (img: ImageData) =>
  new Promise<Blob>((res, rej) => {
    const c = createCanvas(img.width, img.height);
    ctx2d(c).putImageData(img, 0, 0);
    c.toBlob((b) => (b ? res(b) : rej(new Error("No se pudo codificar el mosaico"))), "image/png");
  });

async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  });
  await Promise.all(workers);
}

const fieldsOf = (l: Layer): Fields => ({
  name: l.name, x: l.x, y: l.y, w: l.canvas.width, h: l.canvas.height, visible: l.visible,
  opacity: l.opacity, blend: l.blend, adj: JSON.stringify(l.adj), adjEnabled: l.adjEnabled,
});

// ---------------------------------------------------------------------------

export class Collab {
  readonly roomId: string;
  readonly me: { name: string; color: string };
  private readonly host: CollabHost;
  private readonly room: Room;
  private readonly leaveRoom: () => void;
  private root: LiveObject<Storage> | null = null;
  private synced = new Map<string, Synced>();
  private syncedOrder: string[] = [];
  private syncedSize = { w: 0, h: 0 };
  private lastRev = -1;
  private uploaded = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private pushQueued = false;
  private pushLabel: string | null = null;
  private pullQueued = false;
  private unsubs: (() => void)[] = [];
  private closed = false;

  // Trazos en curso de otras personas (vista previa) y cursores suavizados.
  private strokes = new Map<number, { color: string; size: number; erase: boolean; pts: number[]; done: number }>();
  private smooth = new Map<number, Pt>();
  private outStroke: { m: string; c: string; z: number; p: number[] } | null = null;
  private flushTimer = 0;
  private animating = false;

  constructor(roomId: string, me: { name: string; color: string }, host: CollabHost) {
    this.roomId = roomId;
    this.me = me;
    this.host = host;
    const client = createClient({
      // Solo para desarrollo: servidor local de Liveblocks (`npx liveblocks dev`).
      ...(import.meta.env.VITE_LIVEBLOCKS_BASE_URL ? { baseUrl: import.meta.env.VITE_LIVEBLOCKS_BASE_URL as string } : {}),
      throttle: 40,
      lostConnectionTimeout: 8000,
      authEndpoint: async (room) => {
        try {
          const res = await fetch("/api/collab-auth", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ room, name: me.name, color: me.color }),
          });
          const data = await res.json().catch(() => null);
          if (res.ok && data?.token) return { token: data.token as string };
          const reason = data?.error ?? (res.status === 404
            ? "La colaboración necesita el servidor de Netlify (npm run dev:netlify o el sitio publicado)."
            : `Error ${res.status} al autenticar`);
          host.toast(reason);
          host.statusChanged("Sin conexión", false);
          return { error: "forbidden", reason };
        } catch {
          return { error: "network", reason: "Sin conexión" } as { error: string; reason: string };
        }
      },
    });
    const { room, leave } = client.enterRoom(roomId, {
      initialPresence: { name: me.name, color: me.color, cursor: null, layer: null },
      initialStorage: {
        meta: new LiveObject({ width: 0, height: 0, rev: 0, label: "", by: "" }),
        layers: new LiveMap<string, LayerNode>(),
        order: new LiveList([]),
      },
    });
    this.room = room;
    this.leaveRoom = leave;

    this.unsubs.push(
      room.subscribe("status", (s) => {
        const labels: Record<string, string> = {
          initial: "Conectando…", connecting: "Conectando…", connected: "En vivo",
          reconnecting: "Reconectando…", disconnected: "Sin conexión",
        };
        host.statusChanged(labels[s] ?? s, s === "connected");
      }),
      room.subscribe("others", () => {
        for (const id of [...this.smooth.keys()]) if (!room.getOthers().some((o) => o.connectionId === id)) this.smooth.delete(id);
        host.peersChanged();
        this.animate();
      }),
      room.subscribe("event", ({ event, connectionId }) => this.onStrokeEvent(connectionId, event)),
    );
    void this.init();
  }

  private async init() {
    const { root } = await this.room.getStorage();
    if (this.closed) return;
    this.root = root;
    this.unsubs.push(
      this.room.subscribe(root, (updates) => {
        if (updates.some((u) => u.source.origin === "remote")) this.schedulePull();
      }, { isDeep: true }),
    );
    if (root.get("meta").get("width") > 0) {
      this.enqueue(() => this.pull(true));
    } else if (this.host.getDoc()) {
      this.localChange("Documento compartido");
    } else {
      this.host.toast("Sala vacía: abre una imagen y todos la verán");
    }
  }

  rename(name: string) {
    this.me.name = name;
    this.room.updatePresence({ name });
  }

  leave() {
    this.closed = true;
    this.unsubs.forEach((u) => u());
    this.leaveRoom();
  }

  // -------------------------------------------------------------------------
  // Personas

  peers(): Peer[] {
    return this.room.getOthers().map((o) => ({
      connectionId: o.connectionId,
      name: o.presence.name || o.info?.name || "Invitado",
      color: o.presence.color || o.info?.color || "#7c5cff",
      cursor: o.presence.cursor,
      layer: o.presence.layer,
    }));
  }

  setCursor(p: Pt | null) {
    this.room.updatePresence({ cursor: p && { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 } });
  }

  setActiveLayer(uid: string | null) {
    if (this.room.getPresence().layer !== uid) this.room.updatePresence({ layer: uid });
  }

  // -------------------------------------------------------------------------
  // Vista previa de trazos en vivo

  strokePoint(mode: string, color: string, size: number, p: Pt) {
    if (!this.outStroke) this.outStroke = { m: mode, c: color, z: size, p: [] };
    this.outStroke.p.push(Math.round(p.x), Math.round(p.y));
    if (!this.flushTimer) this.flushTimer = window.setTimeout(() => this.flushStroke(), 50);
  }

  strokeEnd() {
    this.flushStroke();
    this.room.broadcastEvent({ t: "e" });
  }

  private flushStroke() {
    clearTimeout(this.flushTimer);
    this.flushTimer = 0;
    const s = this.outStroke;
    if (!s || !s.p.length) return;
    this.room.broadcastEvent({ t: "s", m: s.m, c: s.c, z: s.z, p: s.p });
    // El último punto se repite para que el siguiente lote continúe la línea.
    this.outStroke = { ...s, p: s.p.slice(-2) };
    if (s.p.length <= 2) this.outStroke = null;
  }

  private onStrokeEvent(id: number, ev: StrokeEvent) {
    if (ev.t === "s") {
      const cur = this.strokes.get(id);
      if (cur && !cur.done) cur.pts.push(...ev.p);
      else this.strokes.set(id, { color: ev.c, size: ev.z, erase: ev.m === "eraser", pts: [...ev.p], done: 0 });
    } else {
      const cur = this.strokes.get(id);
      if (cur) cur.done = performance.now();
      // Si los píxeles tardan en llegar, la vista previa se retira igualmente.
      setTimeout(() => { if (this.strokes.get(id) === cur) { this.strokes.delete(id); this.host.redraw(); } }, 6000);
    }
    this.host.redraw();
  }

  /** Dibuja cursores y trazos de los demás sobre el overlay (coordenadas de pantalla). */
  drawOverlay(ctx: CanvasRenderingContext2D, toScreen: (x: number, y: number) => Pt, zoom: number) {
    ctx.save();
    ctx.setLineDash([]);
    for (const s of this.strokes.values()) {
      if (s.pts.length < 2) continue;
      ctx.globalAlpha = 0.65;
      ctx.strokeStyle = s.erase ? "rgba(255,255,255,.8)" : s.color;
      ctx.lineWidth = Math.max(1, s.size * zoom);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (s.erase) ctx.setLineDash([6, 6]);
      ctx.beginPath();
      for (let i = 0; i < s.pts.length; i += 2) {
        const p = toScreen(s.pts[i], s.pts[i + 1]);
        if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y);
      }
      if (s.pts.length === 2) { const p = toScreen(s.pts[0], s.pts[1]); ctx.lineTo(p.x + 0.01, p.y); }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
    ctx.font = "600 11px system-ui, sans-serif";
    for (const peer of this.peers()) {
      if (!peer.cursor) continue;
      const pos = this.smooth.get(peer.connectionId) ?? peer.cursor;
      const p = toScreen(pos.x, pos.y);
      // Flecha estilo Figma
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x + 3.5, p.y + 15);
      ctx.lineTo(p.x + 7, p.y + 9.5);
      ctx.lineTo(p.x + 13, p.y + 9);
      ctx.closePath();
      ctx.fillStyle = peer.color;
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
      const tw = ctx.measureText(peer.name).width;
      const bx = p.x + 12;
      const by = p.y + 14;
      ctx.fillStyle = peer.color;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + 12, 18, 9);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.fillText(peer.name, bx + 6, by + 12.5);
    }
    ctx.restore();
  }

  /** Interpola los cursores para que se muevan con suavidad aunque lleguen a saltos. */
  private animate() {
    if (this.animating) return;
    this.animating = true;
    const step = () => {
      let moving = false;
      for (const peer of this.peers()) {
        if (!peer.cursor) { this.smooth.delete(peer.connectionId); continue; }
        const cur = this.smooth.get(peer.connectionId);
        if (!cur) { this.smooth.set(peer.connectionId, { ...peer.cursor }); continue; }
        const dx = peer.cursor.x - cur.x;
        const dy = peer.cursor.y - cur.y;
        if (Math.abs(dx) + Math.abs(dy) < 0.3) { cur.x = peer.cursor.x; cur.y = peer.cursor.y; continue; }
        cur.x += dx * 0.35;
        cur.y += dy * 0.35;
        moving = true;
      }
      this.host.redraw();
      if (moving && !this.closed) requestAnimationFrame(step);
      else this.animating = false;
    };
    requestAnimationFrame(step);
  }

  // -------------------------------------------------------------------------
  // Sincronización

  private enqueue(fn: () => Promise<void>) {
    this.queue = this.queue.then(fn).catch((err) => {
      console.warn("[collab]", err);
      this.host.toast(`Colaboración: ${err instanceof Error ? err.message : "error"}`);
      this.host.progress(null);
    });
  }

  /** Avisa de un cambio local. `label` = paso de historial; null = cambio en vivo (p. ej. un control deslizante). */
  localChange(label: string | null) {
    if (this.closed) return;
    if (label) this.pushLabel = label;
    if (this.pushQueued) return;
    this.pushQueued = true;
    this.enqueue(async () => {
      this.pushQueued = false;
      const l = this.pushLabel;
      this.pushLabel = null;
      await this.push(l);
    });
  }

  private schedulePull() {
    if (this.pullQueued || this.closed) return;
    this.pullQueued = true;
    this.enqueue(async () => {
      this.pullQueued = false;
      await this.pull(false);
    });
  }

  private async push(label: string | null) {
    const d = this.host.getDoc();
    const root = this.root;
    if (!d || !root || this.closed) return;

    // 1) Píxeles: hash de los mosaicos de las capas que cambiaron.
    const pixelChanges = new Map<string, { w: number; h: number; canvas: HTMLCanvasElement; version: number; tiles: Map<string, string>; changed: string[]; imgs: Map<string, ImageData> }>();
    for (const l of d.layers) {
      const prev = this.synced.get(l.uid);
      const w = l.canvas.width;
      const h = l.canvas.height;
      if (prev && prev.canvas === l.canvas && prev.version === l.version && prev.w === w && prev.h === h) continue;
      const canvas = l.canvas;
      const version = l.version;
      const snap = await snapshotTiles(canvas);
      const sameSize = prev && prev.w === w && prev.h === h;
      const tiles = new Map<string, string>();
      const imgs = new Map<string, ImageData>();
      const changed: string[] = [];
      for (const [k, t] of snap) {
        tiles.set(k, t.hash);
        if (!sameSize || prev.tiles.get(k) !== t.hash) { changed.push(k); imgs.set(k, t.img); }
      }
      if (!changed.length && sameSize) {
        Object.assign(prev, { canvas, version }); // mismo contenido (p. ej. tras deshacer)
        continue;
      }
      pixelChanges.set(l.uid, { w, h, canvas, version, tiles, changed, imgs });
    }

    // 2) Subir los mosaicos nuevos.
    const uploads: { hash: string; img: ImageData }[] = [];
    const seen = new Set<string>();
    for (const c of pixelChanges.values()) {
      for (const k of c.changed) {
        const hash = c.tiles.get(k)!;
        if (hash === EMPTY || this.uploaded.has(hash) || seen.has(hash)) continue;
        seen.add(hash);
        uploads.push({ hash, img: c.imgs.get(k)! });
      }
    }
    const big = uploads.length > 6;
    let done = 0;
    if (big) this.host.progress("Compartiendo cambios…", 0);
    await pool(uploads, 4, async ({ hash, img }) => {
      const body = await encodePng(img);
      const res = await fetch(`/api/tiles?room=${this.roomId}&h=${hash}`, { method: "PUT", headers: { "content-type": "image/png" }, body });
      if (!res.ok) throw new Error(res.status === 404 ? "falta el servidor de Netlify (/api/tiles)" : `no se pudo subir un mosaico (${res.status})`);
      this.uploaded.add(hash);
      if (big) this.host.progress("Compartiendo cambios…", (++done / uploads.length) * 100);
    });
    if (big) this.host.progress(null);
    if (this.closed || this.host.getDoc() !== d) return;

    // 3) Escribir la estructura en una sola operación atómica.
    const order = d.layers.map((l) => l.uid);
    this.room.batch(() => {
      const meta = root.get("meta");
      if (meta.get("width") !== d.width) meta.set("width", d.width);
      if (meta.get("height") !== d.height) meta.set("height", d.height);
      if (label) {
        meta.set("rev", meta.get("rev") + 1);
        meta.set("label", label);
        meta.set("by", this.me.name);
      }
      const layers = root.get("layers");
      const keep = new Set(order);
      for (const k of [...layers.keys()]) if (!keep.has(k)) layers.delete(k);
      for (const l of d.layers) {
        const fields = fieldsOf(l);
        const px = pixelChanges.get(l.uid);
        let node = layers.get(l.uid);
        if (!node) {
          const tiles = px?.tiles ?? this.synced.get(l.uid)?.tiles ?? new Map<string, string>();
          node = new LiveObject({ ...fields, tiles: new LiveMap([...tiles]) });
          layers.set(l.uid, node);
        } else {
          for (const [k, v] of Object.entries(fields) as [keyof Fields, Fields[keyof Fields]][]) {
            if (node.get(k) !== v) node.set(k, v as never);
          }
          if (px) {
            const tm = node.get("tiles");
            for (const k of [...tm.keys()]) if (!px.tiles.has(k)) tm.delete(k);
            for (const k of px.changed) tm.set(k, px.tiles.get(k)!);
          }
        }
      }
      const list = root.get("order");
      if (list.filter(() => true).join() !== order.join()) {
        list.clear();
        for (const uid of order) list.push(uid);
      }
    });

    // 4) Actualizar la base sincronizada.
    for (const l of d.layers) {
      const px = pixelChanges.get(l.uid);
      const prev = this.synced.get(l.uid);
      const fields = fieldsOf(l);
      if (px) this.synced.set(l.uid, { w: px.w, h: px.h, tiles: px.tiles, canvas: px.canvas, version: px.version, fields });
      else if (prev) prev.fields = fields;
    }
    for (const k of [...this.synced.keys()]) if (!order.includes(k)) this.synced.delete(k);
    this.syncedOrder = order;
    this.syncedSize = { w: d.width, h: d.height };
    this.lastRev = root.get("meta").get("rev");
  }

  private async pull(initial: boolean) {
    const root = this.root;
    if (!root || this.closed) return;
    if (this.host.isEditing()) { setTimeout(() => this.schedulePull(), 250); return; }
    const meta = root.get("meta").toJSON();
    if (!meta.width) return;

    const order = root.get("order").filter(() => true);
    const nodes = root.get("layers");
    let d = initial ? null : this.host.getDoc();
    if (initial) { this.synced.clear(); this.syncedOrder = []; this.syncedSize = { w: 0, h: 0 }; }

    // 1) Qué mosaicos hay que descargar.
    type Plan = { uid: string; fields: Fields; tiles: Map<string, string>; need: string[]; resize: boolean };
    const plans: Plan[] = [];
    for (const uid of order) {
      const node = nodes.get(uid);
      if (!node) continue;
      const g = <K extends keyof Fields>(k: K) => node.get(k) as Fields[K];
      const fields: Fields = {
        name: g("name"), x: g("x"), y: g("y"), w: g("w"), h: g("h"), visible: g("visible"),
        opacity: g("opacity"), blend: g("blend"), adj: g("adj"), adjEnabled: g("adjEnabled"),
      };
      const tiles = new Map(node.get("tiles").entries());
      const prev = this.synced.get(uid);
      const local = d?.layers.find((l) => l.uid === uid);
      if (prev && !local) continue; // borrada aquí y aún sin enviar
      const resize = !prev || !local || prev.w !== fields.w || prev.h !== fields.h;
      const need = [...tiles].filter(([k, v]) => resize || prev.tiles.get(k) !== v).map(([k]) => k);
      plans.push({ uid, fields, tiles, need, resize });
    }

    // 2) Descargarlos.
    const hashes = [...new Set(plans.flatMap((p) => p.need.map((k) => p.tiles.get(k)!)).filter((h) => h !== EMPTY))];
    const bitmaps = new Map<string, ImageBitmap>();
    const big = hashes.length > 6;
    let done = 0;
    if (big) this.host.progress(initial ? "Cargando el documento compartido…" : "Recibiendo cambios…", 0);
    await pool(hashes, 6, async (hash) => {
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(`/api/tiles?room=${this.roomId}&h=${hash}`);
        if (res.ok) { bitmaps.set(hash, await createImageBitmap(await res.blob())); break; }
        if (attempt >= 4) throw new Error(`no se pudo descargar un mosaico (${res.status})`);
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
      if (big) this.host.progress(initial ? "Cargando el documento compartido…" : "Recibiendo cambios…", (++done / hashes.length) * 100);
    });
    if (big) this.host.progress(null);
    if (this.closed) return;
    if (this.host.isEditing() || (!initial && this.host.getDoc() !== d)) {
      bitmaps.forEach((b) => b.close());
      setTimeout(() => this.schedulePull(), 250);
      return;
    }

    // 3) Aplicar (síncrono).
    const adopt = !d;
    if (!d) d = new Doc(meta.width, meta.height, this.host.composite);
    else if ((d.width !== meta.width || d.height !== meta.height) &&
      (meta.width !== this.syncedSize.w || meta.height !== this.syncedSize.h)) {
      d.resizeCanvas(meta.width, meta.height);
    }
    let pixels = false;
    const byUid = new Map(d.layers.map((l) => [l.uid, l]));
    const remote = new Set(order);
    for (const p of plans) {
      let l = byUid.get(p.uid);
      if (!l) {
        l = new Layer(p.fields.name, createCanvas(p.fields.w, p.fields.h));
        l.uid = p.uid;
        byUid.set(p.uid, l);
      } else if (p.resize && (l.canvas.width !== p.fields.w || l.canvas.height !== p.fields.h)) {
        l.canvas = createCanvas(p.fields.w, p.fields.h);
      }
      if (p.need.length) {
        const ctx = l.ctx;
        for (const k of p.need) {
          const [tx, ty] = k.split("_").map(Number);
          ctx.clearRect(tx * TILE, ty * TILE, TILE, TILE);
          const bmp = bitmaps.get(p.tiles.get(k)!);
          if (bmp) ctx.drawImage(bmp, tx * TILE, ty * TILE);
        }
        l.touch();
        pixels = true;
      }
      // Propiedades: solo las que cambiaron en remoto respecto a la base.
      const base = this.synced.get(p.uid)?.fields;
      const f = p.fields;
      const take = <K extends keyof Fields>(k: K) => !base || base[k] !== f[k];
      if (take("name")) l.name = f.name;
      if (take("x")) l.x = f.x;
      if (take("y")) l.y = f.y;
      if (take("visible")) l.visible = f.visible;
      if (take("opacity")) l.opacity = f.opacity;
      if (take("blend")) l.blend = f.blend as BlendMode;
      if (take("adjEnabled")) l.adjEnabled = f.adjEnabled;
      if (take("adj")) { try { l.adj = sanitizeAdjustments(JSON.parse(f.adj)); } catch { /* valor corrupto: se ignora */ } }
      this.synced.set(p.uid, { w: f.w, h: f.h, tiles: p.tiles, canvas: l.canvas, version: l.version, fields: { ...f } });
    }
    bitmaps.forEach((b) => b.close());

    // Orden: el remoto si cambió; si no, el local. Capas locales nuevas se conservan.
    const orderChanged = order.join() !== this.syncedOrder.join();
    const localOnly = d.layers.filter((l) => !remote.has(l.uid) && !this.synced.has(l.uid));
    const deletedRemotely = (uid: string) => !remote.has(uid) && this.syncedOrder.includes(uid);
    let layers: Layer[];
    if (orderChanged || adopt) {
      layers = order.map((uid) => byUid.get(uid)).filter((l): l is Layer => !!l);
      layers.push(...localOnly);
    } else {
      layers = d.layers.filter((l) => !deletedRemotely(l.uid));
      for (const uid of order) { const l = byUid.get(uid); if (l && !layers.includes(l) && !d.layers.includes(l)) layers.push(l); }
    }
    for (const uid of [...this.synced.keys()]) if (!remote.has(uid)) this.synced.delete(uid);
    const structural = layers.length !== d.layers.length || layers.some((l, i) => l !== d!.layers[i]);
    d.layers = layers;
    if (!layers.some((l) => l.id === d!.activeId) && layers.length) d.activeId = layers[layers.length - 1].id;
    this.syncedOrder = order;
    this.syncedSize = { w: meta.width, h: meta.height };

    const revChanged = meta.rev !== this.lastRev;
    this.lastRev = meta.rev;
    if (adopt) { this.host.adoptDoc(d); return; }
    const who = meta.by && meta.by !== this.me.name ? ` · ${meta.by}` : "";
    this.host.remoteChanged(revChanged ? `${meta.label || "Cambio"}${who}` : null, pixels || structural);
    // Las vistas previas de trazos ya están reflejadas en los píxeles.
    if (pixels) { for (const [id, s] of this.strokes) if (s.done) this.strokes.delete(id); this.host.redraw(); }
  }
}
