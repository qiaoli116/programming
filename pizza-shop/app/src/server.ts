// The shop page's server: a REST API for the customer and the controls, and an event stream (SSE) for the map.

import express from 'express';
import path from 'node:path';
import type { Desk } from './desk.js';
import { validChatId } from './desk.js';
import { cleanName, cleanPizza } from './menu.js';
import { ROLES, type Orchestrator } from './orchestrator.js';

const KINDS = ['hello', 'new', 'chat', 'form', 'place'];
const QUEUE_WORKERS = Object.values(ROLES).flatMap((r) => r.workers);

export function createApp(orch: Orchestrator, desk: Desk, dirs: { web: string; docs?: string }) {
  const app = express();
  app.use(express.json({ limit: '50kb' }));
  const bad = (res: express.Response, error: string) => res.status(400).json({ error });

  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (e: object) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    send({ type: 'hello', ...orch.snapshot() });
    const off = orch.bus.subscribe(send);
    const beat = setInterval(() => res.write(': beat\n\n'), 20_000);
    req.on('close', () => {
      off();
      clearInterval(beat);
    });
  });

  app.get('/api/state', (_req, res) => res.json(orch.snapshot()));

  app.post('/api/chat', async (req, res) => {
    const { chat, kind, text, notes, draft } = req.body ?? {};
    if (!validChatId(chat)) return bad(res, 'chat must be an id of 4 to 64 letters, digits, - or _');
    if (!KINDS.includes(kind)) return bad(res, `kind must be one of ${KINDS.join(', ')}`);
    if (kind === 'chat' && (typeof text !== 'string' || !text.trim())) return bad(res, 'text is required');
    const reply = await desk.handle({ chat, kind, text, notes: Array.isArray(notes) ? notes.map(String).slice(0, 20) : undefined, draft });
    res.json(reply);
  });

  app.post('/api/orders', (req, res) => {
    const pizza = cleanPizza(req.body?.pizza);
    const address = typeof req.body?.address === 'string' ? req.body.address.trim().slice(0, 80) : '';
    const name = cleanName(req.body?.name);
    if (!pizza || !address || !name) return bad(res, 'pizza (with a size), address and name are required');
    orch.bus.emit({ type: 'log', part: 'shop', text: 'POST /api/orders  (order form)', data: { pizza, name, address } });
    res.status(201).json(orch.place(pizza, address, name, 'form'));
  });

  app.post('/api/walkin', (req, res) => {
    const n = Math.max(1, Math.min(6, Number(req.body?.n) || 1));
    for (let i = 0; i < n; i++) setTimeout(() => orch.walkIn(), i * 700);
    res.json({ ok: true, n });
  });

  app.post('/api/workers/:id/break', (req, res) => {
    const id = req.params.id;
    if (!QUEUE_WORKERS.includes(id)) return bad(res, `only ${QUEUE_WORKERS.join(', ')} can take a break`);
    const on = typeof req.body?.on === 'boolean' ? req.body.on : !orch.prog[id].onBreak;
    orch.setBreak(id, on);
    res.json({ id, onBreak: on });
  });

  app.post('/api/control', (req, res) => {
    const { paused, auto } = req.body ?? {};
    if (typeof paused === 'boolean') orch.setPaused(paused);
    if (typeof auto === 'boolean') orch.setAuto(auto);
    res.json(orch.config());
  });

  app.get('/', (_req, res) => res.sendFile(path.join(dirs.web, 'shop.html')));
  app.use(express.static(dirs.web));
  if (dirs.docs) app.use('/docs', express.static(dirs.docs));
  return app;
}
