import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Config } from "@netlify/functions";

/**
 * Asistente de edición: recibe una miniatura del lienzo + una instrucción en
 * lenguaje natural y devuelve ajustes estructurados que el editor aplica.
 * La API key vive solo aquí (variable de entorno ANTHROPIC_API_KEY en Netlify).
 */

const Adjustments = z.object({
  exposure: z.number().describe("-100..100"),
  brightness: z.number().describe("-100..100"),
  contrast: z.number().describe("-100..100"),
  highlights: z.number().describe("-100..100, negativo recupera altas luces"),
  shadows: z.number().describe("-100..100, positivo levanta sombras"),
  saturation: z.number().describe("-100..100"),
  vibrance: z.number().describe("-100..100"),
  hue: z.number().describe("-180..180 grados"),
  temperature: z.number().describe("-100 (frío/azul) .. 100 (cálido/ámbar)"),
  tint: z.number().describe("-100 (verde) .. 100 (magenta)"),
  sharpen: z.number().describe("0..100"),
  blur: z.number().describe("0..40 píxeles"),
  vignette: z.number().describe("0..100"),
  grain: z.number().describe("0..100"),
  grayscale: z.number().describe("0..100"),
  sepia: z.number().describe("0..100"),
  invert: z.boolean(),
});

const AssistantResponse = z.object({
  reply: z
    .string()
    .describe("Explicación breve en español de lo que hiciste y por qué (máx. 3 frases)."),
  adjustments: Adjustments.describe(
    "Valores ABSOLUTOS finales para la capa activa (no deltas). Copia los actuales si no deben cambiar.",
  ),
  crop: z
    .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
    .nullable()
    .describe("Recorte opcional en coordenadas normalizadas 0..1, o null si no hay que recortar."),
  actions: z
    .array(
      z.enum([
        "remove_background",
        "depth_blur",
        "flip_horizontal",
        "flip_vertical",
        "rotate_cw",
        "rotate_ccw",
      ]),
    )
    .describe("Herramientas locales que el editor debe ejecutar después, en orden. Vacío si ninguna."),
});

const SYSTEM = `Eres el motor de IA de Lumina Studio, un editor de imágenes web tipo Photoshop.
Recibes una miniatura de la imagen actual, los ajustes actuales de la capa activa y una instrucción del usuario.
Devuelve los ajustes finales que logran lo que pide, con criterio de retocador profesional:
- Sé sutil salvo que pidan algo extremo; evita clipping de luces y colores fluorescentes.
- "Auto-mejorar": corrige exposición, balance de blancos, contraste y viveza según lo que veas en la imagen.
- Looks con nombre (cinematográfico, vintage, film, moody, B&N, etc.) se construyen combinando ajustes.
- Usa "crop" solo si piden reencuadrar/recortar; respeta la regla de los tercios y mantén al sujeto.
- Usa "actions" solo cuando la instrucción lo requiera (quitar fondo, desenfocar fondo/efecto retrato, girar, voltear).
- Si te preguntan algo sobre la imagen sin pedir cambios, responde en "reply" y devuelve los ajustes actuales sin cambios.
Responde siempre en español.`;

const RequestBody = z.object({
  prompt: z.string().min(1).max(2000),
  image: z.string().max(4_000_000), // JPEG base64 sin prefijo data:
  mediaType: z.enum(["image/jpeg", "image/png", "image/webp"]).default("image/jpeg"),
  current: Adjustments.partial(),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) }))
    .max(12)
    .default([]),
});

const client = new Anthropic();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export default async (req: Request) => {
  if (req.method !== "POST") return json(405, { error: "Método no permitido" });
  if (!process.env.ANTHROPIC_API_KEY) {
    return json(500, { error: "Falta ANTHROPIC_API_KEY en las variables de entorno de Netlify." });
  }

  const parsedBody = RequestBody.safeParse(await req.json().catch(() => null));
  if (!parsedBody.success) return json(400, { error: "Solicitud inválida" });
  const { prompt, image, mediaType, current, history } = parsedBody.data;

  // El historial previo va como texto; solo el turno actual lleva la imagen.
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  for (const turn of history) {
    const last = messages[messages.length - 1];
    if (last && last.role === turn.role) continue; // mantener alternancia user/assistant
    if (messages.length === 0 && turn.role !== "user") continue;
    messages.push({ role: turn.role, content: turn.content });
  }
  if (messages.length && messages[messages.length - 1].role === "user") messages.pop();
  messages.push({
    role: "user",
    content: [
      { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
      {
        type: "text",
        text: `Ajustes actuales de la capa activa: ${JSON.stringify(current)}\n\nInstrucción: ${prompt}`,
      },
    ],
  });

  try {
    const response = await client.beta.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 4096,
      // Esfuerzo bajo: respuesta rápida para no superar el timeout de las funciones de Netlify.
      output_config: { effort: "low", format: betaZodOutputFormat(AssistantResponse) },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      messages,
    });

    if (response.stop_reason === "refusal") {
      return json(422, { error: "La IA no pudo procesar esta solicitud." });
    }
    if (response.stop_reason === "max_tokens" || !response.parsed_output) {
      return json(502, { error: "La IA devolvió una respuesta incompleta. Inténtalo de nuevo." });
    }
    return json(200, response.parsed_output);
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      return json(500, { error: "ANTHROPIC_API_KEY inválida." });
    }
    if (error instanceof Anthropic.RateLimitError) {
      return json(429, { error: "Demasiadas solicitudes, espera unos segundos." });
    }
    if (error instanceof Anthropic.BadRequestError) {
      return json(400, { error: `Solicitud rechazada por la API: ${error.message}` });
    }
    if (error instanceof Anthropic.APIError) {
      return json(502, { error: `Error de la API (${error.status ?? "red"}).` });
    }
    console.error(error);
    return json(500, { error: "Error interno del servidor." });
  }
};

export const config: Config = { path: "/api/ai" };
