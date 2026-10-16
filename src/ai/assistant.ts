// Cliente del asistente de IA (función de Netlify /api/ai, que llama a Claude).
import type { Adjustments } from "../editor/adjustments";
import { createCanvas, ctx2d } from "../editor/doc";

export type AiAction =
  | "remove_background"
  | "depth_blur"
  | "flip_horizontal"
  | "flip_vertical"
  | "rotate_cw"
  | "rotate_ccw";

export interface AiResult {
  reply: string;
  adjustments: Adjustments;
  crop: { x: number; y: number; width: number; height: number } | null;
  actions: AiAction[];
}

export interface ChatTurn { role: "user" | "assistant"; content: string }

function thumbnail(src: HTMLCanvasElement, max = 1024) {
  const s = Math.min(1, max / Math.max(src.width, src.height));
  const c = createCanvas(src.width * s, src.height * s);
  const ctx = ctx2d(c);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}

export async function askAssistant(
  prompt: string,
  image: HTMLCanvasElement,
  current: Adjustments,
  history: ChatTurn[],
): Promise<AiResult> {
  const res = await fetch("/api/ai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt,
      image: thumbnail(image),
      mediaType: "image/jpeg",
      current,
      history: history.slice(-8),
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 404) throw new Error("La función /api/ai no está disponible. Usa `netlify dev` en local o despliega en Netlify.");
    throw new Error(body?.error ?? `Error ${res.status}`);
  }
  return body as AiResult;
}
