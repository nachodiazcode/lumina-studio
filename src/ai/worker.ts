/// <reference lib="webworker" />
// Worker que ejecuta modelos de visión en el navegador con transformers.js.
// Los modelos se descargan una vez desde Hugging Face y quedan en la caché del navegador.
import { pipeline, RawImage, env } from "@huggingface/transformers";

env.allowLocalModels = false;

type Task = "background" | "depth";

const MODELS: Record<Task, { task: "background-removal" | "depth-estimation"; model: string }> = {
  background: { task: "background-removal", model: "Xenova/modnet" },
  depth: { task: "depth-estimation", model: "onnx-community/depth-anything-v2-small" },
};

const loaded = new Map<Task, Promise<any>>();

async function getPipeline(task: Task, id: number) {
  if (!loaded.has(task)) {
    const { task: name, model } = MODELS[task];
    // WASM (CPU): en pruebas, WebGPU con fp32 devolvía máscaras corruptas para MODNet.
    loaded.set(
      task,
      pipeline(name as any, model, {
        device: "wasm",
        dtype: "fp32",
        progress_callback: (p: any) => {
          if (p.status === "progress" && typeof p.progress === "number") {
            self.postMessage({ id, type: "progress", file: p.file, progress: p.progress });
          }
        },
      }).catch((err) => {
        loaded.delete(task); // permitir reintentar si falló la descarga
        throw err;
      }),
    );
  }
  return loaded.get(task)!;
}

self.onmessage = async (e: MessageEvent) => {
  const { id, task, data, width, height } = e.data as {
    id: number; task: Task; data: Uint8ClampedArray; width: number; height: number;
  };
  try {
    const pipe = await getPipeline(task, id);
    self.postMessage({ id, type: "status", message: "Procesando…" });
    const image = new RawImage(data, width, height, 4);
    if (task === "background") {
      const out: RawImage = await pipe(image);
      // Solo devolvemos el canal alfa (la máscara).
      const alpha = new Uint8ClampedArray(out.width * out.height);
      for (let i = 0; i < alpha.length; i++) alpha[i] = out.data[i * 4 + 3];
      self.postMessage({ id, type: "done", data: alpha, width: out.width, height: out.height }, [alpha.buffer]);
    } else {
      const out = await pipe(image);
      const depth: RawImage = out.depth;
      const d = new Uint8ClampedArray(depth.data);
      self.postMessage({ id, type: "done", data: d, width: depth.width, height: depth.height }, [d.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
