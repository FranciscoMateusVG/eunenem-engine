import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createDatabase } from '../src/adapters/database.js';
import { expect, test } from './fixtures.js';
import { classifyTarget } from './target-classifier.js';

test.skip(!classifyTarget(process.env.E2E_BASE_URL).isLocal, 'Suggestion fixtures are local-only.');

test('visitor sees sign-in requirement from the footer', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Críticas e sugestões', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Críticas e Sugestões' });
  await expect(dialog.getByText('Entre na sua conta', { exact: false })).toBeVisible();
  await expect(dialog.getByLabel('Sua mensagem para a EuNeném')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Fechar críticas e sugestões' }).click();
  await expect(dialog).not.toBeVisible();
});

test('mobile suggestion → admin reads and marks it read', async ({
  authenticatedPage: page,
  seededData,
  adminAuthenticatedPage: admin,
}) => {
  const texto = `Sugestão de teste ${randomUUID()}`;
  await page.setViewportSize({ width: 390, height: 844 });
  const db = createDatabase(
    process.env.E2E_DATABASE_URL ??
      process.env.DATABASE_URL ??
      'postgresql://frame:frame@localhost:54320/frame',
  );
  try {
    await sql`UPDATE usuarios SET onboarding_concluido_em=now(), tutorial_completado_em=now() WHERE id=${seededData.session.userId}`.execute(
      db,
    );
  } finally {
    await db.destroy();
  }
  // The painel entry lives in the "Sua página & Conta" card (not the topbar)
  // and stays usable on a narrow screen.
  const contexto = `/painel/${seededData.slug}`;
  await page.goto(contexto);
  await expect(
    page.locator('header.painel-topbar').getByRole('button', { name: 'Críticas e sugestões' }),
  ).toHaveCount(0);
  const row = page
    .locator('#painel-group-conta')
    .getByRole('button', { name: /críticas e sugestões/i });
  await expect(row).toContainText('Conte para a equipe da EuNeném o que melhorar');
  await row.click();
  const dialog = page.getByRole('dialog', { name: 'Críticas e Sugestões' });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Enviar para a EuNeném', exact: true }),
  ).toBeDisabled();
  await expect(dialog).toContainText('Seus convidados não veem esta mensagem.');
  await dialog.getByLabel('Sua mensagem para a EuNeném').fill(texto);
  await dialog.getByRole('button', { name: 'Enviar para a EuNeném', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText(
    'Obrigada! Sua mensagem foi enviada para a equipe da EuNeném.',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.reload();

  // /campanhas has no footer and the topbar no longer carries the button, so
  // the campaigns list closes with its own entry to the same modal (390px).
  await page.goto('/campanhas');
  await expect(
    page.locator('header.painel-topbar').getByRole('button', { name: 'Críticas e sugestões' }),
  ).toHaveCount(0);
  const entrada = page.getByTestId('campanhas-sugestao');
  await expect(entrada).toContainText('tem uma crítica ou ideia para a EuNeném?');
  await entrada.getByRole('button', { name: 'Críticas e sugestões', exact: true }).click();
  const dialogCampanhas = page.getByRole('dialog', { name: 'Críticas e Sugestões' });
  await expect(dialogCampanhas).toBeVisible();
  await expect(dialogCampanhas.getByLabel('Sua mensagem para a EuNeném')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await dialogCampanhas.getByRole('button', { name: 'Fechar críticas e sugestões' }).click();
  await expect(dialogCampanhas).not.toBeVisible();

  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.goto('/admin/sugestoes');
  await expect(admin.getByRole('heading', { name: 'Críticas e Sugestões' })).toBeVisible();
  const item = admin.getByRole('listitem').filter({ hasText: texto });
  await expect(item).toContainText(seededData.email);
  await expect(item).toContainText(contexto);
  await expect(item).toContainText('Nova');
  await item.getByRole('button', { name: 'Marcar como lida' }).click();
  await expect(item).toContainText('Lida');
  await admin.reload();
  await expect(admin.getByRole('listitem').filter({ hasText: texto })).toContainText('Lida');
});
