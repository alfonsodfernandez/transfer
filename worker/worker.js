// Cloudflare Worker: almacén temporal cifrado (15 min) para la web de transferencia.
// El servidor solo ve datos cifrados: el cifrado/descifrado ocurre en el navegador.

const TTL = 15 * 60;                     // segundos de vida de cada archivo
const CHUNK_MAX = 20 * 1024 * 1024 + 64; // trozo cifrado máximo (20 MB + IV/tag)
const MAX_FAILS = 10;                    // intentos fallidos antes de bloquear la IP 15 min

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    let res;
    try {
      res = await handle(req, env);
    } catch (e) {
      res = text("Error interno", 500);
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    out.headers.set("Cache-Control", "no-store");
    out.headers.set("Referrer-Policy", "no-referrer");
    return out;
  },
};

async function handle(req, env) {
  if (!env.AUTH_HASH) return text("Falta configurar AUTH_HASH", 500);

  const auth = await checkAuth(req, env);
  if (auth === "locked") return text("Demasiados intentos fallidos", 429);
  if (auth !== "ok") return text("No autorizado", 401);

  const maxChunks = parseInt(env.MAX_CHUNKS || "5", 10);
  const now = Math.floor(Date.now() / 1000);
  const url = new URL(req.url);
  const p = url.pathname.split("/").filter(Boolean);
  const KV = env.FILES;

  // GET /files -> lista de archivos vivos
  if (req.method === "GET" && p.length === 1 && p[0] === "files") {
    const items = [];
    let cursor;
    do {
      const r = await KV.list({ prefix: "m:", cursor });
      for (const k of r.keys) {
        if (!k.metadata || (k.expiration && k.expiration <= now)) continue;
        items.push({ id: k.name.slice(2), exp: k.expiration, m: k.metadata.m, c: k.metadata.c, s: k.metadata.s });
      }
      cursor = r.list_complete ? undefined : r.cursor;
    } while (cursor);
    return json(items);
  }

  // POST /upload -> reserva un id y fija la caducidad
  if (req.method === "POST" && p.length === 1 && p[0] === "upload") {
    const b = await req.json().catch(() => ({}));
    if (!Number.isInteger(b.chunks) || b.chunks < 1 || b.chunks > maxChunks) return text("Archivo demasiado grande", 413);
    return json({ id: randomHex(16), exp: now + TTL });
  }

  // PUT /chunk/:id/:n?exp=  -> sube un trozo cifrado
  if (req.method === "PUT" && p.length === 3 && p[0] === "chunk") {
    const [, id, nStr] = p;
    const n = parseInt(nStr, 10);
    const exp = parseInt(url.searchParams.get("exp"), 10);
    if (!validId(id) || !(n >= 0 && n < maxChunks)) return text("Petición inválida", 400);
    if (!(exp >= now + 60 && exp <= now + TTL + 5)) return text("Subida caducada, vuelve a intentarlo", 410);
    const body = await req.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > CHUNK_MAX) return text("Trozo inválido", 413);
    await KV.put(`c:${id}:${n}`, body, { expiration: exp });
    return json({ ok: true });
  }

  // POST /commit/:id -> publica el archivo en la lista
  if (req.method === "POST" && p.length === 2 && p[0] === "commit") {
    const id = p[1];
    const b = await req.json().catch(() => ({}));
    if (!validId(id) || typeof b.m !== "string" || b.m.length > 800) return text("Petición inválida", 400);
    if (!Number.isInteger(b.c) || b.c < 1 || b.c > maxChunks) return text("Petición inválida", 400);
    if (!(b.exp >= now + 60 && b.exp <= now + TTL + 5)) return text("Subida caducada, vuelve a intentarlo", 410);
    await KV.put(`m:${id}`, "", { expiration: b.exp, metadata: { m: b.m, c: b.c, s: Number(b.s) || 0 } });
    return json({ ok: true });
  }

  // GET /chunk/:id/:n -> descarga un trozo cifrado
  if (req.method === "GET" && p.length === 3 && p[0] === "chunk") {
    const [, id, nStr] = p;
    if (!validId(id) || !/^\d+$/.test(nStr)) return text("Petición inválida", 400);
    const data = await KV.get(`c:${id}:${nStr}`, "arrayBuffer");
    if (!data) return text("No existe o ha caducado", 404);
    return new Response(data, { headers: { "Content-Type": "application/octet-stream" } });
  }

  // DELETE /files/:id -> borra ya
  if (req.method === "DELETE" && p.length === 2 && p[0] === "files") {
    const id = p[1];
    if (!validId(id)) return text("Petición inválida", 400);
    const { metadata } = await KV.getWithMetadata(`m:${id}`);
    const count = metadata && metadata.c ? metadata.c : maxChunks;
    await KV.delete(`m:${id}`);
    await Promise.all(Array.from({ length: count }, (_, i) => KV.delete(`c:${id}:${i}`)));
    return json({ ok: true });
  }

  return text("No encontrado", 404);
}

async function checkAuth(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = `f:${await sha256hex(ip)}`;
  const fails = parseInt((await env.FILES.get(failKey)) || "0", 10);
  if (fails >= MAX_FAILS) return "locked";

  const h = req.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const ok = token.length > 0 && safeEqual(await sha256hex(token), env.AUTH_HASH.trim().toLowerCase());
  if (!ok) {
    await env.FILES.put(failKey, String(fails + 1), { expirationTtl: TTL });
    return "no";
  }
  return "ok";
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function randomHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const validId = (id) => /^[0-9a-f]{32}$/.test(id);
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const text = (t, status) => new Response(t, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
