// The seam between the shop and the agents. The real provider keeps one Claude Code session open per worker;
// the fake one answers from code, so the shop runs offline and in tests.

import type { Role } from './schemas.js';

export interface Answer {
  /** the agent's JSON, already parsed */
  json: any;
  /** how long the agent took */
  ms: number;
}

export interface Session {
  /** the session id Claude Code reported (or a made-up one for the fake) */
  sid: string;
  model: string;
  /** sends one JSON message into the open session and waits for the JSON answer */
  ask(message: object): Promise<Answer>;
  close(): void;
}

export interface Provider {
  name: 'claude' | 'fake';
  /** opens a session and warms it up, so the first real message is fast */
  open(role: Role): Promise<Session>;
  modelOf(role: Role): string;
}
