// The JSON each agent must answer with. Claude Code enforces these (structured output), and the Orchestrator
// still checks every answer before it touches the board.

import { CRUSTS, SIZES, TOPS } from '../menu.js';

export type Role = 'desk' | 'kitchen' | 'manager' | 'delivery';

const str = { type: 'string' };
const obj = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const pizza = obj({ size: { type: 'string', enum: SIZES }, crust: { type: 'string', enum: CRUSTS }, toppings: { type: 'array', items: { type: 'string', enum: TOPS } } });

export const SCHEMAS: Record<Role, Record<string, unknown>> = {
  desk: obj({
    say: str,
    bubble: str,
    set: obj({ size: { type: 'string', enum: ['', ...SIZES] }, crust: { type: 'string', enum: ['', ...CRUSTS] }, address: str, name: str }),
    add: { type: 'array', items: { type: 'string', enum: TOPS } },
    remove: { type: 'array', items: { type: 'string', enum: TOPS } },
    place: { type: 'boolean' },
  }),
  kitchen: obj({ say: str, made: pizza, bake_minutes: { type: 'integer' } }),
  manager: obj({ say: str, verdict: { type: 'string', enum: ['APPROVED', 'REJECTED'] }, note: str }),
  delivery: obj({ say: str, eta_minutes: { type: 'integer' }, route: str, message: str }),
};

export interface DeskAnswer {
  say: string; bubble: string;
  set: { size: string; crust: string; address: string; name: string };
  add: string[]; remove: string[]; place: boolean;
}
export interface KitchenAnswer { say: string; made: unknown; bake_minutes: number }
export interface ManagerAnswer { say: string; verdict: 'APPROVED' | 'REJECTED'; note: string }
export interface DeliveryAnswer { say: string; eta_minutes: number; route: string; message: string }

export const PROMPT_FILE: Record<Role, string> = { desk: 'order-desk.md', kitchen: 'kitchen.md', manager: 'manager.md', delivery: 'delivery.md' };
