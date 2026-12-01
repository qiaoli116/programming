// The Order Desk: one Claude Code session per customer chat. It is not a queue worker: it answers the customer live.
//
// The agent only proposes: what to set, add or remove, and whether to place the order. Code checks every change
// against the menu, works out the price, and decides whether a placed ticket can still change.

import type { Ticket } from './board.js';
import { cleanDraft, cleanName, cleanPizza, desc, emptyDraft, isCrust, isSize, isTop, MENU, missingOf, money, priceOf, type Draft } from './menu.js';
import type { Orchestrator } from './orchestrator.js';
import type { Provider, Session } from './agents/provider.js';
import type { DeskAnswer } from './agents/schemas.js';

export interface ChatMsg { kind: 'me' | 'desk' | 'agent' | 'note'; text: string; from?: string }
export interface ChatRequest { chat: string; kind: 'hello' | 'new' | 'chat' | 'form' | 'place'; text?: string; notes?: string[]; draft?: unknown }
/** `added`: the new chat lines from this request, in order (the customer's own line is not repeated). */
export interface ChatReply { replies: string[]; notes: string[]; added: ChatMsg[]; draft: Draft; ticket: Ticket | null; log?: ChatMsg[] }

interface Chat {
  id: string;
  session?: Session;
  draft: Draft;
  ticketId: number | null;
  log: ChatMsg[];
  lastSeen: number;
  tail: Promise<unknown>;
}

export interface DeskOptions { idleMs: number; maxSessions: number; spare: boolean }
const DESK_DEFAULTS: DeskOptions = { idleMs: 15 * 60_000, maxSessions: Number(process.env.MAX_DESK_SESSIONS) || 6, spare: true };

export const validChatId = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{4,64}$/.test(s);

export class Desk {
  private chats = new Map<string, Chat>();
  private spare: Promise<Session> | null = null;
  private thinking = 0;
  private opened = 0;
  private reaper: NodeJS.Timeout | null = null;
  readonly opts: DeskOptions;

  constructor(private orch: Orchestrator, private provider: Provider, opts: Partial<DeskOptions> = {}) {
    this.opts = { ...DESK_DEFAULTS, ...opts };
    orch.onTell = (chat, _id, text, from) => this.chats.get(chat)?.log.push({ kind: 'agent', text, from });
  }

  start() {
    if (this.opts.spare) this.prewarm();
    this.reaper = setInterval(() => this.reap(), 60_000);
  }

  stop() {
    if (this.reaper) clearInterval(this.reaper);
    for (const c of this.chats.values()) c.session?.close();
    this.spare?.then((s) => s.close(), () => {});
  }

  private get bus() {
    return this.orch.bus;
  }

  private openCount() {
    return [...this.chats.values()].filter((c) => c.session).length;
  }

  private showProg(patch: Partial<import('./orchestrator.js').Prog> = {}) {
    const n = this.openCount();
    this.orch.updateProg('desk', { caption: n ? `${n} chat session${n > 1 ? 's' : ''}` : 'spare session ready', ...patch });
  }

  /** Opens a session before anyone needs it, so a new customer does not wait for a cold start. */
  private prewarm() {
    const c = this.bus.chain('w:desk'), t0 = Date.now();
    this.orch.updateProg('desk', { state: this.orch.prog.desk.sid ? this.orch.prog.desk.state : 'starting' });
    c({ type: 'log', part: 'orch', text: 'opens a spare *Order Desk* session for the next customer',
        data: `query({ model: ${this.provider.modelOf('desk')}, systemPrompt: agents/order-desk.md })` });
    c({ type: 'busy', part: 'desk', label: 'starting' });
    const p = this.provider.open('desk');
    this.spare = p;
    p.then((s) => {
      this.opened++;
      c({ type: 'idle', part: 'desk', label: 'starting' });
      c({ type: 'log', part: 'desk', text: `spare session ready  (${s.sid.slice(0, 8)})`, ms: Date.now() - t0 });
      this.showProg({ state: this.thinking ? 'thinking' : 'ready', sid: s.sid, model: s.model, sessions: this.opened });
    }, (e) => {
      if (this.spare === p) this.spare = null;
      c({ type: 'idle', part: 'desk', label: 'starting' });
      c({ type: 'log', part: 'orch', text: 'could not open a spare Order Desk session', data: String(e), badge: 'bad' });
    });
  }

  private async sessionFor(chat: Chat): Promise<Session> {
    if (chat.session) return chat.session;
    // too many open: close the session of the chat that has been quiet longest (its chat state stays)
    const open = [...this.chats.values()].filter((c) => c.session).sort((a, b) => a.lastSeen - b.lastSeen);
    while (open.length >= this.opts.maxSessions) {
      const old = open.shift()!;
      old.session!.close();
      old.session = undefined;
    }
    let s: Session;
    if (this.spare) {
      const p = this.spare;
      this.spare = null;
      try {
        s = await p;
      } catch {
        s = await this.provider.open('desk');
        this.opened++;
      }
    } else {
      s = await this.provider.open('desk');
      this.opened++;
    }
    if (this.opts.spare) this.prewarm();
    chat.session = s;
    this.showProg({ sid: s.sid, sessions: this.opened });
    return s;
  }

  private reap() {
    const now = Date.now();
    for (const c of this.chats.values()) {
      if (c.session && now - c.lastSeen > this.opts.idleMs) {
        c.session.close();
        c.session = undefined;
        this.bus.emit({ type: 'log', part: 'orch', text: `closed an idle Order Desk session (quiet for ${Math.round(this.opts.idleMs / 60000)} min)` });
      }
    }
    this.showProg();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // One request from the shop page. Requests from the same chat go one at a time.
  // ---------------------------------------------------------------------------------------------------------------
  handle(req: ChatRequest): Promise<ChatReply> {
    let chat = this.chats.get(req.chat);
    if (!chat) {
      chat = { id: req.chat, draft: emptyDraft(), ticketId: null, log: [], lastSeen: Date.now(), tail: Promise.resolve() };
      this.chats.set(req.chat, chat);
    }
    const c = chat;
    const p = c.tail.then(() => this.handleNow(c, req));
    c.tail = p.catch(() => {});
    return p;
  }

  private ticketOf(chat: Chat) {
    return chat.ticketId != null ? this.orch.board.get(chat.ticketId) ?? null : null;
  }

  private async handleNow(chat: Chat, req: ChatRequest): Promise<ChatReply> {
    chat.lastSeen = Date.now();
    const out: ChatReply = { replies: [], notes: [], added: [], draft: chat.draft, ticket: null };
    const note = (text: string) => {
      out.notes.push(text);
      out.added.push({ kind: 'note', text });
      chat.log.push({ kind: 'note', text });
    };

    if (req.kind === 'new') {
      chat.ticketId = null;
      const { name, address } = chat.draft; // a second order: same customer, same door
      chat.draft = { ...emptyDraft(), name, address };
      chat.log = [];
    } else if (req.draft !== undefined && !this.ticketOf(chat)) chat.draft = cleanDraft(req.draft);

    if (req.kind === 'hello' && chat.log.length) {
      return { ...out, draft: chat.draft, ticket: this.ticketOf(chat), log: chat.log };
    }

    if (req.kind === 'chat') chat.log.push({ kind: 'me', text: String(req.text ?? '').slice(0, 500) });
    if (req.kind === 'form') for (const n of req.notes ?? []) chat.log.push({ kind: 'note', text: `you changed: ${n}` });
    if (req.kind === 'place') chat.log.push({ kind: 'note', text: 'you pressed Place order' });

    const say = (text: string) => {
      out.replies.push(text);
      out.added.push({ kind: 'desk', text });
      chat.log.push({ kind: 'desk', text });
    };

    try {
      if (req.kind === 'place') {
        const miss = missingOf(chat.draft);
        if (this.ticketOf(chat)) note('This order is already placed.');
        else if (miss.length) note(`Still needed: ${miss.join(', ')}.`);
        else await this.placeAndConfirm(chat, say, note);
      } else {
        const kind = req.kind === 'new' ? 'hello' : req.kind;
        const a = await this.turn(chat, kind, req);
        say(a.say);
        if (req.kind === 'chat') await this.apply(chat, a, say, note);
      }
    } catch (e) {
      chat.session?.close();
      chat.session = undefined;
      this.showProg({ state: this.thinking ? 'thinking' : 'ready' });
      this.bus.emit({ type: 'log', part: 'orch', text: 'the Order Desk did not answer: its session is replaced', data: String(e instanceof Error ? e.message : e), badge: 'bad' }, `chat:${chat.id}`);
      say('Sorry, I had a hiccup there. Could you say that again?');
    }
    return { ...out, draft: chat.draft, ticket: this.ticketOf(chat) };
  }

  /** Applies what the agent proposed, after checking it. */
  private async apply(chat: Chat, a: DeskAnswer, say: (t: string) => void, note: (t: string) => void) {
    const set = a.set ?? { size: '', crust: '', address: '', name: '' };
    const add = (a.add ?? []).filter(isTop), remove = (a.remove ?? []).filter(isTop);
    const size = isSize(set.size) ? set.size : null, crust = isCrust(set.crust) ? set.crust : null;
    const address = typeof set.address === 'string' ? set.address.trim().slice(0, 80) : '';
    const name = cleanName(set.name);
    const changes = !!(size || crust || address || name || add.length || remove.length);
    const merge = <T extends { size: any; crust: any; toppings: string[] }>(p: T): T => ({
      ...p, size: size ?? p.size, crust: crust ?? p.crust,
      toppings: [...new Set([...p.toppings.filter((x) => !remove.includes(x as any)), ...add])],
    });

    const t = this.ticketOf(chat);
    if (t) {
      if (!changes || t.status === 'DELIVERED') return;
      const pizza = cleanPizza(merge(t.pizza))!;
      if (this.orch.board.changePizza(t, pizza)) {
        if (address) t.address = address;
        if (name) t.name = name;
        const c = this.bus.chain(`chat:${chat.id}`);
        c({ type: 'move', from: 'orch', to: 'board' });
        this.orch.emitTicket(t, `chat:${chat.id}`);
        c({ type: 'log', part: 'board', text: `#${t.id} updated (still NEW)`, data: { pizza: t.pizza, name: t.name, address: t.address, price: t.price } });
        note(`✏️ #${t.id} is now ${desc(t.pizza)} for ${t.name} · ${money(t.price)}`);
      } else note(`Too late to change #${t.id}: it is ${this.orch.statusWords(t)}.`);
      return;
    }

    if (changes) {
      chat.draft = { ...merge(chat.draft), address: address || chat.draft.address, name: name || chat.draft.name };
      if (chat.draft.size) note(`📝 ${desc(chat.draft)} · ${money(priceOf(chat.draft))}${chat.draft.name ? ` · for ${chat.draft.name}` : ''}`);
      else if (name) note(`📝 name: ${name}`);
    }
    if (a.place) {
      const miss = missingOf(chat.draft);
      if (miss.length) note(`Still needed: ${miss.join(', ')}.`);
      else await this.placeAndConfirm(chat, say, note);
    }
  }

  private async placeAndConfirm(chat: Chat, say: (t: string) => void, note: (t: string) => void) {
    const pizza = cleanPizza(chat.draft)!;
    const ch = `chat:${chat.id}`;
    this.bus.emit({ type: 'log', part: 'orch', text: `checks the order and prices it by code: ${money(priceOf(chat.draft))}` }, ch);
    const t = this.orch.place(pizza, chat.draft.address, chat.draft.name, 'chat', chat.id, ch);
    chat.ticketId = t.id;
    note(`📌 Order #${t.id} placed · ${desc(t.pizza)} for ${t.name}, to ${t.address} · ${money(t.price)}`);
    const a = await this.turn(chat, 'placed', {});
    say(a.say);
  }

  /** One turn of the chat's Order Desk session, with the events that draw it on the map. */
  private async turn(chat: Chat, kind: string, req: Partial<ChatRequest>): Promise<DeskAnswer> {
    const c = this.bus.chain(`chat:${chat.id}`);
    const t = this.ticketOf(chat);
    const tag = t ? `#${t.id}` : null;
    if (kind === 'chat') {
      const text = String(req.text ?? '');
      c({ type: 'bubble', who: 'customer', text: `💬 "${text.length > 22 ? text.slice(0, 21) + '…' : text}"` });
      c({ type: 'talk', who: 'customer', id: t?.id ?? null, text, name: 'You' });
    }
    if (kind === 'placed') {
      // same request as the order: no new message from the customer, the desk is asked to confirm it
      c({ type: 'log', part: 'orch', text: `asks the Order Desk to confirm ${tag} to the customer` });
    } else {
      c({ type: 'move', from: 'customer', to: 'shop' });
      c({ type: 'move', from: 'shop', to: 'orch' });
      c({ type: 'log', part: 'shop', text: `POST /api/chat  (${kind === 'form' ? 'order form change' : kind})`,
          data: kind === 'chat' ? { text: req.text } : kind === 'form' ? { form_change: req.notes } : undefined });
    }
    if (t) {
      c({ type: 'move', from: 'orch', to: 'board' });
      c({ type: 'log', part: 'board', text: `read ${tag} for the Order Desk`, data: { status: t.status } });
    }
    const message = {
      kind,
      ...(kind === 'chat' ? { text: String(req.text ?? '').slice(0, 500) } : {}),
      ...(kind === 'form' ? { notes: req.notes ?? [] } : {}),
      draft: chat.draft,
      missing: missingOf(chat.draft),
      ticket: t ? { id: t.id, status: t.status, where: this.orch.statusWords(t), pizza: t.pizza, name: t.name, address: t.address, changeable: t.status === 'NEW' } : null,
      menu: MENU,
    };
    c({ type: 'move', from: 'orch', to: 'desk' });
    const { menu: _menu, ...shown } = message;
    c({ type: 'log', part: 'orch', text: "→ Order Desk's open session", data: shown });
    c({ type: 'busy', part: 'desk', label: 'chat' });
    this.thinking++;
    this.showProg({ state: 'thinking', now: tag ? `chat about ${tag}` : 'a chat' });
    try {
      const s = await this.sessionFor(chat);
      c({ type: 'move', from: 'desk', to: 'llm' });
      c({ type: 'busy', part: 'llm', label: `desk:${chat.id}` });
      try {
        const { json, ms } = await s.ask(message);
        const a = json as DeskAnswer;
        c({ type: 'idle', part: 'llm', label: `desk:${chat.id}` });
        c({ type: 'move', from: 'llm', to: 'desk' });
        c({ type: 'log', part: 'llm', text: 'answered Order Desk  (warm session)', ms });
        if (a.bubble) c({ type: 'bubble', who: 'desk', text: a.bubble });
        c({ type: 'talk', who: 'desk', id: t?.id ?? null, text: a.say });
        c({ type: 'move', from: 'desk', to: 'orch' });
        c({ type: 'log', part: 'desk', text: 'returns JSON', data: a });
        c({ type: 'move', from: 'orch', to: 'shop' });
        c({ type: 'move', from: 'shop', to: 'customer' });
        return { ...a, say: String(a.say ?? '').slice(0, 600) };
      } finally {
        c({ type: 'idle', part: 'llm', label: `desk:${chat.id}` });
      }
    } finally {
      this.thinking--;
      c({ type: 'idle', part: 'desk', label: 'chat' });
      const p = this.orch.prog.desk;
      this.showProg({ state: this.thinking ? 'thinking' : 'ready', now: this.thinking ? p.now : '', done: p.done + 1 });
    }
  }
}
