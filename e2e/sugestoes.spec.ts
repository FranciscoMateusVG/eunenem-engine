import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures.js';
import { classifyTarget } from './target-classifier.js';

test.skip(!classifyTarget(process.env.E2E_BASE_URL).isLocal, 'Suggestion fixtures are local-only.');

test('visitor sees sign-in requirement from the footer', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Enviar sugestão', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Caixinha de sugestões' });
  await expect(dialog.getByText('Entre na sua conta', { exact: false })).toBeVisible();
  await expect(dialog.getByLabel('Sua sugestão')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Fechar sugestões' }).click();
  await expect(dialog).not.toBeVisible();
});

test('mobile suggestion → admin reads and marks it read', async ({
  authenticatedPage: page,
  seededData,
  adminAuthenticatedPage: admin,
}) => {
  const texto = `Sugestão de teste ${randomUUID()}`;
  await page.setViewportSize({ width: 390, height: 844 });
  // Public page shares the footer; a signed-in account can submit here too.
  const contexto = `/pagina/${seededData.slug}/c/${seededData.idCampanha}`;
  await page.goto(contexto);
  await page.getByRole('button', { name: 'Enviar sugestão', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Caixinha de sugestões' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Enviar sugestão', exact: true })).toBeDisabled();
  await dialog.getByLabel('Sua sugestão').fill(texto);
  await dialog.getByRole('button', { name: 'Enviar sugestão', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('Sua sugestão foi enviada');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.reload();

  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.goto('/admin/sugestoes');
  const item = admin.getByRole('listitem').filter({ hasText: texto });
  await expect(item).toContainText(seededData.email);
  await expect(item).toContainText(contexto);
  await expect(item).toContainText('Nova');
  await item.getByRole('button', { name: 'Marcar como lida' }).click();
  await expect(item).toContainText('Lida');
  await admin.reload();
  await expect(admin.getByRole('listitem').filter({ hasText: texto })).toContainText('Lida');
});
