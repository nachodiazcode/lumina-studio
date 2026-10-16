// Acceso con usuario y contraseña para todo el sitio (páginas y /api/*).
// Credenciales en variables de entorno de Netlify: SITE_USER, SITE_PASSWORD y
// AUTH_SECRET (clave para firmar la cookie de sesión). Nada de esto va en el código.
// Tipos mínimos del entorno de Edge Functions (Deno), sin dependencias extra.
type Context = { next(): Promise<Response> };
declare const Netlify: { env: { get(key: string): string | undefined } };

const COOKIE = "lumina_session";
const MAX_AGE = 60 * 60 * 24 * 30; // 30 días
const enc = new TextEncoder();

const env = (k: string) => Netlify.env.get(k) ?? "";

async function hmac(data: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env("AUTH_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Comparación en tiempo constante (no revela cuántos caracteres coinciden). */
async function safeEqual(a: string, b: string) {
  const [ha, hb] = await Promise.all([hmac(`cmp:${a}`), hmac(`cmp:${b}`)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

async function validSession(req: Request) {
  const raw = req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw) return false;
  const [exp, sig] = raw.split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(`session:${exp}`));
}

const safeNext = (n: string | null) => (n && n.startsWith("/") && !n.startsWith("//") ? n : "/");

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function loginPage(next: string, error = false) {
  return new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lumina Studio · Entrar</title><link rel="icon" href="/favicon.svg">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.4 Inter,system-ui,sans-serif;color:#e7e7ee;
background:#0b0c0f radial-gradient(circle at 50% 30%,rgba(124,92,255,.22),transparent 60%)}
form{width:min(340px,calc(100vw - 32px));background:#15161b;border:1px solid #2a2b33;border-radius:14px;padding:26px;box-shadow:0 30px 80px rgba(0,0,0,.6)}
h1{margin:0 0 4px;font-size:20px}p{margin:0 0 18px;color:#9a9aa8}
label{display:block;color:#9a9aa8;margin-bottom:12px}
input{display:block;width:100%;margin-top:5px;padding:10px 11px;border-radius:8px;border:1px solid #2a2b33;background:#0b0c0f;color:#fff;font:inherit}
input:focus{outline:2px solid #7c5cff;border-color:transparent}
button{width:100%;padding:11px;border:0;border-radius:8px;background:linear-gradient(135deg,#7c5cff,#5b3dff);color:#fff;font:600 14px/1 inherit;cursor:pointer;margin-top:6px}
.err{background:rgba(244,63,94,.12);border:1px solid rgba(244,63,94,.4);color:#fda4af;padding:8px 10px;border-radius:8px;margin-bottom:14px}
</style></head><body>
<form method="post" action="/__login">
<h1>Lumina Studio</h1><p>Inicia sesión para editar.</p>
${error ? '<div class="err" role="alert">Usuario o contraseña incorrectos.</div>' : ""}
<input type="hidden" name="next" value="${esc(next)}">
<label>Usuario<input name="user" autocomplete="username" required autofocus></label>
<label>Contraseña<input name="password" type="password" autocomplete="current-password" required></label>
<button>Entrar</button>
</form></body></html>`,
    { status: error ? 401 : 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  if (url.pathname === "/favicon.svg") return context.next();
  if (!env("SITE_USER") || !env("SITE_PASSWORD") || !env("AUTH_SECRET")) {
    return new Response("Falta configurar SITE_USER, SITE_PASSWORD y AUTH_SECRET en Netlify.", { status: 500 });
  }

  if (url.pathname === "/__login" && req.method === "POST") {
    const form = await req.formData();
    const next = safeNext(String(form.get("next") ?? "/"));
    const okUser = await safeEqual(String(form.get("user") ?? "").trim(), env("SITE_USER"));
    const okPass = await safeEqual(String(form.get("password") ?? ""), env("SITE_PASSWORD"));
    if (!okUser || !okPass) {
      await new Promise((r) => setTimeout(r, 700)); // frena intentos a ciegas
      return loginPage(next, true);
    }
    const exp = Math.floor(Date.now() / 1000) + MAX_AGE;
    return new Response(null, {
      status: 303,
      headers: {
        location: next,
        "set-cookie": `${COOKIE}=${exp}.${await hmac(`session:${exp}`)}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  }

  if (url.pathname === "/__logout") {
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` },
    });
  }

  if (await validSession(req)) return context.next();

  if (url.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "Sesión expirada: recarga la página e inicia sesión." }), {
      status: 401, headers: { "content-type": "application/json" },
    });
  }
  return loginPage(url.pathname + url.search);
};

export const config = { path: "/*" };
