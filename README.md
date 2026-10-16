# Lumina Studio

Mini-clon de Photoshop para la web, con IA. Vite + TypeScript sin frameworks, listo para Netlify.

## Funciones

**Editor**
- Capas: crear, duplicar, eliminar, reordenar, ocultar, renombrar (doble clic), opacidad, 16 modos de fusión, combinar hacia abajo, acoplar.
- Herramientas: mover (V), marco rectangular (M), recortar (C), pincel (B), borrador (E), tampón de clonar (S, Alt+clic = origen), bote de pintura (G), texto (T), cuentagotas (I), mano (H / barra espaciadora).
- Pincel con dureza, opacidad y presión del lápiz (tabletas / Apple Pencil).
- Ajustes **no destructivos** por capa: exposición, brillo, contraste, altas luces, sombras, temperatura, matiz, saturación, intensidad, tono, enfoque, desenfoque, viñeta, grano, B&N, sepia, invertir. Preajustes con vista previa.
- Imagen: rotar, voltear, recortar, cambiar tamaño.
- **Transformación libre (⌘T)**: escalar desde esquinas/lados (⇧ libre, ⌥ desde el centro), rotar arrastrando fuera del cuadro (⇧ = pasos de 15°), voltear y valores numéricos.
- Historial de 40 pasos (⌘Z / ⇧⌘Z) con panel para saltar a cualquier estado.
- **Autoguardado** en el navegador y botón «Continuar donde lo dejaste» al volver.
- **Proyectos `.lumina`** (⇧⌘S) que conservan capas, ajustes y modos de fusión.
- **Comparar con el original**: mantén presionada `\` (o `<`) o el botón «Antes / después».
- Vista previa rápida a resolución reducida mientras arrastras controles, pintas o transformas (≈10× más fluido en fotos de 12 MP); al soltar se calcula a calidad completa.
- Valores numéricos editables en cada ajuste, interruptor **fx** por capa, capas reordenables arrastrando, teclas `1`…`0` para opacidad, mover la selección/recorte arrastrando dentro, zoom con pellizco en pantallas táctiles y ayuda de atajos (`?`).
- Abrir, arrastrar y soltar, pegar (⌘V). Exportar PNG / JPG / WebP.

**IA**
- **Asistente (Claude)**: escribe lo que quieres («look cinematográfico», «corrige la luz», «reencuadra con regla de tercios»). Claude ve una miniatura de la imagen y devuelve ajustes, recorte y acciones que el editor aplica. Corre en una función de Netlify, así la API key nunca llega al navegador.
- **Quitar fondo / aislar sujeto** (MODNet) y **efecto retrato por profundidad** (Depth Anything v2): se ejecutan **en el navegador** con transformers.js en un Web Worker. Sin servidor ni coste; el modelo se descarga la primera vez (~25 MB) y queda en caché.

## Desarrollo local

```bash
npm install
npm run dev          # solo el editor (la IA local funciona, el asistente no)
```

Para probar también el asistente (la función `/api/ai`):

```bash
cp .env.example .env   # y pon tu ANTHROPIC_API_KEY
netlify dev            # http://localhost:8888
```

### Colaboración en local

```bash
npx liveblocks dev     # servidor local de Liveblocks en :1153 (requiere Bun)
# en .env: LIVEBLOCKS_SECRET_KEY=sk_localdev, LIVEBLOCKS_BASE_URL y VITE_LIVEBLOCKS_BASE_URL=http://localhost:1153
netlify dev
```

## Colaboración en tiempo real

**Compartir** crea un enlace de sala (`?sala=…`). Quien lo abre escribe su nombre y edita en vivo:
cursores con nombre, avatares, trazos en directo, capas, ajustes e historial sincronizados
(«Pincel · Ana»). La estructura viaja por Liveblocks; los píxeles, en mosaicos de 512 px
guardados en Netlify Blobs (`/api/tiles`), y solo se suben los mosaicos que cambian.

## Despliegue en Netlify

1. `netlify deploy --prod` con la CLI, o conecta el repositorio de GitHub en Netlify
   (**Add new site → Import an existing project**). El `netlify.toml` ya define el build.
2. En **Site configuration → Environment variables** añade las variables de `.env.example`:
   `ANTHROPIC_API_KEY`, `LIVEBLOCKS_SECRET_KEY`, `SITE_USER`, `SITE_PASSWORD` y `AUTH_SECRET`.
3. Vuelve a desplegar.

El sitio completo (páginas y `/api/*`) está protegido por login
(`netlify/edge-functions/auth.ts`). Para cambiar la contraseña, cambia `SITE_PASSWORD`;
para cerrar todas las sesiones abiertas, cambia `AUTH_SECRET`. Salir: `/__logout`.

> Las funciones síncronas de Netlify tienen un límite de tiempo. El asistente usa `effort: "low"` y una miniatura de 1024 px para responder rápido; si ves timeouts, sube el límite de la función en el panel de Netlify.

## Estructura

```
src/
  main.ts              UI, herramientas, atajos, comandos
  editor/doc.ts        documento, capas, composición, historial
  editor/adjustments.ts  motor de ajustes (procesamiento de píxeles)
  editor/transform.ts  transformación libre
  editor/project.ts    autoguardado (IndexedDB) y archivos .lumina
  ai/worker.ts         transformers.js (quitar fondo, profundidad)
  ai/local.ts          aplica máscaras / desenfoque por profundidad
  ai/assistant.ts      cliente de /api/ai
  collab/collab.ts     colaboración en tiempo real (Liveblocks + mosaicos)
netlify/functions/ai.mts  función que llama a Claude (claude-opus-5-5, salida estructurada con Zod)
```
