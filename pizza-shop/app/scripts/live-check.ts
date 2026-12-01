// A short run with the real agents: Claude Code sessions on this machine's login (subscription), no web page.
//
//   npm run live-check
//
// It opens the five queue workers and one Order Desk chat, orders a pizza by chat, sends in one walk-in, and
// waits until both are delivered. The walk-in gets a demo slip, so the Manager agent has a real mistake to catch.
// It prints how long each agent took and exits 1 if anything did not happen.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Board } from '../src/board.js';
import { Bus } from '../src/events.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Desk } from '../src/desk.js';
import { ClaudeProvider } from '../src/agents/claude.js';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const provider = new ClaudeProvider(path.resolve(appDir, '..', 'agents'), appDir);
const bus = new Bus();
const board = new Board(null);
// the first kitchen job (the chat order) is made right; the second (the walk-in) gets a demo slip
let n = 0;
const rng = () => (n++ === 0 ? 0.9 : 0);
const orch = new Orchestrator(bus, board, provider, { slipRate: 0.5, rng, driveMsPerMin: 50, maxCalls: 4 });
const desk = new Desk(orch, provider, { spare: false });

const t0 = Date.now();
const clock = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s`;
const timings: Record<string, number[]> = {};
bus.subscribe((e) => {
  if (e.type !== 'log') return;
  if (e.ms) (timings[e.part] ??= []).push(e.ms);
  console.log(`${clock()}  ${e.part.padEnd(8)} ${e.text.replace(/\*/g, '')}${e.ms ? `  (${(e.ms / 1000).toFixed(1)} s)` : ''}`);
});

const problems: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? '  ok ' : ' FAIL'}  ${what}`);
  if (!ok) problems.push(what);
};
const until = async (ok: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
  return ok();
};

async function main() {
  console.log(`models: desk/driver ${provider.modelOf('desk')}, kitchen/manager ${provider.modelOf('kitchen')}`);
  await orch.start();
  const opened = Object.values(orch.prog).filter((p) => p.state === 'ready').length;
  check(opened === 5, `five queue workers have a session (${opened})`);

  const say = async (text: string) => {
    const r = await desk.handle({ chat: 'live-check', kind: 'chat', text });
    console.log(`\n  you:   ${text}\n  desk:  ${r.replies.join('\n         ')}${r.notes.length ? `\n  notes: ${r.notes.join(' | ')}` : ''}\n`);
    return r;
  };
  await desk.handle({ chat: 'live-check', kind: 'hello' });
  const r1 = await say('Hi! A large pepperoni with mushrooms on thin crust please, to 5 Main St.');
  check(r1.draft.size === 'large' && r1.draft.crust === 'thin' && r1.draft.toppings.includes('pepperoni') && r1.draft.address.length > 0,
    'the Order Desk filled the draft from plain words');
  const r2 = r1.ticket ? r1 : await say('Yes, that is everything. Please place it.');
  const ticket = r2.ticket;
  check(!!ticket, 'the order was placed on the board');
  if (!ticket) return;

  const walk = orch.walkIn();
  const done = await until(() => ticket.status === 'DELIVERED' && walk.status === 'DELIVERED', 4 * 60_000);
  check(done, `both tickets delivered (#${ticket.id} ${ticket.status}, #${walk.id} ${walk.status})`);
  check(!ticket.history.includes('REJECTED'), `the chat order passed inspection first time (${ticket.history.join(' > ')})`);
  check(walk.history.includes('REJECTED'), `the Manager agent caught the demo slip on the walk-in (${walk.history.join(' > ')})`);

  const r3 = await say('Where is my pizza?');
  check(/deliver/i.test(r3.replies.join(' ')), 'the Order Desk knows the order was delivered');
}

main()
  .catch((e) => problems.push(String(e)))
  .finally(() => {
    console.log('\nhow long each answer took:');
    for (const [part, ms] of Object.entries(timings)) {
      const s = ms.map((x) => (x / 1000).toFixed(1));
      console.log(`  ${part.padEnd(8)} ${s.join(', ')} s`);
    }
    console.log(problems.length ? `\n${problems.length} problem(s):\n  ${problems.join('\n  ')}` : '\nlive check passed');
    orch.stop();
    desk.stop();
    setTimeout(() => process.exit(problems.length ? 1 : 0), 500);
  });
