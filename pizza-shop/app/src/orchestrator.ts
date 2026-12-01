// The Orchestrator: plain code, no AI. It owns the Order Board, keeps one agent session open per worker, and runs
// the dispatcher loop: each free worker takes the oldest ticket waiting for its role. Nobody waits for anybody.

import { Board, type Status, type Ticket } from './board.js';
import type { Bus, ShopEvent } from './events.js';
import { cleanPizza, desc, inspectByCode, money, WALKINS, type Pizza, type Size } from './menu.js';
import type { Provider, Session } from './agents/provider.js';
import type { DeliveryAnswer, KitchenAnswer, ManagerAnswer, Role } from './agents/schemas.js';
import { PROMPT_FILE } from './agents/schemas.js';

export type QueueRole = Exclude<Role, 'desk'>;
export const ROLES: Record<QueueRole, { take: Status[]; doing: Status; workers: string[] }> = {
  kitchen: { take: ['REJECTED', 'NEW'], doing: 'COOKING', workers: ['kitchen-1', 'kitchen-2'] },
  manager: { take: ['WAITING_INSPECTION'], doing: 'INSPECTING', workers: ['manager'] },
  delivery: { take: ['APPROVED'], doing: 'OUT_FOR_DELIVERY', workers: ['driver-1', 'driver-2'] },
};
export const LABEL: Record<string, string> = {
  desk: 'Order Desk', 'kitchen-1': 'Kitchen 1', 'kitchen-2': 'Kitchen 2', manager: 'Manager', 'driver-1': 'Driver 1', 'driver-2': 'Driver 2',
};
export const AGENTS = Object.keys(LABEL);
const ROLE_OF = (id: string): Role => (id === 'desk' ? 'desk' : id.startsWith('kitchen') ? 'kitchen' : id === 'manager' ? 'manager' : 'delivery');

export interface ShopOptions {
  maxCalls: number;      // at most this many queue jobs thinking at once (plan rate limits)
  refreshAfter: number;  // a worker's session is replaced with a fresh one after this many tickets
  driveMsPerMin: number; // the drive is not an AI call: the driver is busy for eta × this
  slipRate: number;      // chance that the code asks the kitchen for a demo mistake on a first attempt
  tickMs: number;
  openStaggerMs: number; // sessions start this far apart, so the machine is not asked for five cold starts at once
  walkinEvery: [number, number];
  rng: () => number;
}
export const DEFAULTS: ShopOptions = {
  maxCalls: Number(process.env.MAX_CALLS) || 4,
  refreshAfter: Number(process.env.REFRESH_AFTER) || 6,
  driveMsPerMin: Number(process.env.DRIVE_MS_PER_MIN ?? 450),
  slipRate: Number(process.env.KITCHEN_SLIPS ?? 0.25),
  tickMs: 300,
  openStaggerMs: 250,
  walkinEvery: [9000, 13000],
  rng: Math.random,
};

/** One Claude Code program, as the WORKERS tab shows it. */
export interface Prog {
  id: string; role: Role; label: string; model: string;
  state: 'not started' | 'starting' | 'restarting' | 'ready' | 'thinking' | 'error';
  now: string; since: number; sid: string; sessions: number; done: number;
  onBreak: boolean; busy: boolean; caption: string;
}

export class Orchestrator {
  readonly opts: ShopOptions;
  readonly prog: Record<string, Prog> = {};
  private sessions: Record<string, Session | undefined> = {};
  calls = 0;
  paused = false;
  auto = false;
  private timer: NodeJS.Timeout | null = null;
  private autoTimer: NodeJS.Timeout | null = null;
  private walkI = 0;
  private stopped = false;
  /** the desk listens here to keep a copy of updates in the customer's chat */
  onTell: (chat: string, ticketId: number, text: string, from: string) => void = () => {};

  constructor(readonly bus: Bus, readonly board: Board, readonly provider: Provider, opts: Partial<ShopOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    for (const id of AGENTS) {
      const role = ROLE_OF(id);
      this.prog[id] = {
        id, role, label: LABEL[id], model: provider.modelOf(role), state: 'not started', now: '', since: Date.now(),
        sid: '', sessions: 0, done: 0, onBreak: false, busy: false, caption: 'no session yet',
      };
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Start and stop
  // ---------------------------------------------------------------------------------------------------------------
  /** Opens a session for every queue worker (staggered), then starts the dispatcher loop. */
  async start() {
    this.timer = setInterval(() => this.dispatch(), this.opts.tickMs);
    const queueWorkers = AGENTS.filter((w) => w !== 'desk');
    await Promise.all(queueWorkers.map(async (w, i) => {
      await new Promise((r) => setTimeout(r, i * this.opts.openStaggerMs));
      await this.openSession(w);
    }));
    if (!this.stopped) this.bus.emit({ type: 'stage', text: 'Shop is open. Order on the left, or send in walk-ins.' });
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.autoTimer) clearTimeout(this.autoTimer);
    for (const w in this.sessions) this.sessions[w]?.close();
    this.board.flush();
  }

  updateProg(id: string, patch: Partial<Prog>) {
    const p = this.prog[id];
    if (patch.state && patch.state !== p.state) p.since = Date.now();
    if (patch.now !== undefined && patch.now !== p.now) p.since = Date.now();
    Object.assign(p, patch);
    this.bus.emit({ type: 'worker', id, prog: p });
  }

  private async openSession(w: string, refresh = false) {
    const role = ROLE_OF(w), c = this.bus.chain(`w:${w}`), label = refresh ? 'refreshing' : 'starting';
    this.sessions[w]?.close();
    this.sessions[w] = undefined;
    this.updateProg(w, { state: refresh ? 'restarting' : 'starting', now: '' });
    c({ type: 'log', part: 'orch', text: `${refresh ? 'refreshes' : 'opens'} a session for *${LABEL[w]}*`,
        data: `query({ model: ${this.prog[w].model}, systemPrompt: agents/${PROMPT_FILE[role]} })  · one Claude Code process, kept running` });
    c({ type: 'move', from: 'orch', to: w });
    c({ type: 'busy', part: w, label });
    c({ type: 'move', from: w, to: 'llm' });
    const t0 = Date.now();
    try {
      const s = await this.provider.open(role);
      if (this.stopped) return s.close();
      this.sessions[w] = s;
      c({ type: 'move', from: 'llm', to: w });
      c({ type: 'idle', part: w, label });
      c({ type: 'log', part: w, text: `session ready  (${s.sid.slice(0, 8)})`, ms: Date.now() - t0 });
      this.updateProg(w, { state: 'ready', sid: s.sid, model: s.model, sessions: this.prog[w].sessions + 1, done: 0, caption: this.captionOf(w, 0) });
    } catch (e) {
      c({ type: 'idle', part: w, label });
      c({ type: 'log', part: 'orch', text: `could not open a session for *${LABEL[w]}*, retrying in 10 s`, data: String(e), badge: 'bad' });
      this.updateProg(w, { state: 'error', caption: 'session failed · retrying' });
      if (!this.stopped) setTimeout(() => !this.stopped && this.openSession(w, refresh), 10_000);
    }
  }

  private captionOf(w: string, done = this.prog[w].done) {
    return this.prog[w].onBreak ? '☕ on break · click to return' : done ? `session · ${done} ticket${done > 1 ? 's' : ''}` : 'session ready';
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Controls
  // ---------------------------------------------------------------------------------------------------------------
  config() {
    return { paused: this.paused, auto: this.auto, maxCalls: this.opts.maxCalls, refreshAfter: this.opts.refreshAfter, provider: this.provider.name, calls: this.calls };
  }
  private emitConfig() {
    this.bus.emit({ type: 'config', config: this.config() });
  }

  setPaused(on: boolean) {
    if (on === this.paused) return;
    this.paused = on;
    this.bus.emit({ type: 'log', part: 'orch', text: on ? 'paused: no new tickets are handed out (work in progress finishes)' : 'resumed: handing out tickets again' });
    this.bus.emit({ type: 'stage', text: on ? '⏸ Paused: nobody takes a new ticket' : 'Back to work' });
    this.emitConfig();
  }

  setAuto(on: boolean) {
    if (on === this.auto) return;
    this.auto = on;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    const loop = () => {
      const [a, b] = this.opts.walkinEvery;
      this.autoTimer = setTimeout(() => {
        if (!this.auto || this.stopped) return;
        this.walkIn();
        loop();
      }, a + this.opts.rng() * (b - a));
    };
    if (on) loop();
    this.emitConfig();
  }

  setBreak(w: string, on: boolean) {
    if (!ROLES[ROLE_OF(w) as QueueRole]) throw new Error(`no queue worker ${w}`);
    this.updateProg(w, { onBreak: on });
    this.updateProg(w, { caption: this.captionOf(w) });
    this.bus.emit({ type: 'bubble', who: w, text: on ? '☕ taking a break' : '💪 back to work' });
    this.bus.emit({ type: 'talk', who: w, text: on ? 'Taking a break. (Program stays open, just no new tickets.)' : 'Back to work!' });
    this.bus.emit({ type: 'log', part: 'orch', text: `${LABEL[w]} ${on ? 'on a break: gets no new tickets' : 'back: can take tickets again'}` });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Tickets in
  // ---------------------------------------------------------------------------------------------------------------
  emitTicket(t: Ticket, chain?: string) {
    this.bus.emit({ type: 'ticket', ticket: t }, chain);
  }

  /** Puts a checked order on the board. The price is worked out by code. */
  place(pizza: Pizza, address: string, name: string, source: Ticket['source'], chat: string | null = null, chainName?: string): Ticket {
    const t = this.board.add(pizza, address, name, source, chat);
    const c = this.bus.chain(chainName ?? `t${t.id}`);
    c({ type: 'move', from: 'orch', to: 'board' });
    this.emitTicket(t, chainName ?? `t${t.id}`);
    c({ type: 'log', part: 'board', text: `#${t.id} → *NEW*  for ${t.name}${chat ? '  (chat order)' : ''}`, data: { pizza: t.pizza, name: t.name, address: t.address, price: t.price } });
    queueMicrotask(() => this.dispatch());
    return t;
  }

  walkIn(): Ticket {
    const m = WALKINS[this.walkI++ % WALKINS.length];
    const id = `walkin-${this.walkI}`, c = this.bus.chain(id);
    c({ type: 'bubble', who: 'customer', text: '🍕 walk-in' });
    c({ type: 'talk', who: 'customer', text: `(order form) ${desc(m.pizza)}, to ${m.address}`, name: `${m.name} (walk-in)` });
    c({ type: 'move', from: 'customer', to: 'shop' });
    c({ type: 'move', from: 'shop', to: 'orch' });
    c({ type: 'log', part: 'shop', text: 'POST /api/orders  (walk-in customer, order form)', data: { pizza: m.pizza, name: m.name, address: m.address } });
    const t = this.place(m.pizza, m.address, m.name, 'walk-in', null, id);
    c({ type: 'log', part: 'orch', text: `#${t.id} checked by code, priced ${money(t.price)}` });
    return t;
  }

  /** Where a ticket is, in plain words, for the customer and the Order Desk. */
  statusWords(t: Ticket): string {
    switch (t.status) {
      case 'NEW': {
        const pos = this.board.waiting(ROLES.kitchen.take).indexOf(t) + 1;
        return `waiting for a free cook (number ${pos} in the kitchen queue)`;
      }
      case 'REJECTED': return 'being remade: the manager caught a mistake';
      case 'COOKING': return `in the oven with ${LABEL[t.worker!] ?? 'a cook'}`;
      case 'WAITING_INSPECTION': return "out of the oven, waiting for the manager's check";
      case 'INSPECTING': return 'being checked by the manager';
      case 'APPROVED': return 'checked and waiting for a driver';
      case 'OUT_FOR_DELIVERY': return t.eta ? `on the way, about ${t.eta} minutes` : 'with the driver, who is planning the route';
      case 'DELIVERED': return 'delivered';
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The dispatcher
  // ---------------------------------------------------------------------------------------------------------------
  dispatch() {
    if (this.paused || this.stopped) return;
    for (const role of Object.keys(ROLES) as QueueRole[]) {
      const R = ROLES[role];
      for (const w of R.workers) {
        const p = this.prog[w];
        if (p.state !== 'ready' || p.busy || p.onBreak || !this.sessions[w] || this.calls >= this.opts.maxCalls) continue;
        const t = this.board.waiting(R.take)[0];
        if (!t) break;
        // claim it now, in one step, so no other worker can take the same ticket
        const from = t.status;
        p.busy = true;
        this.calls++;
        this.board.setStatus(t, R.doing, w);
        void this.job(role, w, t, from);
      }
    }
  }

  private messageFor(role: QueueRole, t: Ticket) {
    const ticket = { id: t.id, pizza: t.pizza };
    if (role === 'kitchen') {
      const msg: Record<string, unknown> = { task: t.attempts ? 'remake' : 'make', ticket };
      if (t.attempts && t.lastNote) msg.manager_note = t.lastNote;
      const slip = t.attempts ? null : this.chooseSlip(t.pizza);
      if (slip) msg.slip = slip;
      return msg;
    }
    if (role === 'manager') return { task: 'inspect', ticket, kitchen_made: t.made };
    return { task: 'deliver', ticket: { ...ticket, name: t.name, address: t.address } };
  }

  /** A demo mistake, chosen by code, so the Manager's inspection has real mistakes to catch. Disclosed in the console. */
  chooseSlip(p: Pizza): { drop: string } | { size: Size } | null {
    if (this.opts.rng() >= this.opts.slipRate) return null;
    if (p.toppings.length >= 2) return { drop: p.toppings[Math.floor(this.opts.rng() * p.toppings.length)] };
    return { size: p.size === 'small' ? 'medium' : 'small' };
  }

  private async job(role: QueueRole, w: string, t: Ticket, from: Status) {
    const R = ROLES[role], tag = `#${t.id}`, name = LABEL[w], ch = `t${t.id}`, c = this.bus.chain(ch);
    let thinking = true;
    const doneThinking = () => {
      if (!thinking) return;
      thinking = false;
      this.calls--;
      c({ type: 'idle', part: 'llm', label: tag + w });
    };
    try {
      c({ type: 'stage', text: `${tag}: ${name} picks it up` });
      c({ type: 'move', from: 'orch', to: 'board' });
      this.emitTicket(t, ch);
      c({ type: 'log', part: 'board', text: `${tag} → *${R.doing}*  claimed by ${name}`, data: { status: R.doing, worker: w } });
      const msg = this.messageFor(role, t);
      c({ type: 'move', from: 'orch', to: w });
      c({ type: 'log', part: 'orch', text: `sends ${tag} to *${name}*'s open session`, data: msg });
      if ('slip' in msg) c({ type: 'log', part: 'orch', text: `demo slip for ${tag}: the kitchen is asked to make one mistake, for the Manager to catch`, data: msg.slip, badge: 'warn' });
      c({ type: 'busy', part: w, label: tag });
      this.updateProg(w, { state: 'thinking', now: tag });
      c({ type: 'move', from: w, to: 'llm' });
      c({ type: 'busy', part: 'llm', label: tag + w });
      this.emitConfig();

      const { json, ms } = await this.sessions[w]!.ask(msg);
      doneThinking();
      this.emitConfig();
      c({ type: 'move', from: 'llm', to: w });
      c({ type: 'log', part: 'llm', text: `answered ${name} for ${tag}  (warm session)`, ms });

      let next: Status;
      if (role === 'kitchen') {
        const a = json as KitchenAnswer;
        const made = cleanPizza(a.made) ?? t.pizza;
        t.made = made;
        t.attempts++;
        next = 'WAITING_INSPECTION';
        this.updateProg(w, { state: 'ready', now: '' });
        c({ type: 'bubble', who: w, text: t.attempts > 1 ? `🔁 ${tag} remade` : `🍕 ${tag} out of the oven` });
        c({ type: 'talk', who: w, id: t.id, text: a.say });
        c({ type: 'idle', part: w, label: tag });
        c({ type: 'move', from: w, to: 'orch' });
        c({ type: 'log', part: w, text: `returns JSON for ${tag}`, data: { made, bake_minutes: a.bake_minutes, say: a.say } });
      } else if (role === 'manager') {
        const a = json as ManagerAnswer;
        const codeNote = inspectByCode(t.pizza, t.made ?? t.pizza);
        let ok = a.verdict === 'APPROVED';
        this.updateProg(w, { state: 'ready', now: '' });
        c({ type: 'flash', who: w, verdict: ok ? 'ok' : 'bad' });
        c({ type: 'bubble', who: w, text: ok ? `✅ ${tag} approved` : `❌ ${tag} back to kitchen` });
        c({ type: 'talk', who: w, id: t.id, text: a.say });
        c({ type: 'idle', part: w, label: tag });
        c({ type: 'move', from: w, to: 'orch' });
        c({ type: 'log', part: w, text: `returns JSON for ${tag}  ${ok ? '✓ APPROVED' : '✗ REJECTED'}`, data: a, badge: ok ? 'ok' : 'bad' });
        if (ok !== !codeNote) c({ type: 'log', part: 'orch', text: `code check disagrees with the Manager on ${tag}`, data: { code: codeNote ?? 'matches' }, badge: 'warn' });
        if (!ok && t.attempts >= 3) {
          ok = true;
          c({ type: 'log', part: 'orch', text: `${tag} rejected ${t.attempts} times: code approves it to stop a remake loop`, badge: 'warn' });
        }
        if (!ok) t.lastNote = a.note;
        next = ok ? 'APPROVED' : 'REJECTED';
      } else {
        const a = json as DeliveryAnswer;
        const eta = Math.max(5, Math.min(25, Math.round(Number(a.eta_minutes) || 12)));
        t.eta = eta;
        this.board.touch();
        this.updateProg(w, { state: 'ready', now: `🛵 driving ${tag} (no AI)` });
        c({ type: 'bubble', who: w, text: `🛵 ${tag} → ${t.address}` });
        c({ type: 'talk', who: w, id: t.id, text: a.say });
        c({ type: 'move', from: w, to: 'orch' });
        c({ type: 'log', part: w, text: `returns JSON for ${tag}`, data: { eta_minutes: eta, route: a.route, message: a.message } });
        c({ type: 'stage', text: `${tag}: ${name} is on the road` });
        this.emitTicket(t, ch);
        this.tell(t, a.message, w);
        c({ type: 'idle', part: w, label: tag });
        c({ type: 'busy', part: w, label: `🛵 ${tag}` });
        await new Promise((r) => setTimeout(r, eta * this.opts.driveMsPerMin));
        c({ type: 'idle', part: w, label: `🛵 ${tag}` });
        c({ type: 'bubble', who: w, text: `🏠 ${tag} delivered` });
        c({ type: 'talk', who: w, id: t.id, text: `Delivered #${t.id} to ${t.address}.` });
        c({ type: 'move', from: w, to: 'orch' });
        c({ type: 'log', part: w, text: `${tag} handed over at ${t.address}` });
        next = 'DELIVERED';
      }

      c({ type: 'move', from: 'orch', to: 'board' });
      this.board.setStatus(t, next);
      this.emitTicket(t, ch);
      c({ type: 'log', part: 'board', text: `${tag} → *${next}*` });
      if (next === 'DELIVERED') this.tell(t, 'Delivered. Enjoy your pizza! 🍕', w);

      const p = this.prog[w];
      this.updateProg(w, { state: 'ready', now: '', done: p.done + 1 });
      this.updateProg(w, { caption: this.captionOf(w) });
      if (p.done >= this.opts.refreshAfter) await this.openSession(w, true); // keep its memory short
    } catch (e) {
      doneThinking();
      this.emitConfig();
      // the ticket goes back to waiting, and the worker gets a fresh session
      if (!this.stopped) {
        this.board.setStatus(t, from);
        this.emitTicket(t, ch);
        c({ type: 'idle', part: w, label: tag });
        c({ type: 'log', part: 'orch', text: `${name} failed on ${tag}: ticket back to *${from}*, new session`, data: String(e instanceof Error ? e.message : e), badge: 'bad' });
        await this.openSession(w, true);
      }
    } finally {
      this.prog[w].busy = false;
      if (!this.stopped) this.dispatch();
    }
  }

  /** A message for the customer who placed the ticket, through the shop page. */
  tell(t: Ticket, text: string, from: string) {
    const c = this.bus.chain(`t${t.id}`);
    c({ type: 'move', from: 'orch', to: 'shop' });
    c({ type: 'log', part: 'orch', text: `update for #${t.id} → shop page`, data: { text } });
    c({ type: 'move', from: 'shop', to: 'customer' });
    if (t.chat) {
      c({ type: 'tell', chat: t.chat, ticketId: t.id, text, from });
      this.onTell(t.chat, t.id, text, from);
    } else c({ type: 'talk', who: 'shop', id: t.id, text, name: 'Shop page → walk-in' });
  }

  snapshot() {
    return { tickets: this.board.all(), workers: Object.values(this.prog), config: this.config(), recent: this.bus.recent };
  }
}

export type { ShopEvent };
