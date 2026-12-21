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
