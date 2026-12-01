// The PC side of the relay. The shop connects OUT to the relay (no open ports on this machine), and every
// request a student sends to the relay arrives here, is replayed against the local shop server, and the
// answer is streamed back. Event streams (SSE) work the same way: data flows back as it is written.
//
// Messages, JSON over one WebSocket:
//   PC → relay   {t:'hello', secret}                    first message; the relay closes on a wrong secret
//   relay → PC   {t:'welcome'}
//   relay → PC   {t:'req', id, method, path, headers, b64}
//   PC → relay   {t:'head', id, status, headers} · {t:'data', id, b64} · {t:'end', id}
//   relay → PC   {t:'abort', id}                       the student closed the page or the request

import http from 'node:http';

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']);

export interface TunnelOptions { url: string; secret: string; port: number; log?: (text: string) => void }

export function startTunnel({ url, secret, port, log = console.log }: TunnelOptions) {
  const wsUrl = `${url.replace(/\/+$/, '').replace(/^http/, 'ws')}/_tunnel`;
  const live = new Map<number, http.ClientRequest>();
  let ws: WebSocket | null = null;
  let stopped = false;
  let delay = 1000;
  let timer: NodeJS.Timeout | undefined;
  let connected = false;

  const send = (m: object) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };

  function connect() {
    const sock = new WebSocket(wsUrl);
    ws = sock;
    sock.onopen = () => sock.send(JSON.stringify({ t: 'hello', secret }));
    sock.onmessage = (ev) => {
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.t === 'welcome') {
        connected = true;
        delay = 1000;
        log(`relay: connected, the shop is online at ${url}`);
      } else if (m.t === 'req') forward(m);
      else if (m.t === 'abort') {
        live.get(m.id)?.destroy();
        live.delete(m.id);
      }
    };
    sock.onerror = () => {};
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      for (const r of live.values()) r.destroy();
      live.clear();
      if (connected) log(`relay: disconnected (${ev.code}${ev.reason ? ` ${ev.reason}` : ''}), reconnecting…`);
      else if (ev.code === 4003) log('relay: the relay refused RELAY_SECRET. Check it matches the one set on Cloud Run.');
      else log(`relay: could not connect to ${wsUrl}, retrying in ${Math.round(delay / 1000)} s`);
      connected = false;
      if (stopped) return;
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, ev.code === 4003 ? 60_000 : 15_000);
    };
  }

  function forward(m: { id: number; method: string; path: string; headers: Record<string, string>; b64: string }) {
    const { id } = m;
    const req = http.request({ host: '127.0.0.1', port, method: m.method, path: m.path, headers: m.headers }, (res) => {
      const headers: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(res.headers)) if (!HOP.has(k)) headers[k] = v;
      send({ t: 'head', id, status: res.statusCode, headers });
      res.on('data', (c: Buffer) => send({ t: 'data', id, b64: c.toString('base64') }));
      res.on('end', () => {
        live.delete(id);
        send({ t: 'end', id });
      });
    });
    req.on('error', (e) => {
      if (!live.has(id)) return; // aborted on purpose
      live.delete(id);
      send({ t: 'head', id, status: 502, headers: { 'content-type': 'text/plain' } });
      send({ t: 'data', id, b64: Buffer.from(`shop server error: ${e.message}`).toString('base64') });
      send({ t: 'end', id });
    });
    live.set(id, req);
    req.end(Buffer.from(m.b64 || '', 'base64'));
  }

  connect();
  return {
    get connected() { return connected; },
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const r of live.values()) r.destroy();
      ws?.close();
    },
  };
}
