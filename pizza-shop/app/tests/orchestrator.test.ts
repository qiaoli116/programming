import { afterEach, describe, expect, it } from 'vitest';
import { makeShop, until, TestProvider } from './helpers.js';
import type { Pizza } from '../src/menu.js';

const pizza = (): Pizza => ({ size: 'large', crust: 'thin', toppings: ['pepperoni', 'olives'] });
let stop: (() => void) | null = null;
afterEach(() => stop?.());

async function open(opts = {}, provider?: TestProvider) {
  const shop = makeShop(opts, provider);
  stop = () => shop.orch.stop();
  await shop.orch.start();
  return shop;
}

describe('orchestrator', () => {
  it('opens one session per queue worker and warms it up', async () => {
    const { orch, provider } = await open();
    expect(provider.opened).toEqual({ kitchen: 2, manager: 1, delivery: 2 });
    for (const w of ['kitchen-1', 'kitchen-2', 'manager', 'driver-1', 'driver-2']) expect(orch.prog[w]).toMatchObject({ state: 'ready', sessions: 1 });
    expect(provider.sent).toEqual([]); // warm-up messages are not tickets
  });

  it('takes a ticket through kitchen, manager and driver to DELIVERED', async () => {
    const { orch, board, provider, events } = await open();
    const t = orch.place(pizza(), '5 Main St', 'Sam', 'chat', 'c1');
    await until(() => t.status === 'DELIVERED');
    expect(t.history).toEqual(['NEW', 'COOKING', 'WAITING_INSPECTION', 'INSPECTING', 'APPROVED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect(provider.sent.map((s) => [s.role, s.message.task])).toEqual([['kitchen', 'make'], ['manager', 'inspect'], ['delivery', 'deliver']]);
    // each agent sees only its own ticket, never the board
    expect(provider.sent[0].message).toEqual({ task: 'make', ticket: { id: t.id, pizza: pizza() } });
    expect(provider.sent[1].message.kitchen_made).toEqual(pizza());
    expect(provider.sent[2].message.ticket).toMatchObject({ address: '5 Main St', name: 'Sam' }); // the driver greets by name
    // the customer of that chat is told the driver's message and the delivery
    expect(events.filter((e) => e.type === 'tell').map((e: any) => e.chat)).toEqual(['c1', 'c1']);
    expect(board.all()).toHaveLength(1);
  });

  it('a kitchen slip is caught by the Manager, remade, then approved', async () => {
    const { orch, provider, events } = await open({ slipRate: 1, rng: () => 0 });
    const t = orch.place(pizza(), '5 Main St', 'Sam', 'walk-in');
    await until(() => t.status === 'DELIVERED');
    expect(t.history).toContain('REJECTED');
    const kitchen = provider.sent.filter((s) => s.role === 'kitchen').map((s) => s.message);
    expect(kitchen[0].slip).toEqual({ drop: 'pepperoni' });
    expect(kitchen[1]).toMatchObject({ task: 'remake', manager_note: expect.stringMatching(/pepperoni/) });
    expect(kitchen[1].slip).toBeUndefined(); // only on a first attempt
    expect(t.attempts).toBe(2);
    expect(events.some((e) => e.type === 'log' && /demo slip/.test(e.text))).toBe(true); // disclosed in the console
  });

  it('logs when the code check disagrees with the Manager agent', async () => {
    const provider = new TestProvider();
    provider.answer.manager = () => ({ say: 'Looks good', verdict: 'APPROVED', note: 'fine' });
    const { orch, events } = await open({ slipRate: 1, rng: () => 0 }, provider);
    const t = orch.place(pizza(), '5 Main St', 'Sam', 'walk-in');
    await until(() => t.status === 'DELIVERED');
    expect(t.history).not.toContain('REJECTED'); // the agent's verdict drives the board
    expect(events.some((e) => e.type === 'log' && e.badge === 'warn' && /disagrees/.test(e.text))).toBe(true);
  });

  it('stops a remake loop after three attempts', async () => {
    const provider = new TestProvider();
    provider.answer.manager = () => ({ say: 'No', verdict: 'REJECTED', note: 'not happy' });
    const { orch } = await open({}, provider);
    const t = orch.place(pizza(), '5 Main St', 'Sam', 'walk-in');
    await until(() => t.status === 'DELIVERED');
    expect(t.attempts).toBe(3);
  });

  it('never has more than MAX_CALLS jobs thinking at once', async () => {
    const provider = new TestProvider();
    provider.hold = true;
    const { orch, board } = await open({ maxCalls: 1 }, provider);
    orch.place(pizza(), '1 A St', 'Sam', 'walk-in');
    orch.place(pizza(), '2 B St', 'Sam', 'walk-in');
    await until(() => provider.sent.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(orch.calls).toBe(1);
    expect(board.all().map((t) => t.status)).toEqual(['COOKING', 'NEW']);
    provider.release();
    await until(() => board.all().every((t) => t.status === 'DELIVERED'));
    expect(orch.calls).toBe(0);
  });

  it('two kitchens never claim the same ticket', async () => {
    const provider = new TestProvider();
    provider.hold = true;
    const { orch, board } = await open({}, provider);
    for (let i = 0; i < 3; i++) orch.place(pizza(), `${i} A St`, 'Sam', 'walk-in');
    await until(() => provider.sent.length === 2);
    const cooking = board.all().filter((t) => t.status === 'COOKING');
    expect(new Set(cooking.map((t) => t.worker))).toEqual(new Set(['kitchen-1', 'kitchen-2']));
    expect(new Set(provider.sent.map((s) => s.message.ticket.id)).size).toBe(2);
    provider.release();
  });

  it('a worker on a break takes no new tickets; pause stops all new work', async () => {
    const { orch, board } = await open();
    orch.setBreak('kitchen-1', true);
    orch.setBreak('kitchen-2', true);
    const t = orch.place(pizza(), '1 A St', 'Sam', 'walk-in');
    await new Promise((r) => setTimeout(r, 60));
    expect(t.status).toBe('NEW');
    orch.setBreak('kitchen-2', false);
    await until(() => t.status !== 'NEW');
    expect(t.history[1]).toBe('COOKING');
    expect(t.worker === 'kitchen-2' || t.history.includes('WAITING_INSPECTION')).toBe(true);

    orch.setPaused(true);
    const u = orch.place(pizza(), '2 B St', 'Sam', 'walk-in');
    await new Promise((r) => setTimeout(r, 60));
    expect(u.status).toBe('NEW');
    orch.setPaused(false);
    await until(() => board.all().every((x) => x.status === 'DELIVERED'));
  });

  it('when an agent fails, the ticket goes back to waiting and the worker gets a new session', async () => {
    const provider = new TestProvider();
    provider.failNext.kitchen = 1;
    const { orch, events } = await open({}, provider);
    const t = orch.place(pizza(), '1 A St', 'Sam', 'walk-in');
    await until(() => t.status === 'DELIVERED');
    expect(t.history.slice(0, 3)).toEqual(['NEW', 'COOKING', 'NEW']);
    expect(provider.opened.kitchen).toBe(3);
    expect(events.some((e) => e.type === 'log' && e.badge === 'bad' && /failed on/.test(e.text))).toBe(true);
  });

  it('replaces a session with a fresh one after REFRESH_AFTER tickets', async () => {
    const { orch, board, provider } = await open({ refreshAfter: 2 });
    for (let i = 0; i < 3; i++) orch.place(pizza(), `${i} A St`, 'Sam', 'walk-in');
    await until(() => board.all().every((t) => t.status === 'DELIVERED'));
    await until(() => orch.prog.manager.sessions === 2 && orch.prog.manager.state === 'ready');
    expect(provider.opened.manager).toBe(2);
    expect(orch.prog.manager.done).toBe(1);
  });

  it('clamps the driver ETA and walk-ins go straight onto the board', async () => {
    const provider = new TestProvider();
    provider.answer.delivery = () => ({ say: 'off', eta_minutes: 400, route: 'x', message: 'soon' });
    const { orch } = await open({}, provider);
    const t = orch.walkIn();
    expect(t).toMatchObject({ source: 'walk-in', chat: null, address: '12 Elm St', name: 'Alex' });
    await until(() => t.status === 'DELIVERED');
    expect(t.eta).toBe(25);
  });
});
