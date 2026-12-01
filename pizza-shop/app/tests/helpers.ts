import { Board } from '../src/board.js';
import { Bus, type Stamped } from '../src/events.js';
import { Orchestrator, type ShopOptions } from '../src/orchestrator.js';
import { Desk } from '../src/desk.js';
import { FakeProvider, NO_DELAYS } from '../src/agents/fake.js';
import type { Answer, Provider, Session } from '../src/agents/provider.js';
import type { Role } from '../src/agents/schemas.js';

/** Waits until `ok()` is true, checking every few ms. */
export async function until(ok: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * A provider whose answers a test can change: `answer[role]` replaces the fake agent's answer for that role.
 * It records every message sent, and can be told to fail.
 */
export class TestProvider implements Provider {
  name = 'fake' as const;
  private fake = new FakeProvider(NO_DELAYS);
  sent: { role: Role; message: any }[] = [];
  answer: Partial<Record<Role, (m: any) => object>> = {};
  failNext: Partial<Record<Role, number>> = {};
  opened: Record<string, number> = {};
  /** set to hold every ask until release() is called */
  hold = false;
  private held: (() => void)[] = [];

  modelOf(role: Role) {
    return this.fake.modelOf(role);
  }
  release() {
    this.hold = false;
    for (const r of this.held.splice(0)) r();
  }
  async open(role: Role): Promise<Session> {
    const inner = await this.fake.open(role);
    this.opened[role] = (this.opened[role] ?? 0) + 1;
    return {
      sid: inner.sid,
      model: inner.model,
      ask: async (message: any): Promise<Answer> => {
        if (message.task !== 'warmup' && message.kind !== 'warmup') this.sent.push({ role, message });
        if (this.hold) await new Promise<void>((r) => this.held.push(r));
        if (this.failNext[role]) {
          this.failNext[role]!--;
          throw new Error('agent fell over');
        }
        const custom = this.answer[role];
        return custom ? { json: custom(message), ms: 1 } : inner.ask(message);
      },
      close: () => inner.close(),
    };
  }
}

export function makeShop(opts: Partial<ShopOptions> = {}, provider = new TestProvider()) {
  const bus = new Bus();
  const events: Stamped[] = [];
  bus.subscribe((e) => events.push(e));
  const board = new Board(null);
  const orch = new Orchestrator(bus, board, provider, { slipRate: 0, driveMsPerMin: 0, tickMs: 10, openStaggerMs: 0, ...opts });
  const desk = new Desk(orch, provider, { spare: false });
  return { bus, events, board, orch, desk, provider };
}
