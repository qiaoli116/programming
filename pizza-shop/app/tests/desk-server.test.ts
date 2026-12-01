import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import { makeShop, until, TestProvider } from './helpers.js';
import { createApp } from '../src/server.js';

let stop: (() => void) | null = null;
afterEach(() => stop?.());

/** A shop whose queue workers are held, so placed tickets stay NEW until the test lets them go. */
function shop(provider = new TestProvider()) {
  const s = makeShop({}, provider);
  stop = () => {
    s.orch.stop();
    s.desk.stop();
  };
  return s;
}

describe('order desk', () => {
  it('builds a draft from chat, prices it by code, and places it', async () => {
    const { desk, provider } = shop();
    const hi = await desk.handle({ chat: 'chat-1', kind: 'hello' });
    expect(hi.replies[0]).toMatch(/Hi!/);
    const r = await desk.handle({ chat: 'chat-1', kind: 'chat', text: 'large pepperoni, thin crust to 5 Main St, my name is Sam Lee' });
    expect(r.draft).toEqual({ size: 'large', crust: 'thin', toppings: ['pepperoni'], address: '5 Main St', name: 'Sam Lee' });
    expect(r.notes).toEqual(['📝 large pepperoni, thin crust · $16.50 · for Sam Lee']);
    const placed = await desk.handle({ chat: 'chat-1', kind: 'chat', text: 'place it' });
    expect(placed.ticket).toMatchObject({ status: 'NEW', price: 16.5, chat: 'chat-1', source: 'chat', name: 'Sam Lee' });
    expect(placed.notes[0]).toMatch(/^📌 Order #\d+ placed/);
    expect(placed.added.map((m) => m.kind)).toEqual(['desk', 'note', 'desk']); // "Placing it now!", the note, then the confirmation
    // the desk agent is always given the menu, the draft and what is missing
    const last = provider.sent.filter((s) => s.role === 'desk').at(-1)!.message;
    expect(last).toMatchObject({ kind: 'placed', ticket: { status: 'NEW', changeable: true } });
    expect(last.menu.toppings).toContain('pepperoni');
  });

  it('will not place an order that is missing something', async () => {
    const { desk, board } = shop();
    await desk.handle({ chat: 'chat-2', kind: 'chat', text: 'small ham' });
    const r = await desk.handle({ chat: 'chat-2', kind: 'place' });
    expect(r.notes).toEqual(['Still needed: the delivery address, your name.']);
    expect(board.all()).toHaveLength(0);
  });

  it('needs a name, and a second order remembers the name and address', async () => {
    const { desk, orch } = shop();
    await desk.handle({ chat: 'chat-n', kind: 'chat', text: 'small ham to 2 B St' });
    const r = await desk.handle({ chat: 'chat-n', kind: 'place' });
    expect(r.notes).toEqual(['Still needed: your name.']);
    const named = await desk.handle({ chat: 'chat-n', kind: 'chat', text: "I'm Priya" });
    expect(named.draft.name).toBe('Priya');
    const placed = await desk.handle({ chat: 'chat-n', kind: 'place' });
    expect(placed.ticket!.name).toBe('Priya');
    orch.board.get(placed.ticket!.id)!.status = 'DELIVERED';
    const again = await desk.handle({ chat: 'chat-n', kind: 'new' });
    expect(again.draft).toEqual({ size: null, crust: 'classic', toppings: [], address: '2 B St', name: 'Priya' });
  });

  it('drops what is not on the menu, even if the agent proposes it', async () => {
    const provider = new TestProvider();
    provider.answer.desk = () => ({ say: 'Sure', bubble: '', set: { size: 'giant', crust: 'stuffed', address: '', name: ' Bob  #42 ' }, add: ['gold leaf', 'ham'], remove: [], place: false });
    const { desk } = shop(provider);
    const r = await desk.handle({ chat: 'chat-3', kind: 'chat', text: 'giant gold leaf pizza with ham' });
    expect(r.draft).toEqual({ size: null, crust: 'classic', toppings: ['ham'], address: '', name: 'Bob' });
  });

  it('changes a placed ticket while it is NEW, and says "too late" after', async () => {
    const provider = new TestProvider();
    const { desk, orch } = shop(provider);
    await desk.handle({ chat: 'chat-4', kind: 'chat', text: 'small basil to 1 A St, name: Mo' });
    const placed = await desk.handle({ chat: 'chat-4', kind: 'place' });
    const id = placed.ticket!.id;
    const changed = await desk.handle({ chat: 'chat-4', kind: 'chat', text: 'add ham and make it large' });
    expect(changed.ticket!.pizza).toEqual({ size: 'large', crust: 'classic', toppings: ['basil', 'ham'] });
    expect(changed.notes[0]).toMatch(new RegExp(`^✏️ #${id} is now`));

    provider.hold = true;
    await orch.start();
    await until(() => orch.board.get(id)!.status === 'COOKING');
    provider.hold = false; // the kitchen stays held mid-cook; the desk answers again
    // an agent that ignores "changeable: false" and proposes the change anyway: code refuses it
    provider.answer.desk = () => ({ say: 'Done!', bubble: '', set: { size: '', crust: '', address: '', name: '' }, add: ['olives'], remove: [], place: false });
    const r = await desk.handle({ chat: 'chat-4', kind: 'chat', text: 'add olives' });
    expect(r.notes.join(' ')).toMatch(new RegExp(`Too late to change #${id}`));
    expect(orch.board.get(id)!.pizza.toppings).not.toContain('olives');
    provider.release();
  });

  it('hello after a reload gives back the chat so far, without asking the agent', async () => {
    const { desk, provider } = shop();
    await desk.handle({ chat: 'chat-5', kind: 'hello' });
    await desk.handle({ chat: 'chat-5', kind: 'chat', text: 'medium olives' });
    const n = provider.sent.length;
    const again = await desk.handle({ chat: 'chat-5', kind: 'hello' });
    expect(provider.sent.length).toBe(n);
    expect(again.log!.map((m) => m.kind)).toEqual(['desk', 'me', 'desk', 'note']);
    expect(again.draft.size).toBe('medium');
  });

  it('when the desk agent fails, the customer gets a hiccup and the next message works', async () => {
    const provider = new TestProvider();
    const { desk } = shop(provider);
    await desk.handle({ chat: 'chat-6', kind: 'hello' });
    provider.failNext.desk = 1;
    const r = await desk.handle({ chat: 'chat-6', kind: 'chat', text: 'small ham' });
    expect(r.replies[0]).toMatch(/hiccup/);
    const ok = await desk.handle({ chat: 'chat-6', kind: 'chat', text: 'small ham' });
    expect(ok.draft.size).toBe('small');
    expect(provider.opened.desk).toBe(2);
  });

  it('keeps at most maxSessions desk sessions open', async () => {
    const provider = new TestProvider();
    const s = makeShop({}, provider);
    const { Desk } = await import('../src/desk.js');
    const desk = new Desk(s.orch, provider, { spare: false, maxSessions: 2 });
    for (const id of ['c-aa', 'c-bb', 'c-cc']) await desk.handle({ chat: id, kind: 'hello' });
    expect(s.orch.prog.desk.caption).toBe('2 chat sessions');
    desk.stop();
  });
});

describe('server', () => {
  it('checks what it is sent', async () => {
    const { orch, desk } = shop();
    const app = createApp(orch, desk, { web: __dirname });
    await request(app).post('/api/chat').send({ chat: 'x', kind: 'hello' }).expect(400);
    await request(app).post('/api/chat').send({ chat: 'chat-ok', kind: 'shout' }).expect(400);
    await request(app).post('/api/chat').send({ chat: 'chat-ok', kind: 'chat', text: '  ' }).expect(400);
    await request(app).post('/api/orders').send({ pizza: { size: 'huge' }, address: '1 A St', name: 'Mo' }).expect(400);
    await request(app).post('/api/orders').send({ pizza: { size: 'small', toppings: ['ham'] }, address: '1 A St' }).expect(400); // no name
    await request(app).post('/api/workers/desk/break').send({}).expect(400);
  });

  it('takes an order from the form and from chat', async () => {
    const { orch, desk, board } = shop();
    const app = createApp(orch, desk, { web: __dirname });
    const res = await request(app).post('/api/orders').send({ pizza: { size: 'medium', crust: 'thin', toppings: ['ham', 'caviar'] }, address: '9 Oak Ave', name: 'Mo' }).expect(201);
    expect(res.body).toMatchObject({ status: 'NEW', price: 13.5, source: 'form', name: 'Mo', pizza: { toppings: ['ham'] } });
    const chat = await request(app).post('/api/chat').send({ chat: 'chat-web', kind: 'chat', text: 'small olives to 2 B St' }).expect(200);
    expect(chat.body.draft.toppings).toEqual(['olives']);
    expect(board.all()).toHaveLength(1);
  });

  it('controls: pause, break, walk-ins', async () => {
    const { orch, desk } = shop();
    const app = createApp(orch, desk, { web: __dirname });
    expect((await request(app).post('/api/control').send({ paused: true })).body.paused).toBe(true);
    expect((await request(app).post('/api/workers/kitchen-2/break').send({})).body).toEqual({ id: 'kitchen-2', onBreak: true });
    expect(orch.prog['kitchen-2'].onBreak).toBe(true);
    await request(app).post('/api/walkin').send({ n: 1 }).expect(200);
    await until(() => orch.board.all().length === 1);
    const state = (await request(app).get('/api/state')).body;
    expect(state.tickets[0].source).toBe('walk-in');
    expect(state.workers.map((w: any) => w.id)).toContain('driver-2');
  });

  it('streams events, starting with a snapshot', async () => {
    const { orch, desk } = shop();
    const server = createApp(orch, desk, { web: __dirname }).listen(0);
    const port = (server.address() as any).port;
    const got: any[] = [];
    const req = http.get(`http://localhost:${port}/api/events`, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (d: string) => {
        buf += d;
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) if (buf.startsWith('data: ')) got.push(JSON.parse(buf.slice(6, i)));
      });
    });
    await until(() => got.length >= 1);
    orch.place({ size: 'small', crust: 'classic', toppings: ['basil'] }, '1 A St', 'Sam', 'form');
    await until(() => got.some((e) => e.type === 'ticket'));
    expect(got[0].type).toBe('hello');
    expect(got[0]).toHaveProperty('workers');
    req.destroy();
    server.close();
  });
});
