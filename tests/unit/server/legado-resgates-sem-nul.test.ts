import { describe, expect, it } from 'vitest';
import {
  descreverPresente,
  semNul,
} from '../../../apps/eunenem-server/server/legado-resgates/importar.js';

describe('semNul: strips NUL (0x00) from legacy text (Postgres text cannot store it)', () => {
  it('removes every NUL in a string, keeping the rest verbatim', () => {
    expect(semNul('Tia\u0000 Joana\u0000')).toBe('Tia Joana');
    expect(semNul('\u0000\u0000')).toBe('');
    expect(semNul('Bebê Épsilon ×2')).toBe('Bebê Épsilon ×2');
  });

  it('passes non-strings through untouched (money stays numeric)', () => {
    expect(semNul(38.79)).toBe(38.79);
    expect(semNul(-1)).toBe(-1);
    expect(semNul(null)).toBeNull();
    expect(semNul(undefined)).toBeUndefined();
  });

  it('sanitizes the string values of a row object, leaving other values as-is', () => {
    const row = { id: 1, name: 'A\u0000B', price: 10.5, stripe_order_id: null };
    expect(semNul(row)).toEqual({ id: 1, name: 'AB', price: 10.5, stripe_order_id: null });
  });
});

describe('descreverPresente with NUL inside the products JSON', () => {
  it('drops escaped NULs from item names; a NUL-only name is blank', () => {
    expect(
      descreverPresente('[{"name":"Fralda\\u0000 P","quantity":2},{"name":"\\u0000"}]', null),
    ).toBe('Fralda P ×2');
    expect(descreverPresente(null, '\u0000')).toBeNull();
  });
});
