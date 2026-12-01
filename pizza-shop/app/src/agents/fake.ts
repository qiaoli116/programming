// Fake agents: answers made by code, with made-up delays. The shop runs the same way, offline and for free.
// Used by the tests (delays 0) and by `npm run fake`.

import { randomUUID } from 'node:crypto';
import { parse, inspectByCode, cleanPizza, type Pizza, type Size } from '../menu.js';
import type { Answer, Provider, Session } from './provider.js';
import type { DeskAnswer, Role } from './schemas.js';

type Range = [number, number];
export interface FakeDelays { open: Range; desk: Range; kitchen: Range; manager: Range; delivery: Range }
export const DEMO_DELAYS: FakeDelays = { open: [2500, 3500], desk: [900, 1500], kitchen: [2500, 4000], manager: [1300, 2000], delivery: [1100, 1600] };
export const NO_DELAYS: FakeDelays = { open: [0, 0], desk: [0, 0], kitchen: [0, 0], manager: [0, 0], delivery: [0, 0] };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pick = ([a, b]: Range) => a + Math.random() * (b - a);
let sidNext = 0x3a10;

function desk(m: any): DeskAnswer {
  const none = { size: '', crust: '', address: '', name: '' };
  const ans = (say: string, bubble: string, extra: Partial<DeskAnswer> = {}): DeskAnswer => ({ say, bubble, set: none, add: [], remove: [], place: false, ...extra });
  if (m.kind === 'warmup') return ans('ready', '');
  if (m.kind === 'hello') return ans('Hi! What would you like? For example "large pepperoni, thin crust".', '👋 hello');
  if (m.kind === 'placed') return ans(`Order #${m.ticket.id} is on the board for the kitchen. Ask me anytime where it is.`, `📌 #${m.ticket.id} placed`);
  const next = (missing: string[]) => (missing.length ? `Now I need ${missing[0]}.` : 'Say "place it" or press Place order.');
  if (m.kind === 'form') return ans(`Got it. ${next(m.missing)}`, '👍 noted');

  const p = parse(String(m.text || ''));
  const t = m.ticket;
  const set = { size: p.size || '', crust: p.crust || '', address: p.address || '', name: p.name || '' };
  if (t) {
    if (p.changes) {
      if (!t.changeable) return ans(`Sorry, #${t.id} is already ${t.where}, so I can't change it any more.`, `🙅 too late`);
      return ans(`Done, I've changed #${t.id} before the kitchen started.`, `✏️ #${t.id} changed`, { set, add: p.add, remove: p.remove });
    }
    return ans(`#${t.id} is ${t.where}.`, `📋 checked #${t.id}`);
  }
  if (p.menu) return ans(`Toppings: ${m.menu.toppings.join(', ')}. Sizes small, medium, large; classic or thin crust.`, '📜 menu');
  // what will still be missing after this message's changes
  const willMiss = (m.missing as string[]).filter(
    (x) => !(x === 'a size' && p.size) && !(x === 'toppings' && p.add.length) && !(x === 'the delivery address' && p.address) && !(x === 'your name' && p.name),
  );
  if (p.place) return ans(willMiss.length ? `Almost! I still need ${willMiss.join(' and ')}.` : 'Placing it now!', willMiss.length ? '❓ need more' : '📌 placing', { set, add: p.add, remove: p.remove, place: !willMiss.length });
  if (!p.changes && !p.address && !p.name) return ans(`Sorry, I didn't catch that. ${next(m.missing)}`, '🤔');
  return ans(`Got it. ${next(willMiss)}`, '✍️ noted', { set, add: p.add, remove: p.remove });
}

function kitchen(m: any) {
  if (m.task === 'warmup') return { say: 'ready', made: { size: 'small', crust: 'classic', toppings: [] }, bake_minutes: 10 };
  const made = structuredClone(m.ticket.pizza) as Pizza;
  if (m.slip?.drop) made.toppings = made.toppings.filter((x) => x !== m.slip.drop);
  if (m.slip?.size) made.size = m.slip.size as Size;
  const say = m.task === 'remake' ? `Remade #${m.ticket.id}, fixed it. Ready for checking.` : `#${m.ticket.id} is out of the oven. Ready for checking.`;
  return { say, made, bake_minutes: 9 + Math.floor(Math.random() * 4) };
}

function manager(m: any) {
  if (m.task === 'warmup') return { say: 'ready', verdict: 'APPROVED', note: 'ready' };
  const note = inspectByCode(m.ticket.pizza, cleanPizza(m.kitchen_made) ?? m.ticket.pizza);
  return note
    ? { say: `#${m.ticket.id}: ${note} Back to the kitchen!`, verdict: 'REJECTED', note }
    : { say: `#${m.ticket.id} matches the ticket. Good to go.`, verdict: 'APPROVED', note: 'Matches the ticket.' };
}

function delivery(m: any) {
  if (m.task === 'warmup') return { say: 'ready', eta_minutes: 10, route: '-', message: 'ready' };
  const eta = 8 + (m.ticket.id % 9);
  return { say: `Taking #${m.ticket.id} to ${m.ticket.address}, about ${eta} minutes.`, eta_minutes: eta, route: `Main St → ${m.ticket.address}`, message: `On my way${m.ticket.name ? `, ${String(m.ticket.name).split(' ')[0]}` : ''}! About ${eta} minutes.` };
}

const ANSWER: Record<Role, (m: any) => object> = { desk, kitchen, manager, delivery };

export class FakeProvider implements Provider {
  name = 'fake' as const;
  constructor(private delays: FakeDelays = DEMO_DELAYS) {}
  modelOf(role: Role) {
    return role === 'kitchen' || role === 'manager' ? 'fake-smart' : 'fake-fast';
  }
  async open(role: Role): Promise<Session> {
    await wait(pick(this.delays.open));
    const delays = this.delays;
    let closed = false;
    return {
      sid: `fk${(sidNext++).toString(16)}-${randomUUID().slice(0, 4)}`,
      model: this.modelOf(role),
      async ask(message: object): Promise<Answer> {
        if (closed) throw new Error('session is closed');
        const t0 = Date.now();
        await wait(pick(delays[role]));
        return { json: ANSWER[role](message), ms: Date.now() - t0 };
      },
      close() {
        closed = true;
      },
    };
  }
}
