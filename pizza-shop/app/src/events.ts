// What the shop page sees. Every part of the shop emits events here; the server streams them to the page (SSE).
//
// `chain` groups events that belong to one flow (a ticket, a chat, a session start). The page plays each chain in
// order and waits for a `move` dot to arrive before the next event of that chain, so the map reads like a story,
// while the real work never waits for an animation.

export type Part = 'customer' | 'shop' | 'orch' | 'board' | 'llm' | 'desk' | string;

export type ShopEvent =
  | { type: 'move'; from: Part; to: Part }
  | { type: 'log'; part: Part; text: string; data?: unknown; ms?: number; badge?: 'ok' | 'bad' | 'warn' }
  | { type: 'busy' | 'idle'; part: Part; label: string }
  | { type: 'talk'; who: Part; id?: number | null; text: string; name?: string }
  | { type: 'bubble'; who: Part; text: string }
  | { type: 'flash'; who: Part; verdict: 'ok' | 'bad' }
  | { type: 'stage'; text: string }
  | { type: 'tell'; chat: string; ticketId: number; text: string; from: Part }
  | { type: 'ticket'; ticket: unknown }
  | { type: 'worker'; id: string; prog: unknown }
  | { type: 'config'; config: unknown };

export type Stamped = ShopEvent & { seq: number; at: number; chain?: string };

export class Bus {
  private seq = 0;
  private subs = new Set<(e: Stamped) => void>();
  /** talk and console lines kept for a page that connects later */
  readonly recent: Stamped[] = [];

  emit(e: ShopEvent, chain?: string): Stamped {
    const s = { ...e, seq: ++this.seq, at: Date.now(), ...(chain ? { chain } : {}) } as Stamped;
    if (e.type === 'talk' || e.type === 'log') {
      this.recent.push(s);
      if (this.recent.length > 150) this.recent.shift();
    }
    for (const f of this.subs) f(s);
    return s;
  }

  /** A helper bound to one chain. */
  chain(name: string) {
    return (e: ShopEvent) => this.emit(e, name);
  }

  subscribe(f: (e: Stamped) => void) {
    this.subs.add(f);
    return () => this.subs.delete(f);
  }
}
