/**
 * aperture-fc1gz — downloading the convite on a phone.
 *
 * Report (Thacy, 09/12): on mobile Chrome AND Safari, "baixar" showed
 * "baixando" and nothing was saved; desktop worked. Below 640px the painel
 * dispatches to MobileConviteBody, whose fullscreen preview modal "baixar ↓"
 * was still a mock toast ("baixando convite ♡ (mock)") — no PNG was ever
 * generated. Desktop uses downloadConvitePng and was unaffected.
 *
 * The phone path must actually hand the user a PNG:
 *   - where the Web Share API accepts files (iOS Safari, Android Chrome), via
 *     navigator.share({ files: [png] }) — the only way iOS saves to Photos;
 *   - otherwise via an <a download> blob link (a real browser download).
 *
 * The PNG must also carry the template background: on WebKit, html-to-image
 * inlining every page font (~10MB SVG) made the watercolor silently vanish.
 * The size floor below catches a background-less render (~40KB vs ~400KB+).
 * CI runs Chromium; this spec also runs under WebKit (iPhone 13) locally.
 *
 * navigator.share is stubbed at the browser boundary (headless browsers have
 * no share sheet); the PNG itself is rendered by the real page code.
 */
import { readFile } from 'node:fs/promises';
import type { Download, Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

const IPHONE = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
} as const;

const PNG_SIGNATURE = '89504e470d0a1a0a';
/** A story PNG with a watercolor template is ~400KB+; without it ~40KB. */
const MIN_PNG_WITH_BACKGROUND = 150_000;
const FILENAME = /^convite(-[a-z0-9-]+)?\.png$/;

async function expectPngWithBackground(download: Download): Promise<void> {
  expect(download.suggestedFilename()).toMatch(FILENAME);
  const bytes = await readFile(await download.path());
  expect(bytes.subarray(0, 8).toString('hex')).toBe(PNG_SIGNATURE);
  expect(bytes.length).toBeGreaterThan(MIN_PNG_WITH_BACKGROUND);
}

async function openMobilePreview(page: Page, slug: string): Promise<void> {
  await page.goto(`/painel/${slug}/convite`);
  // A watercolor template, so the PNG has a background to lose.
  await page.locator('[aria-label^="template "]').nth(2).click();
  await page.getByRole('button', { name: 'abrir prévia em tela cheia' }).click();
  await expect(page.getByRole('dialog', { name: 'prévia do convite' })).toBeVisible();
}

test.describe('fc1gz — phone', () => {
  test.use(IPHONE);

  test('no Web Share: "baixar" triggers a real PNG download', async ({
    authenticatedPage: page,
    seededData,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
      Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
    });
    await openMobilePreview(page, seededData.slug);

    const downloadPromise = page.waitForEvent('download', { timeout: 15_000 });
    await page.getByRole('button', { name: /baixar/ }).click();

    await expectPngWithBackground(await downloadPromise);
  });

  test('Web Share with files: "baixar" shares the PNG file', async ({
    authenticatedPage: page,
    seededData,
  }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __shared?: { name: string; type: string; size: number }[] };
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        value: (data?: ShareData) => Boolean(data?.files?.length),
      });
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data?: ShareData) => {
          w.__shared = (data?.files ?? []).map((f) => ({
            name: f.name,
            type: f.type,
            size: f.size,
          }));
        },
      });
    });
    await openMobilePreview(page, seededData.slug);

    await page.getByRole('button', { name: /baixar/ }).click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __shared?: unknown }).__shared), {
        timeout: 15_000,
      })
      .toEqual([
        {
          name: expect.stringMatching(FILENAME),
          type: 'image/png',
          size: expect.any(Number),
        },
      ]);
    const shared = await page.evaluate(
      () => (window as unknown as { __shared: { size: number }[] }).__shared,
    );
    expect(shared[0]?.size).toBeGreaterThan(MIN_PNG_WITH_BACKGROUND);
  });
});

test.describe('fc1gz — desktop (no regression)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('step "pronto" downloads the PNG', async ({ authenticatedPage: page, seededData }) => {
    await page.goto(`/painel/${seededData.slug}/convite`);
    await expect(page.locator('.cv-wiz-step-title')).toHaveText('fundo do convite');
    await page.locator('[aria-label^="template "]').nth(2).click();

    const next = page.getByRole('button', { name: 'próximo passo' });
    await next.click(); // fundo → tipo
    await next.click(); // tipo → quem
    await page.getByPlaceholder('Maria Helena').fill('Aurora');
    await page.getByPlaceholder('Mariana & Tiago').fill('Ana & João');
    await next.click(); // quem → quando
    await page.locator('#cv-date').fill('2027-03-20');
    await page.locator('#cv-time').fill('15:30');
    await next.click(); // quando → visual
    await next.click(); // visual → pronto

    const downloadPromise = page.waitForEvent('download', { timeout: 15_000 });
    await page.getByRole('button', { name: /baixar formato story/ }).click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toBe('convite-aurora.png');
    await expectPngWithBackground(download);
  });
});
