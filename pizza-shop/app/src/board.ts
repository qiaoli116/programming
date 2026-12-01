// The Order Board: every ticket and its status. Only the Orchestrator (plain code) reads and writes it.
// Agents never see the board: each gets one ticket in its message.

import fs from 'node:fs';
import path from 'node:path';
import { Pizza, priceOf, shortOf } from './menu.js';

export const STATUSES = ['NEW', 'COOKING', 'WAITING_INSPECTION', 'INSPECTING', 'REJECTED', 'APPROVED', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type Status = (typeof STATUSES)[number];

export interface Ticket {
  id: number;
  pizza: Pizza;
  short: string;
  address: string;
  /** the customer's name, for the kitchen's ticket and the driver at the door */
  name: string;
  price: number;
  /** the chat that placed it, so that customer's page can follow it; null for walk-ins and the order form */
  chat: string | null;
  source: 'chat' | 'walk-in' | 'form';
  status: Status;
  since: number;
  worker: string | null;
  history: Status[];
  attempts: number;
  made?: Pizza;
  lastNote?: string;
  eta?: number;
  createdAt: number;
}

/** A ticket that was being worked on when the shop stopped goes back to waiting. */
const RESUME: Partial<Record<Status, Status>> = { COOKING: 'NEW', INSPECTING: 'WAITING_INSPECTION', OUT_FOR_DELIVERY: 'APPROVED' };

export class Board {
  private tickets = new Map<number, Ticket>();
  private nextId = 17;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private file: string | null = null) {
    if (file && fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { nextId: number; tickets: Ticket[] };
      this.nextId = saved.nextId;
      for (const t of saved.tickets) {
        t.name ??= ''; // saved before names were asked for
        const back = RESUME[t.status];
        if (back) Object.assign(t, { status: t.status === 'COOKING' && t.lastNote ? 'REJECTED' : back, worker: null });
        this.tickets.set(t.id, t);
      }
    }
  }

  add(pizza: Pizza, address: string, name: string, source: Ticket['source'], chat: string | null = null): Ticket {
    const now = Date.now();
    const t: Ticket = {
      id: this.nextId++, pizza: structuredClone(pizza), short: shortOf(pizza), address, name, price: priceOf(pizza), chat, source,
      status: 'NEW', since: now, worker: null, history: ['NEW'], attempts: 0, createdAt: now,
    };
    this.tickets.set(t.id, t);
    this.save();
    return t;
  }

  get(id: number) {
    return this.tickets.get(id);
  }

  all() {
    return [...this.tickets.values()];
  }

  setStatus(t: Ticket, status: Status, worker: string | null = null) {
    Object.assign(t, { status, worker, since: Date.now() });
    t.history.push(status);
    this.save();
  }

  /** Changes a ticket's pizza. Only allowed while nobody has started it. */
  changePizza(t: Ticket, pizza: Pizza): boolean {
    if (t.status !== 'NEW') return false;
    Object.assign(t, { pizza: structuredClone(pizza), short: shortOf(pizza), price: priceOf(pizza) });
    this.save();
    return true;
  }

  touch() {
    this.save();
  }

  /** Tickets in these statuses, in queue order: by status priority (remakes first), then oldest first. */
  waiting(statuses: readonly Status[]) {
    return this.all()
      .filter((t) => statuses.includes(t.status))
      .sort((a, b) => statuses.indexOf(a.status) - statuses.indexOf(b.status) || a.since - b.since || a.id - b.id);
  }

  private save() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      fs.mkdirSync(path.dirname(this.file!), { recursive: true });
      fs.writeFileSync(this.file!, JSON.stringify({ nextId: this.nextId, tickets: this.all() }, null, 1));
    }, 200);
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      if (this.file) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify({ nextId: this.nextId, tickets: this.all() }, null, 1));
      }
    }
  }
}
