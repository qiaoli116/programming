# pizza-shop: Building the agent shop

**Date:** 2026-12-01

**Status:** Done (2026-12-01)

**Iteration:** Iteration 1

**Scope:** The working shop: six Claude Code agent sessions, the Orchestrator, the Order Board and the shop page, run on this machine's Claude Code login. It does not cover payments, real addresses or more than one shop.

**Depends on:** [docs/workflow.html](../../docs/workflow.html) (the plan) and [docs/simulation.html](../../docs/simulation.html) (the page design, now driven by real events)

**Visuals:** [fake run, busy](assets/fake-run-busy.png) · [fake run, all delivered](assets/fake-run-delivered.png)

---

## 1. What was agreed

- **Six agent workers**, each a long-lived Claude Code session: Order Desk, Kitchen 1 and 2, Manager, Driver 1 and 2. **Agreed** (in discussion).
- **Models:** Haiku for the Order Desk and the drivers, Sonnet for the kitchens and the Manager. **Agreed.**
- **Sessions stay open** between tickets, so a warm turn takes 1.5 to 2.5 s instead of a 3 to 4 s cold start. A queue worker gets a fresh session after 6 tickets. The Order Desk has one session per customer chat. **Agreed.**
- **The Orchestrator is plain code**, not an agent. It owns the Order Board and hands out tickets from an async job queue. Agents never talk to each other or see the board: each one gets one ticket and answers with JSON. **Agreed.**
- **The customer is you:** a chat with the Order Desk and an order form on the same page. **Agreed.**
- **simulation.html is the final UI**, now fed by real events. `?solo` shows only the customer panel. The speed buttons are gone; **Pause** means "stop handing out tickets". **Agreed.**
- **The subscription, not an API key:** sessions run through the Claude Agent SDK on the Claude Code login. `ANTHROPIC_API_KEY` is removed from the session's environment, and the app warns if a session reports any other key source. **Agreed.**

## 2. How it works

```
browser (shop.html) ──REST──► server.ts ──► Desk (one session per chat) ──┐
        ▲                         │                                       ├──► Claude Code sessions
        └──────── SSE events ◄── Bus ◄── Orchestrator ──► queue workers ──┘    (Agent SDK, one per worker)
                                              │
                                         Order Board (data/board.json)
```

| Part | File | Does |
|---|---|---|
| Menu | `src/menu.ts` | Sizes, crusts, toppings, prices. Price, the "is it on the menu" check and the inspection check are code, never the model. |
| Order Board | `src/board.ts` | The tickets and their status. A queue: each role takes the oldest waiting ticket, remakes first. Saved to a JSON file. After a restart, work in progress goes back to waiting. |
| Orchestrator | `src/orchestrator.ts` | Opens a session for each queue worker, then every 300 ms hands a waiting ticket to a free worker. At most `MAX_CALLS` (4) jobs think at once. Breaks, pause, auto walk-ins. |
| Order Desk | `src/desk.ts` | The chat. The agent only **proposes** (set, add, remove, place). Code checks each change against the menu, prices it, and decides whether a placed ticket may still change (only while NEW). |
| Agents | `agents/*.md` | The four system prompts. Each answers only with JSON in a fixed schema (`src/agents/schemas.ts`). |
| Sessions | `src/agents/claude.ts` | A `query()` whose prompt is a stream kept open. Each ticket is pushed in as one message, and the answer is the turn's structured output. One message at a time per session, with a 90 s timeout. |
| Fake agents | `src/agents/fake.ts` | The same interface, with answers made by code. Used by the tests and by `npm run fake`. |
| Server | `src/server.ts` | `/api/chat`, `/api/orders`, `/api/walkin`, `/api/workers/:id/break`, `/api/control`, `/api/state`, and `/api/events` (SSE). |
| Page | `web/shop.html` | The simulation page. Each event belongs to a chain (one per ticket or chat), and a chain's events play in order, so the dots on the map follow the real sequence. |

**Demo slips (disclosed).** A real kitchen agent almost never gets a pizza wrong, so the Manager would have nothing to catch. To show the inspection loop, the Orchestrator sometimes asks a kitchen agent, on a ticket's first attempt, to make one deliberate mistake: drop a topping or use the wrong size (`KITCHEN_SLIPS`, default 0.25; 0 turns it off). The console logs each one as a "demo slip". The Manager agent is not told. Code checks its verdict against the ticket and logs any disagreement. After 3 attempts the code approves the ticket, so a ticket cannot loop forever.

**When an agent fails** (an error, or no answer in 90 s): the ticket goes back to the status it had, the worker's session is closed and a new one is opened, and the console shows it in red. When the Order Desk fails, the customer sees "Sorry, I had a hiccup there", and the next message opens a new session.

## 3. Running it

```
cd pizza-shop/app
npm install
npm start            # real agents on this machine's Claude Code login, http://localhost:4310
npm run fake         # fake agents: offline and free
npm test             # 31 logic tests (fake agents, no delays)
npm run live-check   # a short run with real agents, no page (about 30 s)
npm run test:e2e     # browser smoke test with fake agents, screenshots in e2e/out/
```

| Setting | Default | |
|---|---|---|
| `PORT` | 4310 | |
| `MAX_CALLS` | 4 | queue jobs thinking at once |
| `REFRESH_AFTER` | 6 | tickets before a worker gets a fresh session |
| `KITCHEN_SLIPS` | 0.25 | chance of a demo slip on a first attempt |
| `DRIVE_MS_PER_MIN` | 450 | how long a driver is busy per minute of ETA (the drive is not an AI call) |
| `MAX_DESK_SESSIONS` | 6 | open Order Desk sessions; the chat quiet longest gives up its session |
| `MODEL_FAST` / `MODEL_SMART` | claude-haiku-5-5 / claude-sonnet-5-5 | |
| `AUTO_WALKINS` | off | `1` starts walk-ins every 9 to 13 s |
| `BOARD_FILE` | data/board.json | |

## 4. Tests

- **Logic (32, vitest, fake agents):**
  - menu: prices, menu checks, what is missing, the inspection check, the keyword reader;
  - board: queue order, changes only while NEW, save and reload;
  - Orchestrator:
    - the full flow, and that each agent sees only its own ticket;
    - a slip caught and remade, and the code check disagreeing with the Manager;
    - the 3-attempt stop;
    - `MAX_CALLS`, and that no two kitchens claim one ticket;
    - break and pause;
    - failure recovery and the session refresh;
    - the ETA clamp;
  - Order Desk: chat to draft to placed, nothing missing, the name required and remembered for a second order, off-menu proposals dropped, change while NEW and "too late" after, hello after a reload, the hiccup, the session limit;
  - server: input checks, form and chat orders, controls, the SSE stream.
- **Browser (`e2e/smoke.py`, fake agents):**
  - order by chat; Place order stays off until a name is typed;
  - a rush of 4 walk-ins;
  - follow the order to Delivered;
  - every ticket is delivered;
  - `?solo` loads;
  - no page errors.
- **Live (`scripts/live-check.ts`, real agents):**
  - all five queue sessions open;
  - the Order Desk fills the draft from plain words and places the order;
  - one walk-in with a demo slip;
  - both delivered;
  - the Manager agent rejects the slip;
  - the Order Desk then says the order was delivered.

## 5. Implementation order

1. [x] Menu, board, event bus
2. [x] Agent prompts and JSON schemas; the session wrapper on the Agent SDK; fake agents
3. [x] Orchestrator: sessions, dispatch, jobs, slips, failure recovery, refresh
4. [x] Order Desk: sessions per chat, propose-then-check, changes while NEW
5. [x] Server and the shop page on SSE
6. [x] Logic tests, live check, browser smoke test
7. [x] Devlog

---

## Outcome

The shop runs end to end with real Claude Code sessions on the subscription.

- **Live check (real agents), 2026-12-01:**
  - Cold starts took 2.3 to 3.9 s. Warm turns took 1.5 to 2.7 s (Haiku and Sonnet about the same).
  - The Order Desk turned "a large pepperoni with mushrooms on thin crust please, to 5 Main St" into the right draft ($18.00) and placed #17 when asked.
  - The walk-in #18 got a demo slip. The Manager agent rejected it, Kitchen 1 remade it, and the Manager approved the remake.
  - Both were delivered about 24 s after the shop opened.
  - Asked "where is my pizza?", the Order Desk said #17 had been delivered.
- **Fake run in the browser:** five tickets (one chat order, four walk-ins) were delivered, one of them after a caught slip. The map, the Order Board, the chat, the order tracker, the WORKERS table and the console all followed the real events ([busy](assets/fake-run-busy.png), [done](assets/fake-run-delivered.png)).
- **Changed from the plan:**
  - The session code uses the TypeScript Agent SDK's `query()` with a streamed prompt. The Python `ClaudeSDKClient` sample in [workflow.html](../../docs/workflow.html) is out of date and should be updated to match.
  - Walk-ins skip the Order Desk and go straight onto the board, as if a walk-in customer used the order form.
  - Added after the first run: every order needs the customer's name, like the size, toppings and address. The form has a name box, and the Order Desk asks for it in chat but never makes one up. The name is shown on the board and the tracker, and the driver greets the customer by it. Walk-ins get made-up names. "Order another" keeps the name and address.
  - The place button says what is still missing, and typing an address or name turns it on at once (the user found it stayed off until they left the box).
- **Online for a class (added):** a relay ([relay/](../../relay/README.md)) on Cloud Run is the public front door, and the shop keeps running on the PC, which connects out to it (`npm run online`). The relay asks for a class code. Students get only the customer panel, and the teacher gets the full view and the controls after typing a key. It was deployed to Cloud Run in Sydney on 2026-12-01, and a real order went through the public URL with real agents. The live run found one bug, now fixed: the tracker said "about undefined minutes" in the moment before the driver answered. After the demonstration, the Cloud Run service and its build files were deleted.
- **Not done:**
  - A browser run with real agents. The live check runs without the page.
  - The browser test does not check the map animation itself.
