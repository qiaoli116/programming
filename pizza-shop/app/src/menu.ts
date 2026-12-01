// The menu and prices. Plain code: an agent never decides a price.

export const SIZES = ['small', 'medium', 'large'] as const;
export const CRUSTS = ['classic', 'thin'] as const;
export const TOPS = ['pepperoni', 'mushrooms', 'olives', 'peppers', 'onion', 'ham', 'pineapple', 'basil', 'extra cheese'] as const;

export type Size = (typeof SIZES)[number];
export type Crust = (typeof CRUSTS)[number];
export type Topping = (typeof TOPS)[number];

export interface Pizza { size: Size; crust: Crust; toppings: Topping[] }
/** The order being built in the chat or the form. The size may still be missing. */
export interface Draft { size: Size | null; crust: Crust; toppings: Topping[]; address: string; name: string }

export const BASE: Record<Size, number> = { small: 9, medium: 12, large: 15 };
export const TOPPING_PRICE = 1.5;

export const MENU = { sizes: SIZES, crusts: CRUSTS, toppings: TOPS };

export const isSize = (v: unknown): v is Size => SIZES.includes(v as Size);
export const isCrust = (v: unknown): v is Crust => CRUSTS.includes(v as Crust);
export const isTop = (v: unknown): v is Topping => TOPS.includes(v as Topping);

export const priceOf = (p: { size: Size | null; toppings: readonly string[] }) => (p.size ? BASE[p.size] + TOPPING_PRICE * p.toppings.length : 0);
export const money = (n: number) => `$${n.toFixed(2)}`;
export const desc = (p: { size: Size | null; crust: Crust; toppings: readonly string[] }) =>
  `${p.size || ''} ${p.toppings.length ? p.toppings.join(', ') : 'cheese pizza'}${p.crust === 'thin' ? ', thin crust' : ''}`.trim();
export const shortOf = (p: Pizza) => `${p.size[0].toUpperCase()} ${p.toppings.join(' + ') || 'cheese'}${p.crust === 'thin' ? ' · thin' : ''}`;

const uniq = <T>(a: T[]) => [...new Set(a)];

/** Keeps only what is on the menu. Anything unknown is dropped, never guessed. */
export function cleanPizza(raw: unknown): Pizza | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!isSize(r.size)) return null;
  const toppings = Array.isArray(r.toppings) ? uniq(r.toppings.map((t) => String(t).toLowerCase().trim()).filter(isTop)) : [];
  return { size: r.size, crust: isCrust(r.crust) ? r.crust : 'classic', toppings };
}

export function cleanDraft(raw: unknown): Draft {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    size: isSize(r.size) ? r.size : null,
    crust: isCrust(r.crust) ? r.crust : 'classic',
    toppings: Array.isArray(r.toppings) ? uniq(r.toppings.filter(isTop)) : [],
    address: typeof r.address === 'string' ? r.address.trim().slice(0, 80) : '',
    name: cleanName(r.name),
  };
}

/** The name on the order: letters, spaces, ' . and -, at most 40 characters. */
export const cleanName = (v: unknown) =>
  typeof v === 'string' ? v.replace(/[^\p{L}\p{M} '.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';

export const emptyDraft = (): Draft => ({ size: null, crust: 'classic', toppings: [], address: '', name: '' });

export const missingOf = (d: Draft) =>
  [!d.size && 'a size', !d.toppings.length && 'toppings', !d.address && 'the delivery address', !d.name && 'your name'].filter(Boolean) as string[];

export const samePizza = (a: Pizza, b: Pizza) =>
  a.size === b.size && a.crust === b.crust && a.toppings.length === b.toppings.length && a.toppings.every((t) => b.toppings.includes(t));

/** What a careful inspector would say. Used to cross-check the Manager agent, and by the fake Manager. */
export function inspectByCode(ordered: Pizza, made: Pizza): string | null {
  const missing = ordered.toppings.filter((x) => !made.toppings.includes(x));
  const extra = made.toppings.filter((x) => !ordered.toppings.includes(x));
  if (missing.length) return `Ticket asks for ${missing.join(', ')}. Not on the pizza.`;
  if (extra.length) return `${extra.join(', ')} is on the pizza but not on the ticket.`;
  if (ordered.size !== made.size) return `Ticket says ${ordered.size}, this is ${made.size}.`;
  if (ordered.crust !== made.crust) return `Ticket says ${ordered.crust} crust, this is ${made.crust}.`;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// A small keyword reader. The fake Order Desk uses it so the shop works offline and in tests.
// The real Order Desk is Claude.
// ---------------------------------------------------------------------------------------------------------------
const SYN: Record<Topping, string> = {
  pepperoni: 'pepperoni', mushrooms: 'mushrooms?', olives: 'olives?', peppers: 'peppers?\\b|capsicum', onion: 'onions?',
  ham: 'ham', pineapple: 'pineapple', basil: 'basil', 'extra cheese': '(?:extra )?cheese',
};
export interface Parsed {
  size?: Size; crust?: Crust; add: Topping[]; remove: Topping[]; address?: string; name?: string;
  place: boolean; where: boolean; menu: boolean; changes: boolean;
}
export function parse(text: string): Parsed {
  const s = text.toLowerCase();
  const out: Parsed = { add: [], remove: [], place: false, where: false, menu: false, changes: false };
  const sz = s.match(/\b(small|medium|large)\b/);
  if (sz) out.size = sz[1] as Size;
  if (/\bthin\b/.test(s)) out.crust = 'thin';
  else if (/\b(classic|regular|normal|thick)\b/.test(s)) out.crust = 'classic';
  for (const t of TOPS) {
    const neg = new RegExp(`\\b(no|without|remove|minus|hold the|take off|drop)\\s+(the\\s+)?(${SYN[t]})`);
    if (neg.test(s)) out.remove.push(t);
    else if (new RegExp(`\\b(${SYN[t]})`).test(s)) out.add.push(t);
  }
  const a = text.match(/\d+\s+[A-Za-z][A-Za-z ]*?\s(St|Street|Ave|Avenue|Rd|Road|Ln|Lane|Dr|Drive|Way|View|Blvd)\b/i);
  if (a) out.address = a[0];
  // "my name is Sam", "I'm Sam Lee", "name: Sam", "for Sam": the name must start with a capital letter
  for (const m of s.matchAll(/\b(?:my name is|name is|name's|name:|i am|i'm|call me|for)\s+/g)) {
    const n = text.slice(m.index! + m[0].length).match(/^\p{Lu}[\p{L}'-]+(?:\s\p{Lu}[\p{L}'-]+)?/u);
    if (n) {
      out.name = n[0];
      break;
    }
  }
  out.place = /\b(place|confirm|that'?s (all|it)|go ahead|order it|send it)\b/.test(s);
  out.where = /\b(where|status|how long|eta|ready|when)\b/.test(s);
  out.menu = /\b(menu|toppings do you|what do you have|options)\b/.test(s);
  out.changes = !!(out.add.length || out.remove.length || out.size || out.crust);
  return out;
}

/** Walk-in customers use the order form, so their orders go straight onto the board. */
export const WALKINS: { pizza: Pizza; address: string; name: string }[] = [
  { pizza: { size: 'large', crust: 'thin', toppings: ['pepperoni', 'extra cheese'] }, address: '12 Elm St', name: 'Alex' },
  { pizza: { size: 'medium', crust: 'classic', toppings: ['basil'] }, address: '4 Oak Ave', name: 'Priya' },
  { pizza: { size: 'small', crust: 'classic', toppings: ['ham', 'pineapple'] }, address: '88 Pine Rd', name: 'Tom' },
  { pizza: { size: 'large', crust: 'classic', toppings: ['mushrooms', 'peppers', 'olives'] }, address: '7 Lake View', name: 'Mei' },
  { pizza: { size: 'medium', crust: 'thin', toppings: ['ham', 'mushrooms'] }, address: '23 Hill St', name: 'Jordan' },
  { pizza: { size: 'large', crust: 'classic', toppings: ['pepperoni', 'onion'] }, address: '51 River Rd', name: 'Sofia' },
  { pizza: { size: 'small', crust: 'classic', toppings: ['pepperoni'] }, address: '30 Park Ln', name: 'Sam' },
  { pizza: { size: 'medium', crust: 'classic', toppings: ['mushrooms', 'olives'] }, address: '9 Bay St', name: 'Noah' },
];
