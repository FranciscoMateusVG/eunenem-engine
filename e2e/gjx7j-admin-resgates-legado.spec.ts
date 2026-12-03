/**
 * aperture-gjx7j — Legado e migração → Resgates 1.0, pela interface.
 *
 * SÓ roda contra o Postgres efêmero do runner do 9bpre:
 *   node --import tsx e2e/support/9bpre-ephemeral-run.mjs e2e/gjx7j-admin-resgates-legado.spec.ts
 * Confere a identidade do banco antes de semear; nunca usa o banco de
 * desenvolvimento (localhost:54320).
 *
 * Fixtures sintéticas gravadas pelo mesmo caminho do importador
 * (gravarSnapshotLegado), provado contra MySQL real em
 * tests/integration/legado-resgates-importer.postgres.test.ts. O único
 * "registro" é a baixa manual no Postgres: nenhuma chamada a provedor — toda
 * requisição para fora de localhost é abortada, e qualquer fetch/XHR externo
 * (ou host Inter) falha o teste.
 */
import type { Page } from '@playwright/test';
import { sql } from 'kysely';
import { gravarSnapshotLegado } from '../apps/eunenem-server/server/legado-resgates/importar.js';
import { createDatabase, type Database } from '../src/adapters/database.js';
import {
  contaSintetica,
  leituraSintetica,
  pagamentoSintetico,
  pedidoSintetico,
  perfilSintetico,
} from '../tests/helpers/legado-read-model-seed.js';
import { expect, test } from './fixtures.js';
import { browserCookieFor, mintMagicLinkSession } from './magic-link-auth.js';

const DEV_DB_PORT = '54320';
test.use({ trace: 'off', video: 'off' });

async function semOverflow(page: Page, onde: string) {
  const g = await page.evaluate(() => ({
    viewport: window.innerWidth,
    documento: document.documentElement.scrollWidth,
  }));
  expect(g.documento, `sem overflow horizontal em ${onde}`).toBeLessThanOrEqual(g.viewport);
}

test('gjx7j: Resgates 1.0 — buscar, filtrar, detalhar, registrar e corrigir', async ({
  browser,
  baseURL,
}, testInfo) => {
  test.skip(
    !process.env.E2E_9BPRE_CONTAINER,
    'roda apenas pelo runner efêmero: node --import tsx e2e/support/9bpre-ephemeral-run.mjs e2e/gjx7j-admin-resgates-legado.spec.ts',
  );
  test.setTimeout(180_000);
  expect(baseURL).toBe('http://localhost:3002');
  const uri = process.env.E2E_DATABASE_URL ?? '';
  const target = new URL(uri);
  expect(['localhost', '127.0.0.1']).toContain(target.hostname);
  expect(target.port).not.toBe(DEV_DB_PORT);
  expect(target.port).toBe(process.env.E2E_9BPRE_DB_PORT);

  const db: Database = createDatabase(uri);
  try {
    const identity = await sql<{ name: string; oid: string }>`
      SELECT current_database() AS name, oid::text AS oid FROM pg_database WHERE datname = current_database()
    `.execute(db);
    expect(identity.rows[0]).toEqual({
      name: process.env.E2E_9BPRE_DB_NAME,
      oid: process.env.E2E_9BPRE_DB_OID,
    });
    const fresh = await sql<{ n: number }>`SELECT count(*)::int AS n FROM legado_snapshots`.execute(
      db,
    );
    expect(fresh.rows[0]?.n, 'banco efêmero precisa começar vazio').toBe(0);

    await gravarSnapshotLegado(
      db,
      leituraSintetica({
        pagamentos: [
          pagamentoSintetico({ familia: 'nova', id: 1, profileId: 201 }),
          pagamentoSintetico({ familia: 'nova', id: 2, profileId: 201 }),
          pagamentoSintetico({ familia: 'antiga', id: 1, profileId: 202 }),
          pagamentoSintetico({ familia: 'nova', id: 3, profileId: 203 }),
          pagamentoSintetico({ familia: 'nova', id: 4, profileId: 203 }),
          pagamentoSintetico({ familia: 'nova', id: 5, profileId: 204 }),
          pagamentoSintetico({ familia: 'nova', id: 6, profileId: 205 }),
        ],
        pedidos: [
          pedidoSintetico({ familia: 'antiga', id: 1, profileId: 202, amount: 9000 }),
          pedidoSintetico({
            familia: 'nova',
            id: 1,
            profileId: 203,
            amount: 9000,
            status: 'unknown',
          }),
          pedidoSintetico({
            familia: 'nova',
            id: 2,
            profileId: 205,
            amount: 9000,
            status: 'transferred',
          }),
        ],
        vinculos: [
          { familia: 'antiga', pedidoId: 1, pagamentoId: 1 },
          { familia: 'nova', pedidoId: 1, pagamentoId: 4 },
          { familia: 'nova', pedidoId: 2, pagamentoId: 6 },
        ],
        perfis: [
          perfilSintetico(201, 'Ana Silva'),
          perfilSintetico(202, 'Bruna Costa'),
          perfilSintetico(203, 'Carla Dias'),
          perfilSintetico(204, 'Dora Lima'),
          perfilSintetico(205, 'Eva Rocha'),
        ],
        contas: [contaSintetica(201), contaSintetica(202), contaSintetica(203)],
      }),
      { origem: 'fixture-e2e', snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'), ator: 'e2e' },
    );

    const session = await mintMagicLinkSession(db, {
      email: 'e2e-admin@e2e.local',
      name: 'E2e Admin',
      baseURL,
    });

    let registrou = false;
    for (const viewport of [
      { width: 1280, height: 1200 },
      { width: 375, height: 812 },
    ]) {
      const tag = String(viewport.width);
      const context = await browser.newContext({ viewport });
      const externas: string[] = [];
      const erros: string[] = [];
      let atrasarRegistro = false;
      await context.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        if (
          ['localhost', '127.0.0.1'].includes(u.hostname) ||
          ['data:', 'blob:'].includes(u.protocol)
        ) {
          // Holds a registration in flight long enough to try leaving the modal.
          if (atrasarRegistro && u.pathname.includes('resgates.registrar')) {
            await new Promise((r) => setTimeout(r, 2000));
          }
          return route.continue();
        }
        // The app shell itself loads fonts + Stripe.js on every page (blocked here);
        // what must never happen is an API call (fetch/XHR) or anything to Inter.
        const tipo = route.request().resourceType();
        if (tipo === 'fetch' || tipo === 'xhr' || /inter\.co|bancointer/.test(u.hostname)) {
          externas.push(`${tipo} ${u.hostname}`);
        }
        return route.abort('blockedbyclient');
      });
      await context.addCookies([browserCookieFor(session, baseURL)]);
      const page = await context.newPage();
      page.on('pageerror', (e) => erros.push(`${e.name}: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 500) erros.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`);
      });

      // Lista: sub-aba, padrão "com saldo" (aperture-vi6zx), Todos, busca, status.
      await page.goto('/admin/migrados');
      await page.getByRole('link', { name: 'Resgates 1.0' }).click();
      await expect(page).toHaveURL(/\/admin\/migrados\/resgates$/);
      await expect(page.getByText('Ver detalhes')).toHaveCount(4);
      await expect(page.getByText('Eva Rocha')).toHaveCount(0);
      await expect(page.getByLabel('Mostrar')).toHaveValue('com_saldo');
      await page.getByLabel('Mostrar').selectOption('todos');
      await expect(page.getByText('Ver detalhes')).toHaveCount(5);
      await expect(page.getByText('Eva Rocha')).toBeVisible();
      await page.getByLabel('Mostrar').selectOption('com_saldo');
      await page.getByLabel('Status').selectOption('em_revisao');
      await expect(page.getByText('Carla Dias')).toBeVisible();
      await expect(page.getByText('Ver detalhes')).toHaveCount(1);
      await page.getByLabel('Status').selectOption('');
      await page.getByLabel('Buscar (nome ou nº do perfil)').fill('dora');
      await expect(page.getByText('Ver detalhes')).toHaveCount(1);
      await expect(page.getByText('sem dados bancários')).toBeVisible();
      await page.getByLabel('Buscar (nome ou nº do perfil)').fill('');
      await expect(page.getByText('Ver detalhes')).toHaveCount(4);
      await page.screenshot({
        path: testInfo.outputPath(`resgates-lista-${tag}.png`),
        fullPage: true,
      });
      await semOverflow(page, `lista ${tag}`);

      // Em revisão: "Ver detalhes" abre o modal SOBRE a lista (sem navegar);
      // registro bloqueado; Esc fecha e volta a URL da lista.
      const dialog = page.getByRole('dialog');
      await page
        .getByRole('row', { name: /Carla Dias/ })
        .getByRole('link', { name: 'Ver detalhes' })
        .click();
      await expect(dialog).toBeVisible();
      await expect(page).toHaveURL(/\/admin\/migrados\/resgates\?perfil=203$/);
      await expect(page.getByText('Ver detalhes'), 'a lista continua atrás do modal').toHaveCount(
        4,
      );
      await expect(dialog.getByText('pedido com status “unknown”').first()).toBeVisible();
      await expect(dialog.getByText('Registro bloqueado: o saldo está em revisão.')).toBeVisible();
      await expect(
        dialog.getByRole('button', { name: 'Registrar transferência realizada' }),
      ).toHaveCount(0);
      // Keyboard stays inside the dialog (Tab and Shift+Tab wrap).
      const focoNoDialogo = () =>
        page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
      // The page behind is inert (first key: Shift+Tab right after opening).
      expect(
        await page.evaluate(() => !!document.querySelector('table')?.closest('[inert]')),
        'lista atrás do modal fica inert',
      ).toBe(true);
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press(i % 3 === 0 ? 'Shift+Tab' : 'Tab');
        expect(await focoNoDialogo(), `foco preso no modal (tecla ${i})`).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(page).toHaveURL(/\/admin\/migrados\/resgates$/);
      // Focus returns to the link that opened it.
      expect(
        await page.evaluate(() => document.activeElement?.closest('tr')?.textContent ?? ''),
      ).toContain('Carla Dias');
      // Voltar do navegador reabre o modal (o modal vive na URL).
      await page.goBack();
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Fechar', exact: true }).click();
      await expect(dialog).toHaveCount(0);

      // O link antigo /resgates/:id vira lista + modal.
      await page.goto('/admin/migrados/resgates/202');
      await expect(page).toHaveURL(/\/admin\/migrados\/resgates\?perfil=202$/);
      await expect(dialog.getByText('Bruna Costa')).toBeVisible();

      // Deep-link + registro (uma vez, no desktop) + correção, tudo no modal.
      await page.goto('/admin/migrados/resgates?perfil=202');
      await expect(dialog.getByText('Bruna Costa')).toBeVisible();
      await expect(dialog.getByText('CPF: 00000000002')).toBeVisible();
      await expect(page.getByText('Ver detalhes'), 'a lista continua atrás do modal').toHaveCount(
        4,
      );
      if (!registrou) {
        await page.getByRole('button', { name: 'Registrar transferência realizada' }).click();
        await expect(page.getByText('Este registro não envia dinheiro.')).toBeVisible();
        await page.getByLabel(/Valor transferido/).fill('86,34');
        await expect(page.getByText('O valor excede o saldo.')).toBeVisible();
        await page.getByLabel(/Valor transferido/).fill('50,00');
        await page.getByLabel('Data efetiva').fill('2026-12-01');
        await page.getByLabel(/Referência bancária/).fill('E2E-PIX-0001');
        await page.getByLabel('Motivo').fill('PIX manual após contato pela página de encerramento');
        await page.getByRole('button', { name: 'Revisar' }).click();
        await expect(page.getByText(/Nenhum dinheiro será enviado/)).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(`resgates-confirmar-${tag}.png`),
          fullPage: true,
        });
        await page.getByRole('button', { name: 'Confirmar' }).click();
        await expect(page.getByText('transferência registrada')).toBeVisible();
        await expect(page.getByText('por e2e-admin@e2e.local', { exact: false })).toBeVisible();

        await page.getByRole('button', { name: 'Corrigir registro' }).click();
        await page.getByLabel('Motivo da correção (obrigatório)').fill('Valor digitado errado');
        await page.getByLabel('Registrar o valor correto').check();
        await page.getByLabel('Valor correto (R$)').fill('40,00');
        await page.getByLabel('Referência bancária').fill('E2E-PIX-0001');
        page.once('dialog', (d) => d.accept());
        await page.getByRole('button', { name: 'Corrigir', exact: true }).click();
        await expect(page.getByText('reversão (correção)')).toBeVisible();
        await expect(page.getByText('corrigida depois')).toBeVisible();
        registrou = true;
      } else {
        // Mobile: registro no modal com a requisição presa em voo — voltar,
        // Esc e Tab não tiram o modal nem o resultado.
        await page.goto('/admin/migrados/resgates');
        await page
          .getByRole('row', { name: /Ana Silva/ })
          .getByRole('link', { name: 'Ver detalhes' })
          .click();
        await expect(dialog.getByText('Ana Silva')).toBeVisible();
        await dialog.getByRole('button', { name: 'Registrar transferência realizada' }).click();
        await page.getByLabel(/Valor transferido/).fill('30,00');
        await page.getByLabel('Data efetiva').fill('2026-12-01');
        await page.getByLabel(/Referência bancária/).fill('E2E-PIX-0375');
        await page.getByLabel('Motivo').fill('PIX manual registrado pelo celular');
        await page.getByRole('button', { name: 'Revisar' }).click();
        atrasarRegistro = true;
        await page.getByRole('button', { name: 'Confirmar' }).click();
        await expect(dialog.getByRole('button', { name: 'Fechar', exact: true })).toBeDisabled();
        // Leaving the document asks first; in-app back is undone.
        expect(
          await page.evaluate(() => {
            const e = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(e);
            return e.defaultPrevented;
          }),
        ).toBe(true);
        await page.goBack();
        await page.keyboard.press('Escape');
        for (let i = 0; i < 6; i++) {
          await page.keyboard.press('Tab');
          expect(await focoNoDialogo(), `foco preso com envio em voo (tecla ${i})`).toBe(true);
        }
        await expect(dialog).toBeVisible();
        await expect(page).toHaveURL(/\/admin\/migrados\/resgates\?perfil=201$/);
        await expect(dialog.getByText('transferência registrada')).toBeVisible({ timeout: 10_000 });
        atrasarRegistro = false;
        await expect(dialog.getByRole('button', { name: 'Fechar', exact: true })).toBeEnabled();
      }
      await page.screenshot({
        path: testInfo.outputPath(`resgates-detalhe-${tag}.png`),
        fullPage: true,
      });
      await semOverflow(page, `detalhe ${tag}`);
      expect(externas, 'nenhuma chamada de API para fora de localhost').toEqual([]);
      expect(erros).toEqual([]);
      await context.close();
    }

    const baixas = await sql<{ tipo: string; valor: string }>`
      SELECT tipo, valor_cents::text AS valor FROM legado_baixas ORDER BY criado_em, tipo
    `.execute(db);
    expect(baixas.rows.map((b) => [b.tipo, Number(b.valor)]).sort()).toEqual(
      [
        ['reversao', -5000],
        ['transferencia', 3000],
        ['transferencia', 4000],
        ['transferencia', 5000],
      ].sort(),
    );
  } finally {
    await db.destroy();
  }
});
