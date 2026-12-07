/**
 * aperture-s7njl — pure range planning for Inter statement reads. Inter 429s
 * extrato bursts, so windows must merge into as few BRT date ranges as
 * possible without exceeding the per-query cap.
 */
import { describe, expect, it } from 'vitest';
import {
  diaBrt,
  faixasDeConsulta,
  MAX_DIAS_POR_CONSULTA,
} from '../../../src/use-cases/pagamentos/verificar-creditos-pix-extrato.js';

const janela = (criadaEm: string, expiraEm: string) => ({
  txid: 'x',
  criadaEm: new Date(criadaEm),
  expiraEm: new Date(expiraEm),
  valorCents: 100,
});

describe('faixasDeConsulta', () => {
  it('uses the Brasília calendar day (UTC 01:00 is still yesterday in BRT)', () => {
    expect(diaBrt(new Date('2026-12-08T01:00:00Z'))).toBe('2026-12-07');
    expect(diaBrt(new Date('2026-12-08T03:00:00Z'))).toBe('2026-12-08');
  });

  it('one window → its day through the next day (late booking), capped at today', () => {
    expect(
      faixasDeConsulta([janela('2026-12-07T12:47:00Z', '2026-12-07T12:57:00Z')], '2026-12-07'),
    ).toEqual([{ inicio: '2026-12-07', fim: '2026-12-07' }]);
    expect(
      faixasDeConsulta([janela('2026-12-01T12:47:00Z', '2026-12-01T12:57:00Z')], '2026-12-07'),
    ).toEqual([{ inicio: '2026-12-01', fim: '2026-12-02' }]);
  });

  it('the 13/11–07/12 audit set fits in ONE query', () => {
    const faixas = faixasDeConsulta(
      [
        janela('2026-11-13T21:30:00Z', '2026-11-13T21:40:00Z'),
        janela('2026-11-28T14:10:00Z', '2026-11-28T14:20:00Z'),
        janela('2026-12-07T12:47:00Z', '2026-12-07T12:57:00Z'),
      ],
      '2026-12-07',
    );
    expect(faixas).toEqual([{ inicio: '2026-11-13', fim: '2026-12-07' }]);
  });

  it('a single window longer than 31 days (ateHoje) is split into contiguous chunks', () => {
    const faixas = faixasDeConsulta(
      [janela('2026-09-01T15:00:00Z', '2026-09-01T15:10:00Z')],
      '2026-12-07',
      true,
    );
    expect(faixas).toEqual([
      { inicio: '2026-09-01', fim: '2026-10-01' },
      { inicio: '2026-10-02', fim: '2026-11-01' },
      { inicio: '2026-11-02', fim: '2026-12-02' },
      { inicio: '2026-12-03', fim: '2026-12-07' },
    ]);
    for (const { inicio, fim } of faixas) {
      const dias =
        (Date.parse(`${fim}T00:00:00Z`) - Date.parse(`${inicio}T00:00:00Z`)) / 86_400_000 + 1;
      expect(dias).toBeLessThanOrEqual(MAX_DIAS_POR_CONSULTA);
    }
  });

  it(`never exceeds ${MAX_DIAS_POR_CONSULTA} days per query`, () => {
    const faixas = faixasDeConsulta(
      [
        janela('2026-08-01T12:00:00Z', '2026-08-01T12:10:00Z'),
        janela('2026-10-15T12:00:00Z', '2026-10-15T12:10:00Z'),
        janela('2026-10-20T12:00:00Z', '2026-10-20T12:10:00Z'),
      ],
      '2026-12-07',
    );
    expect(faixas).toEqual([
      { inicio: '2026-08-01', fim: '2026-08-02' },
      { inicio: '2026-10-15', fim: '2026-10-21' },
    ]);
  });
});
