import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanDraft, cleanPizza, inspectByCode, missingOf, parse, priceOf } from '../src/menu.js';
import { Board } from '../src/board.js';

describe('menu', () => {
  it('prices by code: base by size plus 1.50 a topping', () => {
    expect(priceOf({ size: 'small', toppings: [] })).toBe(9);
    expect(priceOf({ size: 'large', toppings: ['ham', 'pineapple'] })).toBe(18);
  });

  it('keeps only what is on the menu', () => {
    expect(cleanPizza({ size: 'large', crust: 'deep', toppings: ['ham', 'anchovies', 'HAM'] })).toEqual({ size: 'large', crust: 'classic', toppings: ['ham'] });
    expect(cleanPizza({ size: 'huge', toppings: [] })).toBeNull();
    expect(cleanDraft({ size: 'x', toppings: ['olives', 'gold'], address: '  1 A St ', name: ' Sam <3 ' })).toEqual({ size: null, crust: 'classic', toppings: ['olives'], address: '1 A St', name: 'Sam' });
  });

  it('lists what is missing before an order can be placed', () => {
    expect(missingOf({ size: null, crust: 'classic', toppings: [], address: '', name: '' })).toEqual(['a size', 'toppings', 'the delivery address', 'your name']);
    expect(missingOf({ size: 'small', crust: 'thin', toppings: ['basil'], address: '1 A St', name: 'Sam' })).toEqual([]);
  });

  it('inspects by code: missing topping, extra topping, size, crust', () => {
    const order = { size: 'large', crust: 'thin', toppings: ['ham', 'olives'] } as const;
    expect(inspectByCode({ ...order, toppings: [...order.toppings] }, { ...order, toppings: ['olives', 'ham'] })).toBeNull();
    expect(inspectByCode({ ...order, toppings: [...order.toppings] }, { ...order, toppings: ['ham'] })).toMatch(/olives/);
    expect(inspectByCode({ ...order, toppings: ['ham'] }, { ...order, toppings: ['ham', 'basil'] })).toMatch(/basil/);
    expect(inspectByCode({ ...order, toppings: [] }, { ...order, size: 'small', toppings: [] })).toMatch(/large/);
    expect(inspectByCode({ ...order, toppings: [] }, { ...order, crust: 'classic', toppings: [] })).toMatch(/crust/);
  });

  it('the keyword reader (used by the fake Order Desk) reads simple phrases', () => {
    const p = parse('Large pepperoni, no olives, thin crust to 12 Elm St');
    expect(p).toMatchObject({ size: 'large', crust: 'thin', add: ['pepperoni'], remove: ['olives'], address: '12 Elm St' });
    expect(parse("I'm Priya Shah, 4 Oak Ave").name).toBe('Priya Shah');
    expect(parse('my name is mo').name).toBeUndefined(); // the reader wants a capital letter; Claude does not
    expect(parse('large ham for Sam').name).toBe('Sam');
    expect(parse('place it').place).toBe(true);
    expect(parse("where's my pizza?").where).toBe(true);
  });
});

describe('board', () => {
  const pizza = { size: 'small', crust: 'classic', toppings: ['basil'] } as const;
  const P = () => ({ ...pizza, toppings: [...pizza.toppings] });

  it('is a queue: remakes first, then oldest first', async () => {
    const b = new Board(null);
    const a = b.add(P(), '1 A St', 'Sam', 'walk-in');
    await new Promise((r) => setTimeout(r, 2));
    const c = b.add(P(), '2 B St', 'Sam', 'walk-in');
    const d = b.add(P(), '3 C St', 'Sam', 'walk-in');
    b.setStatus(d, 'REJECTED');
    expect(b.waiting(['REJECTED', 'NEW']).map((t) => t.id)).toEqual([d.id, a.id, c.id]);
  });

  it('prices a new ticket by code', () => {
    const t = new Board(null).add({ size: 'medium', crust: 'thin', toppings: ['ham', 'olives'] }, '1 A St', 'Sam', 'form');
    expect(t).toMatchObject({ price: 15, status: 'NEW', short: 'M ham + olives · thin' });
  });

  it('a ticket can change only while it is NEW', () => {
    const b = new Board(null);
    const t = b.add(P(), '1 A St', 'Sam', 'chat', 'c1');
    expect(b.changePizza(t, { size: 'large', crust: 'classic', toppings: ['ham'] })).toBe(true);
    expect(t.price).toBe(16.5);
    b.setStatus(t, 'COOKING', 'kitchen-1');
    expect(b.changePizza(t, { size: 'small', crust: 'classic', toppings: [] })).toBe(false);
    expect(t.pizza.size).toBe('large');
  });

  it('is saved to a file, and work in progress goes back to waiting on reload', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pz-')), 'board.json');
    const b = new Board(file);
    const cooking = b.add(P(), '1 A St', 'Sam', 'walk-in');
    const remake = b.add(P(), '2 B St', 'Sam', 'walk-in');
    const inspecting = b.add(P(), '3 C St', 'Sam', 'walk-in');
    const driving = b.add(P(), '4 D St', 'Sam', 'walk-in');
    b.setStatus(cooking, 'COOKING', 'kitchen-1');
    remake.lastNote = 'no basil';
    b.setStatus(remake, 'COOKING', 'kitchen-2');
    b.setStatus(inspecting, 'INSPECTING', 'manager');
    b.setStatus(driving, 'OUT_FOR_DELIVERY', 'driver-1');
    b.flush();
    const again = new Board(file);
    expect([cooking, remake, inspecting, driving].map((t) => again.get(t.id)!.status)).toEqual(['NEW', 'REJECTED', 'WAITING_INSPECTION', 'APPROVED']);
    expect(again.add(P(), '5 E St', 'Sam', 'form').id).toBe(driving.id + 1);
  });
});
