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
    return new Response("smash-social ok");
  },
};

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
      const key = "tok:" + m.n;
      const tok = await this.ctx.storage.get(key);
      if (tok && tok !== m.k) {
        ws.send(JSON.stringify({ t: "err", m: "that username is already claimed by someone else" }));
        return ws.close(1008, "name taken");
      }
      if (!tok) await this.ctx.storage.put(key, m.k);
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
