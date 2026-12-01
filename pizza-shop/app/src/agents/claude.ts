// The real agents: one long-lived Claude Code session per worker, through the Claude Agent SDK.
//
// A session is a `query()` whose prompt is a stream we keep open. Each ticket is pushed into that stream as one
// JSON message, and the answer comes back as the turn's structured output. The process stays running between
// tickets, so a warm turn takes about a second instead of the 3 to 4 seconds of a cold start.
//
// It runs on the Claude Code login of this machine (the subscription). ANTHROPIC_API_KEY is removed from the
// session's environment so an API key in the shell is never used by accident.

import fs from 'node:fs';
import path from 'node:path';
import { query, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Answer, Provider, Session } from './provider.js';
import { PROMPT_FILE, SCHEMAS, type Role } from './schemas.js';

export const MODELS = {
  fast: process.env.MODEL_FAST || 'claude-haiku-5-5',
  smart: process.env.MODEL_SMART || 'claude-sonnet-5-5',
};
const MODEL_OF: Record<Role, string> = { desk: MODELS.fast, delivery: MODELS.fast, kitchen: MODELS.smart, manager: MODELS.smart };
export const ASK_TIMEOUT_MS = Number(process.env.ASK_TIMEOUT_MS) || 90_000;

interface Pending { resolve: (a: Answer) => void; reject: (e: Error) => void; t0: number; timer: NodeJS.Timeout }

class ClaudeSession implements Session {
  sid = '';
  apiKeySource = '';
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private pending: Pending[] = [];
  private closed = false;
  private q: Query;
  private ready: Promise<void>;
  private chainTail: Promise<unknown> = Promise.resolve();

  constructor(readonly role: Role, readonly model: string, systemPrompt: string, cwd: string) {
    const self = this;
    const inbox: AsyncIterable<SDKUserMessage> = {
      async *[Symbol.asyncIterator]() {
        while (!self.closed) {
          while (self.queue.length) yield self.queue.shift()!;
          await new Promise<void>((r) => (self.wake = r));
          self.wake = null;
        }
      },
    };
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    this.q = query({
      prompt: inbox,
      options: {
        model,
        systemPrompt,
        tools: [],
        settingSources: [],
        persistSession: false,
        outputFormat: { type: 'json_schema', schema: SCHEMAS[role] },
        env,
        cwd,
      },
    });
    let gotInit: () => void;
    this.ready = new Promise<void>((r) => (gotInit = r));
    this.consume(() => gotInit());
  }

  private async consume(onInit: () => void) {
    try {
      for await (const m of this.q) {
        if (m.type === 'system' && m.subtype === 'init') {
          this.sid = m.session_id;
          this.apiKeySource = m.apiKeySource;
          onInit();
        } else if (m.type === 'result') {
          const p = this.pending.shift();
          if (!p) continue;
          clearTimeout(p.timer);
          const out = m.subtype === 'success' ? m.structured_output : undefined;
          if (out && typeof out === 'object') p.resolve({ json: out, ms: Date.now() - p.t0 });
          else p.reject(new Error(`agent turn ended with ${m.subtype}${m.subtype === 'success' ? ' but no JSON' : ''}`));
        }
      }
    } catch (e) {
      this.failAll(e instanceof Error ? e : new Error(String(e)));
    } finally {
      this.closed = true;
      onInit();
      this.failAll(new Error('session ended'));
    }
  }

  private failAll(e: Error) {
    for (const p of this.pending.splice(0)) {
      clearTimeout(p.timer);
      p.reject(e);
    }
  }

  /** One message in, one JSON answer out. Messages to the same session go one at a time. */
  ask(message: object): Promise<Answer> {
    const run = () =>
      new Promise<Answer>((resolve, reject) => {
        if (this.closed) return reject(new Error('session is closed'));
        const timer = setTimeout(() => {
          reject(new Error(`no answer in ${ASK_TIMEOUT_MS / 1000} s`));
          this.close(); // a late answer would be matched to the wrong message, so this session is done
        }, ASK_TIMEOUT_MS);
        this.pending.push({ resolve, reject, t0: Date.now(), timer });
        this.queue.push({ type: 'user', message: { role: 'user', content: JSON.stringify(message) }, parent_tool_use_id: null } as SDKUserMessage);
        this.wake?.();
      });
    const p = this.chainTail.then(run, run);
    this.chainTail = p.catch(() => {});
    return p;
  }

  async started() {
    await this.ready;
    if (this.closed) throw new Error('session failed to start');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.wake?.();
    try {
      this.q.close();
    } catch {
      /* already gone */
    }
    this.failAll(new Error('session closed'));
  }
}

export class ClaudeProvider implements Provider {
  name = 'claude' as const;
  private prompts: Record<Role, string>;

  constructor(private agentsDir: string, private cwd: string) {
    this.prompts = Object.fromEntries(
      (Object.keys(PROMPT_FILE) as Role[]).map((r) => [r, fs.readFileSync(path.join(agentsDir, PROMPT_FILE[r]), 'utf8')]),
    ) as Record<Role, string>;
  }

  modelOf(role: Role) {
    return MODEL_OF[role];
  }

  async open(role: Role): Promise<Session> {
    const s = new ClaudeSession(role, MODEL_OF[role], this.prompts[role], this.cwd);
    try {
      await s.ask(role === 'desk' ? { kind: 'warmup' } : { task: 'warmup' });
      await s.started();
    } catch (e) {
      s.close();
      throw e;
    }
    if (s.apiKeySource && s.apiKeySource !== 'none') console.warn(`[claude] ${role} session reports apiKeySource=${s.apiKeySource}`);
    return s;
  }
}
