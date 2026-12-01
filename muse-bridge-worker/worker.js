// Muse Bridge 中继 —— Cloudflare Worker + Durable Object
// 部署方法见同目录 README-DEPLOY.md。
// 需要配置：
//   - Durable Object 绑定：变量名 BRIDGE，类名 Bridge
//   - 环境变量 RELAY_TOKEN：值 = 手机 Muse Bridge 应用主界面显示的「访问令牌」
//
// 接口（手机端与控制端共用 RELAY_TOKEN 鉴权）：
//   POST /register {token, device}            -> {ok, session}        手机注册
//   GET  /cmd?session=...                     -> 200 {id, steps} | 204 手机长轮询取指令
//   POST /result {id, ok, results}            -> {ok}                 手机回结果
//   POST /send {steps:[...]}  (Bearer token)  -> {ok, id}             控制端下指令
//   GET  /wait?id=...         (Bearer token)  -> {ok, results} | {ok:false,error:"timeout"}
//   GET  /status              (Bearer token)  -> {ok, phone_online, last_seen, queued}

export class Bridge {
  constructor(state, env) {
    this.env = env;
    this.session = null;
    this.device = "";
    this.lastSeen = 0;
    this.queue = [];            // [{id, steps}]
    this.results = new Map();   // id -> {ok, results, ts}
    this.cmdWaiters = [];       // [resolve]
    this.resultWaiters = new Map(); // id -> [resolve]
    this.seq = 0;
  }

  json(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  bearerOk(req) {
    const h = req.headers.get("authorization") || "";
    return h === "Bearer " + this.env.RELAY_TOKEN;
  }

  wakeCmd() {
    const w = this.cmdWaiters.splice(0);
    for (const r of w) r();
  }

  wakeResult(id) {
    const w = this.resultWaiters.get(id) || [];
    this.resultWaiters.delete(id);
    for (const r of w) r();
  }

  waitCmd(ms) {
    return new Promise((resolve) => {
      const done = () => resolve();
      this.cmdWaiters.push(done);
      setTimeout(() => {
        const i = this.cmdWaiters.indexOf(done);
        if (i >= 0) this.cmdWaiters.splice(i, 1);
        resolve();
      }, ms);
    });
  }

  waitResult(id, ms) {
    return new Promise((resolve) => {
      const done = () => resolve();
      if (!this.resultWaiters.has(id)) this.resultWaiters.set(id, []);
      this.resultWaiters.get(id).push(done);
      setTimeout(() => {
        const arr = this.resultWaiters.get(id) || [];
        const i = arr.indexOf(done);
        if (i >= 0) arr.splice(i, 1);
        resolve();
      }, ms);
    });
  }

  cleanup() {
    const now = Date.now();
    for (const [id, r] of this.results) {
      if (now - r.ts > 10 * 60 * 1000) this.results.delete(id);
    }
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    this.cleanup();

    if (path === "/register" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (e) { /* ignore */ }
      if (!body.token || body.token !== this.env.RELAY_TOKEN) {
        return this.json({ ok: false, error: "bad token" }, 401);
      }
      this.session = crypto.randomUUID();
      this.device = String(body.device || "");
      this.lastSeen = Date.now();
      return this.json({ ok: true, session: this.session });
    }

    if (path === "/cmd" && req.method === "GET") {
      const s = url.searchParams.get("session") || "";
      if (s !== this.session && !this.bearerOk(req)) {
        return this.json({ ok: false, error: "bad session" }, 403);
      }
      this.lastSeen = Date.now();
      if (this.queue.length === 0) {
        await this.waitCmd(25000);
      }
      this.lastSeen = Date.now();
      if (this.queue.length > 0) {
        const cmd = this.queue.shift();
        return this.json({ id: cmd.id, steps: cmd.steps });
      }
      return new Response(null, { status: 204 });
    }

    if (path === "/result" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (e) { /* ignore */ }
      if (!body.id) return this.json({ ok: false, error: "no id" }, 400);
      this.lastSeen = Date.now();
      this.results.set(String(body.id), {
        ok: !!body.ok,
        results: body.results || [],
        ts: Date.now(),
      });
      this.wakeResult(String(body.id));
      return this.json({ ok: true });
    }

    if (path === "/send" && req.method === "POST") {
      if (!this.bearerOk(req)) return this.json({ ok: false, error: "bad token" }, 401);
      let body = {};
      try { body = await req.json(); } catch (e) { /* ignore */ }
      if (!Array.isArray(body.steps)) {
        return this.json({ ok: false, error: "steps must be an array" }, 400);
      }
      const id = "c" + (++this.seq) + "-" + Date.now().toString(36);
      this.queue.push({ id, steps: body.steps });
      this.wakeCmd();
      return this.json({ ok: true, id });
    }

    if (path === "/wait" && req.method === "GET") {
      if (!this.bearerOk(req)) return this.json({ ok: false, error: "bad token" }, 401);
      const id = url.searchParams.get("id") || "";
      if (!id) return this.json({ ok: false, error: "no id" }, 400);
      if (!this.results.has(id)) {
        await this.waitResult(id, 50000);
      }
      if (this.results.has(id)) {
        const r = this.results.get(id);
        this.results.delete(id);
        return this.json({ ok: r.ok, results: r.results });
      }
      return this.json({ ok: false, error: "timeout" });
    }

    if (path === "/status" && req.method === "GET") {
      if (!this.bearerOk(req)) return this.json({ ok: false, error: "bad token" }, 401);
      return this.json({
        ok: true,
        phone_online: Date.now() - this.lastSeen < 60000 && !!this.session,
        last_seen: this.lastSeen,
        device: this.device,
        queued: this.queue.length,
      });
    }

    return this.json({ ok: false, error: "not found" }, 404);
  }
}

export default {
  async fetch(req, env) {
    const stub = env.BRIDGE.get(env.BRIDGE.idFromName("bridge"));
    return stub.fetch(req);
  },
};
