import { describe, expect, it } from 'vitest';
import { sugestaoInput } from '../../../apps/eunenem-server/server/trpc/sugestoes-router.js';

describe('suggestion boundary validation', () => {
  it('trims text and accepts local page context', () => {
    expect(
      sugestaoInput.parse({ texto: '  Minha ideia  ', contexto: '/painel/familia/c/lista' }),
    ).toEqual({ texto: 'Minha ideia', contexto: '/painel/familia/c/lista' });
  });
  it('rejects empty, short and oversized text', () => {
    for (const texto of ['', '     ', 'ideia'.slice(0, 4), 'x'.repeat(2001), '😀😀😀']) {
      expect(sugestaoInput.safeParse({ texto, contexto: '/' }).success).toBe(false);
    }
  });
  it('never accepts external URLs, query secrets, fragments or invalid paths', () => {
    for (const contexto of [
      'https://example.com',
      '//example.com',
      '/?token=secret',
      '/#secret',
      '/\\evil',
      '/with space',
      `/${'a'.repeat(500)}`,
    ]) {
      expect(sugestaoInput.safeParse({ texto: 'Minha ideia', contexto }).success).toBe(false);
    }
  });
});
