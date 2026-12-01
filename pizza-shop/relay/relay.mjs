// The relay: a public front door for the pizza shop that runs on your PC.
//
// Your PC connects OUT to the relay over a WebSocket (the "tunnel") and proves it knows RELAY_SECRET.
// Students' browsers send HTTP requests to the relay; the relay passes each one down the tunnel, and the
// PC streams the answer back (event streams included). Nothing about the shop lives here: no agents,
// no board, no Claude. With the PC off, the relay answers "shop closed".
//
// Settings (environment variables):
//   RELAY_SECRET   required. The key the PC must present to connect the tunnel.
//   CLASS_CODE     optional. If set, visitors must type it once (kept in a cookie for 12 hours).
//   TEACHER_KEY    optional. If set, only someone who typed it at /teacher gets the full shop view and
//                  the controls (pause, breaks, walk-ins). Everyone else gets the customer panel (?solo).
//   PORT           set by Cloud Run (default 8080).

import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const MAX_BODY = 64 * 1024;
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host', 'content-length']);
const CONTROL = [/^\/api\/control$/, /^\/api\/walkin$/, /^\/api\/workers\/[^/]+\/break$/];

export function createRelay({ secret, classCode = '', teacherKey = '', log = console.log } = {}) {
  if (!secret || secret.length < 16) throw new Error('RELAY_SECRET must be at least 16 characters');
  const sign = (what) => crypto.createHmac('sha256', secret).update(what).digest('base64url').slice(0, 32);
  const same = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const CLASS = sign(`class:${classCode}`);
  const TEACH = sign(`teacher:${teacherKey}`);

  let tunnel = null; // the PC's WebSocket, once it has said hello with the secret
  const pending = new Map(); // request id -> { res, started }
  let nextId = 1;

  const server = http.createServer((req, res) => handle(req, res).catch((e) => {
    log(`relay error: ${e.message}`);
    if (!res.headersSent) send(res, 500, 'text/plain', 'relay error');
    else res.end();
  }));

  // ---------------------------------------------------------------- the tunnel from the PC
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/_tunnel') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.on('pong', () => (ws.alive = true));
      let ok = false;
      const hello = setTimeout(() => ws.close(4001, 'no hello'), 5000);
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        if (!ok) {
          clearTimeout(hello);
          if (m.t !== 'hello' || !same(m.secret, secret)) return ws.close(4003, 'wrong secret');
          ok = true;
          if (tunnel) tunnel.close(4000, 'replaced by a newer connection');
          tunnel = ws;
          ws.send(JSON.stringify({ t: 'welcome' }));
          log('the shop PC connected');
          return;
        }
        fromPc(m);
      });
      ws.on('close', () => {
        clearTimeout(hello);
        if (tunnel !== ws) return;
        tunnel = null;
        log('the shop PC disconnected');
        for (const [id, p] of pending) {
          if (!p.res.headersSent) send(p.res, 502, 'text/plain', 'the shop PC went offline');
          else p.res.end();
          pending.delete(id);
        }
      });
      ws.on('error', () => {});
    });
  });
  // keep the tunnel alive through proxies; a PC that stops answering is dropped
  const ping = setInterval(() => {
    if (!tunnel) return;
    if (tunnel.alive === false) return tunnel.terminate();
    tunnel.alive = false;
    tunnel.ping();
  }, 25_000);
  server.on('close', () => clearInterval(ping));

  function fromPc(m) {
    const p = pending.get(m.id);
    if (!p) return;
    if (m.t === 'head') {
      p.res.writeHead(m.status, { ...m.headers, 'x-accel-buffering': 'no' });
      p.res.flushHeaders();
    } else if (m.t === 'data') p.res.write(Buffer.from(m.b64, 'base64'));
    else if (m.t === 'end') {
      p.res.end();
      pending.delete(m.id);
    }
  }

  // ---------------------------------------------------------------- students' requests
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const isTeacher = !!teacherKey && same(cookies.tch, TEACH);
    const inClass = !classCode || isTeacher || same(cookies.cls, CLASS);

    if (path === '/_health') return send(res, 200, 'text/plain', tunnel ? 'ok, shop PC connected' : 'ok, shop PC offline');
    if (path === '/_join' && req.method === 'POST') {
      const form = new URLSearchParams((await readBody(req)).toString());
      if (!same(form.get('code')?.trim() ?? '', classCode)) return send(res, 401, 'text/html', page('Class code', joinForm('That code is not right. Try again.')));
      res.setHeader('Set-Cookie', cookie('cls', CLASS, 12 * 3600, secureReq(req)));
      return redirect(res, '/');
    }
    if (path === '/teacher') {
      if (!teacherKey) return redirect(res, '/');
      if (req.method === 'POST') {
        const form = new URLSearchParams((await readBody(req)).toString());
        if (!same(form.get('key') ?? '', teacherKey)) return send(res, 401, 'text/html', page('Teacher', teacherForm('Wrong key.')));
        res.setHeader('Set-Cookie', cookie('tch', TEACH, 12 * 3600, secureReq(req)));
        return redirect(res, '/');
      }
      return send(res, 200, 'text/html', page('Teacher', teacherForm('')));
    }

    if (!inClass) {
      if (path.startsWith('/api/')) return send(res, 401, 'application/json', JSON.stringify({ error: 'class code needed' }));
      return send(res, 200, 'text/html', page('Class code', joinForm('')));
    }
    if (teacherKey && !isTeacher) {
      // students: the customer panel only, and no shop controls
      if (path === '/' && !url.searchParams.has('solo')) return redirect(res, '/?solo');
      if (req.method !== 'GET' && CONTROL.some((r) => r.test(path))) return send(res, 403, 'application/json', JSON.stringify({ error: 'only the teacher can do that' }));
    }
    if (!tunnel) {
      if (path.startsWith('/api/')) return send(res, 503, 'application/json', JSON.stringify({ error: 'the shop is closed' }));
      return send(res, 503, 'text/html', page('Closed', '<h1>🍕 The shop is closed</h1><p>The teacher\'s computer is not connected right now. Try again in a minute.</p>'));
    }

    const body = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req);
    if (body === null) return send(res, 413, 'text/plain', 'too large');
    const id = nextId++;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && k !== 'cookie') headers[k] = v;
    headers['x-forwarded-for'] = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
    pending.set(id, { res });
    tunnel.send(JSON.stringify({ t: 'req', id, method: req.method, path: req.url, headers, b64: body.toString('base64') }));
    res.on('close', () => {
      if (!pending.has(id)) return;
      pending.delete(id);
      tunnel?.send(JSON.stringify({ t: 'abort', id }));
    });
  }

  server.status = () => ({ connected: !!tunnel, pending: pending.size });
  return server;
}

// ---------------------------------------------------------------- small helpers
function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { resolve(null); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
const send = (res, status, type, text) => { res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' }); res.end(text); };
const redirect = (res, to) => { res.writeHead(303, { location: to }); res.end(); };
const secureReq = (req) => req.headers['x-forwarded-proto'] === 'https';
const cookie = (k, v, maxAge, secure) => `${k}=${v}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
function parseCookies(h = '') {
  const out = {};
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const joinForm = (err) => `<h1>🍕 Pizza Shop</h1><p>Type the class code your teacher gave you.</p>
  <form method="post" action="/_join"><input name="code" autofocus autocomplete="off" placeholder="Class code"><button>Enter</button></form>${err ? `<p class="err">${esc(err)}</p>` : ''}`;
const teacherForm = (err) => `<h1>🍕 Teacher</h1><p>The teacher key opens the full shop view and the controls.</p>
  <form method="post" action="/teacher"><input name="key" type="password" autofocus placeholder="Teacher key"><button>Enter</button></form>${err ? `<p class="err">${esc(err)}</p>` : ''}`;
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Pizza Shop</title><style>
body{font:16px/1.5 system-ui,sans-serif;background:#faf7f2;color:#222;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px}
main{background:#fff;border:1px solid #e6ded3;border-radius:12px;padding:24px 28px;max-width:380px;width:100%}
h1{font-size:1.3rem;margin:0 0 8px}form{display:flex;gap:8px;margin-top:12px}
input{flex:1;font:inherit;padding:8px 10px;border:1px solid #d6ccbf;border-radius:8px;min-width:0}
button{font:inherit;padding:8px 14px;border:0;border-radius:8px;background:#c2410c;color:#fff;cursor:pointer}.err{color:#b91c1c}
</style></head><body><main>${body}</main></body></html>`;

// ---------------------------------------------------------------- run it
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('relay.mjs')) {
  const port = Number(process.env.PORT) || 8080;
  const relay = createRelay({ secret: process.env.RELAY_SECRET, classCode: process.env.CLASS_CODE || '', teacherKey: process.env.TEACHER_KEY || '' });
  relay.listen(port, () => console.log(`relay on port ${port} · class code ${process.env.CLASS_CODE ? 'on' : 'off'} · teacher key ${process.env.TEACHER_KEY ? 'on' : 'off'}`));
  process.on('SIGTERM', () => relay.close(() => process.exit(0)));
}
