import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { SuggestionButton } from '../../../apps/eunenem-server/pages/components/eunenem/SuggestionButton.js';

const appRequire = createRequire(
  new URL('../../../apps/eunenem-server/package.json', import.meta.url),
);
const { createElement } = appRequire('react');
const { renderToStaticMarkup } = appRequire('react-dom/server');

describe('suggestion entry point', () => {
  it('renders without auth/query providers and does not inject closed form copy', () => {
    const html = renderToStaticMarkup(createElement(SuggestionButton));
    expect(html).toContain('Enviar sugestão');
    expect(html).not.toContain('dados bancários');
    expect(html).not.toContain('<textarea');
  });
});

describe('painel "Sua página & Conta" suggestion row', () => {
  it('sits right after "fale com a gente" with the suggestion copy', async () => {
    const { buildPainelMenu, PAINEL_DEMO } = await import(
      '../../../apps/eunenem-server/pages/lib/mocks/painelDemo.js'
    );
    const conta = buildPainelMenu(PAINEL_DEMO).find((g) => g.id === 'conta');
    const ids = conta?.items.map((i) => i.id) ?? [];
    expect(ids.slice(-2)).toEqual(['suporte', 'sugestao']);
    expect(conta?.items.at(-1)).toMatchObject({
      label: 'enviar sugestão',
      sub: 'Conte o que você gostaria de ver no EuNeném',
      icon: 'lightbulb',
    });
  });

  it('is not part of the painel topbar any more', () => {
    const topbar = readFileSync(
      new URL(
        '../../../apps/eunenem-server/pages/components/eunenem/painel/PainelTopbar.tsx',
        import.meta.url,
      ),
      'utf8',
    );
    expect(topbar).not.toContain('SuggestionButton');
  });
});

describe('/campanhas suggestion entry', () => {
  // /campanhas has no footer and the painel topbar dropped the button
  // (PR #332), so the page must carry its own entry to the shared modal.
  it('renders the shared SuggestionButton in the campaigns list', () => {
    const page = readFileSync(
      new URL('../../../apps/eunenem-server/pages/CampanhasPage.tsx', import.meta.url),
      'utf8',
    );
    expect(page).toMatch(
      /import \{ SuggestionButton \} from '\.\/components\/eunenem\/SuggestionButton\.js'/,
    );
    expect(page).toMatch(/data-testid="campanhas-sugestao"[\s\S]*?<SuggestionButton\b/);
  });
});
