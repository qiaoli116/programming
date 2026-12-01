// The relay (../relay/relay.mjs) and the tunnel (src/tunnel.ts) together, in front of a real shop server with
// fake agents. Everything runs on localhost; nothing goes to the cloud.

import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { makeShop, until } from './helpers.js';
import { createApp } from '../src/server.js';
import { startTunnel } from '../src/tunnel.js';

const relayFile = path.resolve(__dirname, '../../relay/relay.mjs');
const SECRET = 'test-secret-0123456789';
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

async function setup({ classCode = '', teacherKey = '', tunnel = true } = {}) {
  const shop = makeShop();
  cleanup.push(() => { shop.orch.stop(); shop.desk.stop(); });
  const app = createApp(shop.orch, shop.desk, { web: path.resolve(__dirname, '../web') });
  const appServer = app.listen(0);
  cleanup.push(() => { appServer.closeAllConnections(); appServer.close(); });
  const appPort = await new Promise<number>((r) => appServer.on('listening', () => r((appServer.address() as AddressInfo).port)));

  const { createRelay } = await import(relayFile as string);
  const logs: string[] = [];
  const relay = createRelay({ secret: SECRET, classCode, teacherKey, log: (t: string) => logs.push(t) });
  const relayPort = await listen(relay);
  cleanup.push(() => { relay.closeAllConnections(); relay.close(); });
  const base = `http://127.0.0.1:${relayPort}`;

  let t: ReturnType<typeof startTunnel> | null = null;
  if (tunnel) {
    t = startTunnel({ url: base, secret: SECRET, port: appPort, log: () => {} });
    cleanup.push(() => t!.stop());
    await until(() => t!.connected);
  }
  return { shop, relay, base, appPort, logs, tunnel: t };
}

describe('relay', () => {
  it('says the shop is closed while the PC is not connected, and opens when it connects', async () => {
    const { base, appPort, relay } = await setup({ tunnel: false });
    expect((await fetch(`${base}/`)).status).toBe(503);
    expect(await (await fetch(`${base}/api/state`)).json()).toEqual({ error: 'the shop is closed' });

    const wrong = startTunnel({ url: base, secret: 'not-the-secret-at-all', port: appPort, log: () => {} });
    await new Promise((r) => setTimeout(r, 150));
    expect(wrong.connected).toBe(false);
    wrong.stop();

    const right = startTunnel({ url: base, secret: SECRET, port: appPort, log: () => {} });
    cleanup.push(() => right.stop());
    await until(() => right.connected);
    expect(relay.status().connected).toBe(true);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Pizza Shop');
  });

  it('a student orders through the relay: chat, place, and the ticket appears on the board', async () => {
    const { base, shop } = await setup();
    const chat = (body: object) => fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat: 'c-student1', ...body }) }).then((r) => r.json());
    await chat({ kind: 'hello' });
    const r = await chat({ kind: 'chat', text: "small ham to 3 C St, I'm Mia" });
    expect(r.draft).toMatchObject({ size: 'small', toppings: ['ham'], address: '3 C St', name: 'Mia' });
    const placed = await chat({ kind: 'place' });
    expect(placed.ticket).toMatchObject({ status: 'NEW', name: 'Mia', chat: 'c-student1' });
    expect(shop.board.all()).toHaveLength(1);
  });

  it('streams events through the tunnel and lets go when the page closes', async () => {
    const { base, relay, shop } = await setup();
    const ac = new AbortController();
    const res = await fetch(`${base}/api/events`, { signal: ac.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    let text = '';
    const readUntil = async (re: RegExp) => { while (!re.test(text)) text += new TextDecoder().decode((await reader.read()).value); };
    await readUntil(/"type":"hello"/);
    shop.orch.place({ size: 'small', crust: 'classic', toppings: ['basil'] }, '1 A St', 'Sam', 'form');
    await readUntil(/"type":"ticket"/); // a live event, written after the stream opened
    expect(relay.status().pending).toBe(1);
    ac.abort();
    await until(() => relay.status().pending === 0);
  });

  it('asks for the class code, then remembers it', async () => {
    const { base } = await setup({ classCode: 'pizza42' });
    expect(await (await fetch(`${base}/`)).text()).toContain('class code');
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    const bad = await fetch(`${base}/_join`, { method: 'POST', body: new URLSearchParams({ code: 'nope' }), redirect: 'manual' });
    expect(bad.status).toBe(401);
    const ok = await fetch(`${base}/_join`, { method: 'POST', body: new URLSearchParams({ code: 'pizza42' }), redirect: 'manual' });
    expect(ok.status).toBe(303);
    const cookie = ok.headers.get('set-cookie')!.split(';')[0];
    expect((await fetch(`${base}/api/state`, { headers: { cookie } })).status).toBe(200);
  });

  it('students get the customer panel and no controls; the teacher gets everything', async () => {
    const { base, shop } = await setup({ teacherKey: 'teach-me' });
    const home = await fetch(`${base}/`, { redirect: 'manual' });
    expect(home.status).toBe(303);
    expect(home.headers.get('location')).toBe('/?solo');
    expect((await fetch(`${base}/?solo`)).status).toBe(200);
    const pause = () => fetch(`${base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ paused: true }) });
    let cookie = '';
    expect((await pause()).status).toBe(403);
    expect((await fetch(`${base}/api/walkin`, { method: 'POST' })).status).toBe(403);
    expect(shop.orch.config().paused).toBe(false);

    const login = await fetch(`${base}/teacher`, { method: 'POST', body: new URLSearchParams({ key: 'teach-me' }), redirect: 'manual' });
    cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect((await fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' })).status).toBe(200);
    expect((await pause()).status).toBe(200);
    expect(shop.orch.config().paused).toBe(true);
  });
});
