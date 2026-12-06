import { DurableObject } from "cloudflare:workers";

const NAME = /^[a-z0-9_]{3,16}$/;
const TTL = 7 * 24 * 3600 * 1000; // undelivered messages are kept 7 days
const MAXQ = 100;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket")
        return new Response("expected websocket", { status: 426 });
      return env.SOCIAL.get(env.SOCIAL.idFromName("main")).fetch(req);
    }
    if (url.pathname.startsWith("/api/")) {
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      };
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (req.method !== "POST" || !["/api/signup", "/api/login", "/api/save"].includes(url.pathname))
        return new Response("not found", { status: 404, headers: cors });
      const r = await env.ACCOUNTS.get(env.ACCOUNTS.idFromName("main")).fetch(req);
      const h = new Headers(r.headers);
      for (const k in cors) h.set(k, cors[k]);
      return new Response(r.body, { status: r.status, headers: h });
    }
    return new Response("smash-social ok");
  },
};

// ---- accounts: username + password, saved on the server so any browser can log in ----
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

async function pbkdf2(pw, salt) {
  const e = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", e.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const b = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: e.encode(salt), iterations: 100000, hash: "SHA-256" }, k, 256);
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const rand = () => [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, "0")).join("");

function clean(d) {
  if (!d || typeof d !== "object") return null;
  if (!Number.isFinite(d.money) || d.money < 0 || !Array.isArray(d.own) || d.own.length > 60) return null;
  if (!d.own.every((x) => typeof x === "string" && x.length < 40)) return null;
  const o = { ...d };
  delete o.s; delete o.h;
  o.v = Number.isFinite(o.v) ? o.v | 0 : 0;
  if (JSON.stringify(o).length > 400000) return null;
  return o;
}

export class Accounts extends DurableObject {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    let b;
    try { b = await req.json(); } catch { return json({ e: "bad request" }, 400); }
    const n = typeof b.n === "string" ? b.n : "";
    if (!NAME.test(n)) return json({ e: "Username: 3-16 letters, numbers or _" }, 400);
    const key = "acc:" + n;
    const a = await this.ctx.storage.get(key);

    if (path === "/api/signup") {
      if (typeof b.p !== "string" || b.p.length < 4 || b.p.length > 100) return json({ e: "Password needs at least 4 characters" }, 400);
      if (a) return json({ e: "That username is taken" }, 409);
      const d = clean(b.d);
      if (!d) return json({ e: "bad account data" }, 400);
      const salt = rand(), t = rand();
      await this.ctx.storage.put(key, { salt, hash: await pbkdf2(b.p, salt), tk: [t], d, fail: 0, lock: 0 });
      return json({ t, d });
    }

    if (path === "/api/login") {
      if (!a) return json({ e: "nouser" }, 404);
      if (typeof b.p !== "string" || b.p.length > 100) return json({ e: "bad request" }, 400);
      if (a.lock > Date.now()) return json({ e: "Too many tries. Wait a minute" }, 429);
      if ((await pbkdf2(b.p, a.salt)) !== a.hash) {
        a.fail = (a.fail || 0) + 1;
        if (a.fail >= 8) { a.lock = Date.now() + 60000; a.fail = 0; }
        await this.ctx.storage.put(key, a);
        return json({ e: "Wrong username or password" }, 401);
      }
      const t = rand();
      a.tk = [...(a.tk || []), t].slice(-5);
      a.fail = 0;
      await this.ctx.storage.put(key, a);
      return json({ t, d: a.d });
    }

    if (path === "/api/verify") {
      const ok = a && typeof b.t === "string" && (a.tk || []).includes(b.t);
      return json({ ok: !!ok }, ok ? 200 : 401);
    }

    if (path === "/api/save") {
      if (!a || typeof b.t !== "string" || !(a.tk || []).includes(b.t)) return json({ e: "bad token" }, 401);
      const d = clean(b.d);
      if (!d) return json({ e: "bad account data" }, 400);
      if (d.v < (a.d.v | 0)) return json({ ok: 1, stale: 1 });
      a.d = d;
      await this.ctx.storage.put(key, a);
      return json({ ok: 1 });
    }
    return json({ e: "not found" }, 404);
  }
}

export class Social extends DurableObject {
  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  find(name) {
    return this.ctx.getWebSockets().find((w) => w.deserializeAttachment()?.n === name);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 600) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const me = ws.deserializeAttachment()?.n;

    if (m.t === "hello") {
      if (!NAME.test(m.n) || typeof m.k !== "string" || m.k.length < 16 || m.k.length > 80) return ws.close(1008, "bad hello");
      // the login token from /api/login or /api/signup proves this connection owns the name
      const chk = await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName("main")).fetch(
        new Request("https://accounts/api/verify", { method: "POST", body: JSON.stringify({ n: m.n, t: m.k }) }));
      if (!chk.ok) {
        ws.send(JSON.stringify({ t: "err", m: "login expired - log out and log in again" }));
        return ws.close(1008, "auth");
      }
      for (const o of this.ctx.getWebSockets()) // one connection per name
        if (o !== ws && o.deserializeAttachment()?.n === m.n) { try { o.close(1000, "replaced"); } catch {} }
      ws.serializeAttachment({ n: m.n, srv: "", sn: "" });
      ws.send(JSON.stringify({ t: "ready" }));
      const ik = "in:" + m.n, q = (await this.ctx.storage.get(ik)) || [];
      if (q.length) {
        await this.ctx.storage.delete(ik);
        const now = Date.now();
        for (const it of q) if (now - it.x < TTL) ws.send(JSON.stringify({ t: "chat", n: it.f, m: it.m }));
      }
      return;
    }
    if (!me) return;

    if (m.t === "pres") {
      const srv = /^[\w-]{0,48}$/.test(m.srv || "") ? m.srv || "" : "";
      ws.serializeAttachment({ n: me, srv, sn: String(m.name || "").slice(0, 24) });
    } else if (m.t === "who" && Array.isArray(m.names)) {
      const p = {};
      for (const n of m.names.slice(0, 200)) {
        if (!NAME.test(n)) continue;
        const s = this.find(n);
        if (s) { const a = s.deserializeAttachment(); p[n] = [a.srv, a.sn]; }
      }
      ws.send(JSON.stringify({ t: "who", p }));
    } else if (m.t === "to" && NAME.test(m.to) && typeof m.m === "string" && m.m.length <= 160 && m.to !== me) {
      const s = this.find(m.to);
      if (s) { try { s.send(JSON.stringify({ t: "chat", n: me, m: m.m })); return; } catch {} }
      const ik = "in:" + m.to, q = (await this.ctx.storage.get(ik)) || [];
      if (q.some((e) => e.f === me && e.m === m.m)) return; // dedupe resends
      q.push({ f: me, m: m.m, x: Date.now() });
      await this.ctx.storage.put(ik, q.slice(-MAXQ));
    }
  }

  async webSocketClose(ws, code, reason) { try { ws.close(code, reason); } catch {} }
  async webSocketError() {}
}
