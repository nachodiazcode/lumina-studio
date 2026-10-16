// Almacén de mosaicos (tiles) de píxeles para la colaboración.
// Cada mosaico de 512×512 se guarda en Netlify Blobs con su hash de contenido como
// clave, así es inmutable: se cachea para siempre y nunca se sobrescribe.
import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";

const ROOM_RE = /^lumina-[a-z0-9]{12}$/;
const HASH_RE = /^[a-f0-9]{32}$/;
const MAX_BYTES = 2 * 1024 * 1024; // un PNG de 512×512 nunca debería pasar de ~1 MB

const text = (status: number, msg: string) => new Response(msg, { status });

export default async (req: Request) => {
  const url = new URL(req.url);
  const room = url.searchParams.get("room") ?? "";
  const hash = url.searchParams.get("h") ?? "";
  if (!ROOM_RE.test(room) || !HASH_RE.test(hash)) return text(400, "Parámetros inválidos");

  // Consistencia fuerte: quien recibe el aviso por Liveblocks debe poder leer el mosaico al instante.
  const store = getStore({ name: "lumina-tiles", consistency: "strong" });
  const key = `${room}/${hash}`;

  if (req.method === "GET") {
    const data = await store.get(key, { type: "arrayBuffer" });
    if (!data) return text(404, "No encontrado");
    return new Response(data, {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" },
    });
  }

  if (req.method === "PUT") {
    if (req.headers.get("content-type") !== "image/png") return text(415, "Solo PNG");
    const data = await req.arrayBuffer();
    if (data.byteLength > MAX_BYTES) return text(413, "Mosaico demasiado grande");
    // Firma PNG: evita que se use el almacén para otra cosa.
    const sig = new Uint8Array(data, 0, Math.min(8, data.byteLength));
    if (sig.length < 8 || sig[0] !== 0x89 || sig[1] !== 0x50 || sig[2] !== 0x4e || sig[3] !== 0x47) {
      return text(415, "Solo PNG");
    }
    await store.set(key, data, { onlyIfNew: true });
    return new Response(null, { status: 204 });
  }

  return text(405, "Método no permitido");
};

export const config: Config = { path: "/api/tiles" };
