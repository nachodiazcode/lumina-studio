// Autenticación de Liveblocks: entrega un token de acceso a una sala de edición.
// La clave secreta (LIVEBLOCKS_SECRET_KEY) nunca llega al navegador.
// Modelo "cualquiera con el enlace puede editar", como un archivo compartido de Figma.
import type { Config } from "@netlify/functions";
import { Liveblocks } from "@liveblocks/node";

const ROOM_RE = /^lumina-[a-z0-9]{12}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default async (req: Request) => {
  if (req.method !== "POST") return json(405, { error: "Método no permitido" });
  const secret = process.env.LIVEBLOCKS_SECRET_KEY;
  if (!secret) return json(500, { error: "Falta LIVEBLOCKS_SECRET_KEY en las variables de entorno de Netlify." });

  let body: { room?: unknown; name?: unknown; color?: unknown };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Cuerpo inválido" });
  }
  const room = typeof body.room === "string" ? body.room : "";
  if (!ROOM_RE.test(room)) return json(403, { error: "Sala inválida" });
  const name = (typeof body.name === "string" ? body.name.trim() : "").slice(0, 32) || "Invitado";
  const color = typeof body.color === "string" && COLOR_RE.test(body.color) ? body.color : "#7c5cff";

  try {
    const baseUrl = process.env.LIVEBLOCKS_BASE_URL; // solo desarrollo: `npx liveblocks dev`
    const liveblocks = new Liveblocks(baseUrl ? { secret, baseUrl } : { secret });
    const session = liveblocks.prepareSession(`u-${crypto.randomUUID()}`, { userInfo: { name, color } });
    session.allow(room, session.FULL_ACCESS);
    const { body: token, status } = await session.authorize();
    return new Response(token, { status, headers: { "content-type": "application/json" } });
  } catch (err) {
    console.error("Liveblocks auth", err);
    return json(500, { error: "No se pudo conectar con Liveblocks. Revisa LIVEBLOCKS_SECRET_KEY." });
  }
};

export const config: Config = { path: "/api/collab-auth" };
