/**
 * aperture-vigbl — a dona da lista pede um novo resgate do saldo novo enquanto
 * o anterior ainda aguarda aprovação; um pedido repetido recebe uma explicação.
 */
import { sql } from 'kysely';
import { CAMPANHAS_WELCOME_STORAGE_KEY } from '../apps/eunenem-server/pages/lib/campanhas.js';
import { expect, test } from './fixtures.js';
import { browserCookieFor, mintMagicLinkSession } from './magic-link-auth.js';
import { openSeedDb, seedCampanhaOwner, seedPresenteDisponivel } from './repasse-seed.js';

test('novo resgate com outro pendente; pedido repetido explica e atualiza o saldo', async ({
  browser,
  baseURL,
  adminAuthenticatedPage: admin,
}) => {
  test.setTimeout(60_000);
  const db = openSeedDb();
  const context = await browser.newContext({ baseURL });
  try {
    const owner = await seedCampanhaOwner(db, 'e2e-outcome-pago@fake.eunenem.test');
    await sql`
      UPDATE recebedores SET endereco_cep = '30130010', endereco_logradouro = 'Rua Um',
        endereco_numero = '10', endereco_bairro = 'Centro', endereco_cidade = 'Belo Horizonte',
        endereco_uf = 'MG', endereco_codigo_municipio_ibge = '3106200'
      WHERE id = ${owner.idRecebedor}
    `.execute(db);
    await sql`
      UPDATE usuarios SET onboarding_concluido_em = now() WHERE email = ${owner.email}
    `.execute(db);
    await seedPresenteDisponivel(db, { idCampanha: owner.idCampanha, amountCents: 5000 });

    const session = await mintMagicLinkSession(db, {
      email: owner.email,
      name: 'E2e Resgate',
      baseURL,
    });
    await context.addCookies([browserCookieFor(session, baseURL)]);
    await context.addInitScript(
      ([key]) => window.localStorage.setItem(key as string, '1'),
      [CAMPANHAS_WELCOME_STORAGE_KEY],
    );

    const url = `/painel/${owner.slug}/c/${owner.idCampanha}/presentes`;
    const abrir = async () => {
      const page = await context.newPage();
      await page.goto(url);
      return {
        page,
        saldo: page.locator('.ex-sm-main'),
        cta: page.getByRole('button', { name: 'solicitar transferência' }),
        modal: page.getByRole('dialog', { name: 'Solicitar transferência' }),
      };
    };

    // Duas abas com o mesmo saldo na tela.
    const aba = await abrir();
    const abaVelha = await abrir();
    await expect(aba.saldo).toHaveText(/50,00/);
    await expect(abaVelha.saldo).toHaveText(/50,00/);
    await abaVelha.cta.click();

    // Pedido A: a tela já mostra o saldo zerado, sem recarregar.
    await aba.cta.click();
    await aba.modal.getByRole('button', { name: 'confirmar transferência' }).click();
    await expect(aba.modal).toBeHidden();
    await expect(aba.saldo).toHaveText(/0,00/);
    await expect(aba.cta).toBeDisabled();

    // Pedido repetido na aba velha: explica e atualiza o saldo.
    await abaVelha.modal.getByRole('button', { name: 'confirmar transferência' }).click();
    await expect(abaVelha.modal.getByRole('alert')).toContainText(
      'não há saldo novo para transferir',
    );
    await expect(abaVelha.saldo).not.toHaveText(/50,00/);
    await abaVelha.page.screenshot({ path: test.info().outputPath('pedido-repetido.png') });

    // Presente novo + pedido B com A ainda pendente.
    await seedPresenteDisponivel(db, { idCampanha: owner.idCampanha, amountCents: 1500 });
    await aba.page.reload();
    await expect(aba.saldo).toHaveText(/15,00/);
    await aba.cta.click();
    await aba.modal.getByRole('button', { name: 'confirmar transferência' }).click();
    await expect(aba.modal).toBeHidden();

    // Extrato: as duas solicitações, cada uma com o seu valor.
    await aba.page.getByRole('button', { name: 'Ver detalhes dos resgates' }).click();
    const lista = aba.page.getByRole('dialog', {
      name: 'Detalhes das solicitações e transferências',
    });
    const linhas = lista.locator('.ex-resg-row');
    await expect(linhas).toHaveCount(2);
    await expect(linhas.filter({ hasText: '15,00' })).toContainText('aguardando aprovação');
    await expect(linhas.filter({ hasText: '50,00' })).toContainText('aguardando aprovação');
    await aba.page.screenshot({ path: test.info().outputPath('extrato-dois-pedidos.png') });

    // Fila do admin: duas linhas da mesma lista, com data e hora do pedido.
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM repasses_recebedor WHERE id_campanha = ${owner.idCampanha}
    `.execute(db);
    expect(rows).toHaveLength(2);
    await admin.goto('/admin/repasses');
    for (const { id } of rows) {
      const linha = admin.getByRole('row').filter({
        has: admin.locator(`a[href="/admin/repasses/${id}"]`),
      });
      await expect(linha).toContainText(/\d{2}\/\d{2}\/\d{4},? \d{2}:\d{2}/);
      await expect(linha).toContainText(/(50|15),00/);
    }
    await admin.screenshot({ path: test.info().outputPath('fila-admin.png') });
  } finally {
    await context.close();
    await db.destroy();
  }
});
