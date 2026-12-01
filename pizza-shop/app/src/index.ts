// Starts the shop: the Order Board, the Orchestrator with its agent sessions, the Order Desk and the shop page.
//
//   npm start        real agents: Claude Code sessions on this machine's login (subscription)
//   npm run fake     fake agents: answers from code, offline and free
//   npm run online   real agents, and connect out to the relay in .env.relay (RELAY_URL, RELAY_SECRET)

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Board } from './board.js';
import { Bus } from './events.js';
import { Orchestrator } from './orchestrator.js';
import { Desk } from './desk.js';
import { createApp } from './server.js';
import { startTunnel } from './tunnel.js';
import { ClaudeProvider } from './agents/claude.js';
import { FakeProvider } from './agents/fake.js';
import type { Provider } from './agents/provider.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const shopDir = path.resolve(appDir, '..');
const PORT = Number(process.env.PORT) || 4310;

const provider: Provider = process.env.AGENTS === 'fake' ? new FakeProvider() : new ClaudeProvider(path.join(shopDir, 'agents'), appDir);
const bus = new Bus();
const board = new Board(process.env.BOARD_FILE ?? path.join(appDir, 'data', 'board.json'));
const orch = new Orchestrator(bus, board, provider);
const desk = new Desk(orch, provider);
const app = createApp(orch, desk, { web: path.join(appDir, 'web'), docs: path.join(shopDir, 'docs') });

// log the console lines to the terminal too, so a run can be followed without the page
bus.subscribe((e) => {
  if (e.type === 'log') console.log(`${new Date(e.at).toTimeString().slice(0, 8)}  ${e.part.padEnd(9)} ${e.text.replace(/\*/g, '')}${e.ms ? `  (${(e.ms / 1000).toFixed(1)} s)` : ''}`);
});

const server = app.listen(PORT, () => {
  console.log(`Pizza shop on http://localhost:${PORT}  (agents: ${provider.name})`);
  if (provider.name === 'claude' && process.env.ANTHROPIC_API_KEY) console.log('ANTHROPIC_API_KEY is set in this shell; it is removed from the agent sessions, so they use the Claude Code login.');
  bus.emit({ type: 'stage', text: 'Opening the shop: starting agent sessions…' });
  void orch.start();
  desk.start();
  if (process.env.AUTO_WALKINS === '1') orch.setAuto(true);
  if (process.env.RELAY_URL) {
    if (!process.env.RELAY_SECRET) console.log('RELAY_URL is set but RELAY_SECRET is not, so the shop stays offline.');
    else tunnel = startTunnel({ url: process.env.RELAY_URL, secret: process.env.RELAY_SECRET, port: PORT });
  }
});
let tunnel: ReturnType<typeof startTunnel> | null = null;

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  console.log('Closing the shop: ending agent sessions…');
  tunnel?.stop();
  orch.stop();
  desk.stop();
  server.close();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
