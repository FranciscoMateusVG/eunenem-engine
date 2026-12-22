/**
 * Exhaustive safety classification for every Playwright spec.
 *
 * Remote runs intentionally exercise a deployed instance instead of spawning
 * the local fake-provider servers. A spec classified as `money-movement` must
 * therefore be excluded unless the deliberate interactive override is valid.
 * Keeping the safe specs in this manifest too is load-bearing: adding a new
 * spec without classifying it makes the manifest regression fail instead of
 * silently creating an unguarded payment path.
 */
export const E2E_SPEC_SAFETY = [
  // Local-only suggestion submit/read fixtures; no payment or provider calls.
  { file: 'sugestoes.spec.ts', safety: 'non-payment' },
  // Isolated synthetic pending/rejected rows; no provider calls.
  { file: 'vcrxu-remover-presente.spec.ts', safety: 'non-payment' },
  {
    file: 'fub3k-cart-revalidation.spec.ts',
    safety: 'money-movement',
    capability: 'Creates fake PIX after server cart revalidation; isolated local runner only.',
  },
  // Seeds gifts (one with a synthetic sold item); edits/removes as the owner. No checkout.
  { file: '0vne4-owner-edit-pagina.spec.ts', safety: 'non-payment' },
  { file: '118sb-clickthrough-gate.spec.ts', safety: 'non-payment' },
  { file: '1z18g-member-permissions-ui.spec.ts', safety: 'non-payment' },
  // Read-only, anonymous: server HTML head + icon/manifest fetches.
  { file: '4nnys-seo-head.spec.ts', safety: 'non-payment' },
  {
    file: '4uvgf-admin-estorno.spec.ts',
    safety: 'money-movement',
    capability: 'Confirms a Stripe or Inter refund through admin.pagamentos.estornar.',
  },
  // Read-only admin screen (Despesas). Self-skips unless launched by the
  // 9bpre ephemeral-DB runner with this spec as argument.
  { file: '5qoz0-admin-despesas.spec.ts', safety: 'non-payment' },
  { file: '8bac7-postlogin-routing.spec.ts', safety: 'non-payment' },
  { file: '8bac7-welcome-optout.spec.ts', safety: 'non-payment' },
  { file: '8jcec-campanhas-multicampanha.spec.ts', safety: 'non-payment' },
  // Read-only admin journey. Self-skips unless launched by its ephemeral-DB
  // runner (e2e/support/9bpre-ephemeral-run.mjs), so it never seeds a shared
  // or remote database.
  { file: '9bpre-admin-receita.spec.ts', safety: 'non-payment' },
  // Read-only admin screens (Fluxo de caixa x resgates). Synthetic repasses
  // only; self-skips unless launched by the 9bpre ephemeral-DB runner.
  { file: '9nmdo-caixa-resgates.spec.ts', safety: 'non-payment' },
  {
    file: 'a4pqt-inter-pix-expiry.spec.ts',
    safety: 'money-movement',
    capability: 'Creates a PIX checkout and dispatches its reconciliation worker.',
  },
  {
    file: 'a4pqt-inter-pix-refund.spec.ts',
    safety: 'money-movement',
    capability: 'Creates, reconciles, and refunds PIX payments.',
  },
  { file: 'acr3t-switcher-mobile.spec.ts', safety: 'non-payment' },
  // Owner thanks a seeded giver; no-op email transport locally, never pays.
  { file: 'bqvb5-agradecer-presentes.spec.ts', safety: 'non-payment' },
  // Owner archives/unarchives a list; visitor only reads the public page.
  { file: 'bqvb5-arquivar-campanha.spec.ts', safety: 'non-payment' },
  // Owner adds a custom gift on a phone viewport; never pays.
  { file: 'bqvb5-personalizado-mobile.spec.ts', safety: 'non-payment' },
  // Guest page CTA + signup first touch; seeds a campaign, never pays.
  { file: 'i06qu-guest-cta.spec.ts', safety: 'non-payment' },
  // Deliberately safe: only denied anonymous/non-admin approval attempts with
  // an impossible id. Keeping this runnable remotely preserves the auth gate.
  { file: 'admin-authz-denial.spec.ts', safety: 'non-payment' },
  { file: 'admin-grouped-legacy.spec.ts', safety: 'non-payment' },
  { file: 'admin-pagamento-multi-item.spec.ts', safety: 'non-payment' },
  {
    file: 'admin-pix-med.spec.ts',
    safety: 'money-movement',
    capability: 'Registers and releases MED payout holds; local synthetic fixtures only.',
  },
  // Sharing is local-only (the spec self-skips remote targets); never moves money.
  { file: 'campanha-compartilhar.spec.ts', safety: 'non-payment' },
  { file: 'cross-user-denial.spec.ts', safety: 'non-payment' },
  { file: 'd3tlf-convidados-save-deadend.spec.ts', safety: 'non-payment' },
  // Convite PNG download (mobile share/download + desktop); never moves money.
  { file: 'fc1gz-convite-download-mobile.spec.ts', safety: 'non-payment' },
  { file: 'fblrt-fix-wave.spec.ts', safety: 'non-payment' },
  { file: 'g1wl4-islegacy-routing.spec.ts', safety: 'non-payment' },
  // Isolated ephemeral DB only; real auth with captured mail, no external send.
  { file: 'gil3l-public-seo.spec.ts', safety: 'non-payment' },
  // Resgates 1.0 admin: records a MANUAL payout note in Postgres only (no
  // provider, no money). Self-skips unless launched by the 9bpre ephemeral runner.
  { file: 'gjx7j-admin-resgates-legado.spec.ts', safety: 'non-payment' },
  { file: 'guvaw-signup-attribution.spec.ts', safety: 'non-payment' },
  { file: 'gf733-cart-no-persist-regression.spec.ts', safety: 'non-payment' },
  { file: 'gf733-onboarding-no-silent-loop-regression.spec.ts', safety: 'non-payment' },
  {
    file: 'gu7u6-cart-change-resets-checkout.spec.ts',
    safety: 'money-movement',
    capability: 'Creates PIX and card checkouts through pagina.iniciarPagamentoCarrinho.',
  },
  {
    file: 'kuw0o-pix-qr-checkout.spec.ts',
    safety: 'money-movement',
    capability: 'Creates and reconciles PIX checkouts through the payment composition root.',
  },
  {
    file: 'hdg7h-checkout-error.spec.ts',
    safety: 'money-movement',
    capability:
      'Local fake-provider checkout rejection probes; never run against a remote deployment.',
  },
  { file: 'llol4-isolation-gates.spec.ts', safety: 'non-payment' },
  { file: 'n06ca-invite-required-date.spec.ts', safety: 'non-payment' },
  { file: 'no4n5-login-entry.spec.ts', safety: 'non-payment' },
  { file: 'ohum1-personalizar-palette-only.spec.ts', safety: 'non-payment' },
  { file: 'whxzg-inline-edit.spec.ts', safety: 'non-payment' },
  { file: 'painel-adicionar-qty.spec.ts', safety: 'non-payment' },
  // Settings uses synthetic database fixtures and self-skips remote targets.
  { file: 'painel-configuracoes.spec.ts', safety: 'non-payment' },
  { file: 'painel-editar-mimo-qty-changed.spec.ts', safety: 'non-payment' },
  { file: 'painel-editar-mimo.spec.ts', safety: 'non-payment' },
  // Statistics is read-only; synthetic users are seeded only after the spec
  // verifies the isolated 9bpre runner's local database identity.
  { file: 'pxmdy-estatisticas.spec.ts', safety: 'non-payment' },
  // Read-only admin navigation between Estatísticas sub-sections.
  { file: 'lcug3-estatisticas-secoes.spec.ts', safety: 'non-payment' },
  // Read-only admin screen (Receita 1b). Self-skips unless launched by the
  // 9bpre ephemeral-DB runner with this spec as argument.
  { file: 'q4pfz-receita-1b.spec.ts', safety: 'non-payment' },
  { file: 'qp12y-passwordless-only-gate.spec.ts', safety: 'non-payment' },
  {
    file: 'r5y94-repasse-admin-flow.spec.ts',
    safety: 'money-movement',
    capability: 'Approves, retries, and manually settles real PIX payouts.',
  },
  { file: 'slug-isolation-gate.spec.ts', safety: 'non-payment' },
  {
    file: 'vigbl-segundo-resgate.spec.ts',
    safety: 'money-movement',
    capability: 'Requests owner payouts; local synthetic fixtures only.',
  },
  { file: 'visitor-gift-sorting.spec.ts', safety: 'non-payment' },
  {
    file: 'stripe-webhook-cartao.spec.ts',
    safety: 'money-movement',
    capability: 'Posts a signed card settlement webhook and advances payment state.',
  },
  {
    file: 'stripe-webhook-pix.spec.ts',
    safety: 'money-movement',
    capability: 'Posts a signed PIX settlement webhook and advances payment state.',
  },
  { file: 'taxas-e-prazos.spec.ts', safety: 'non-payment' },
  { file: 'tqp4t-postlogin-routing-gaps.spec.ts', safety: 'non-payment' },
  { file: 'tx50n-comprar-agora-modal-mobile.spec.ts', safety: 'non-payment' },
  { file: 'u38rz-nova-lista-create.spec.ts', safety: 'non-payment' },
  // Prévia da NFS-e (não clica em emitir; nada é enviado). Self-skips unless
  // launched by its ephemeral-DB runner (e2e/support/uj78j-nfse-ephemeral-run.mjs).
  { file: 'uj78j-admin-nota-fiscal.spec.ts', safety: 'non-payment' },
  {
    file: 'visitor-cart-checkout.spec.ts',
    safety: 'money-movement',
    capability: 'Creates an external checkout through pagina.iniciarPagamentoCarrinho.',
  },
  { file: 'visitor-esgotada.spec.ts', safety: 'non-payment' },
  {
    file: 'visitor-legacy-unsold-ids.spec.ts',
    safety: 'money-movement',
    capability:
      'Finalizes a cart; waitForRequest observes but does not abort the checkout mutation.',
  },
  // Deliberately safe: malformed checkout inputs assert validation rejection
  // before any provider call.
  { file: 'w7v66-mobile-gift-cards.spec.ts', safety: 'non-payment' },
  { file: 'w2-enforcement-gate.spec.ts', safety: 'non-payment' },
] as const satisfies readonly E2ESpecSafetyEntry[];

export type E2ESpecSafety = 'non-payment' | 'money-movement';

export interface E2ESpecSafetyEntry {
  readonly file: `${string}.spec.ts`;
  readonly safety: E2ESpecSafety;
  readonly capability?: string;
}

export const REMOTE_MONEY_MOVEMENT_SPECS = E2E_SPEC_SAFETY.filter(
  (entry) => entry.safety === 'money-movement',
);

export const REMOTE_MONEY_MOVEMENT_SPEC_GLOBS = REMOTE_MONEY_MOVEMENT_SPECS.map(
  (entry) => `**/${entry.file}`,
);

export const REMOTE_MONEY_MOVEMENT_OVERRIDE_ENV =
  'E2E_OPERATOR_ALLOW_REMOTE_MONEY_MOVEMENT' as const;
export const REMOTE_MONEY_MOVEMENT_OVERRIDE_ACK =
  'I_ACKNOWLEDGE_THIS_RUN_CAN_MOVE_REAL_MONEY' as const;

export interface MoneyMovementPolicyInput {
  readonly isRemote: boolean;
  readonly overrideValue?: string;
  readonly isCi: boolean;
  readonly stdinIsTty: boolean;
  readonly stdoutIsTty: boolean;
  readonly argv: readonly string[];
}

export interface MoneyMovementPolicy {
  readonly remoteMoneyMovementAllowed: boolean;
  readonly excludedSpecGlobs: readonly string[];
  readonly reason: 'local-fake-provider' | 'remote-blocked' | 'remote-interactive-override';
}

/**
 * Resolve the payment-spec policy before Playwright imports a test module.
 *
 * The override proves a deliberate interactive invocation, not the identity of
 * the human at the keyboard. That residual is explicit: a process running as
 * the same OS user can emulate a TTY. The defended failure modes are accidental
 * activation and normal CI/non-interactive automation.
 */
export function resolveMoneyMovementPolicy(input: MoneyMovementPolicyInput): MoneyMovementPolicy {
  const hasOverride = input.overrideValue !== undefined && input.overrideValue.length > 0;

  if (!input.isRemote) {
    if (hasOverride) {
      throw new Error(
        `${REMOTE_MONEY_MOVEMENT_OVERRIDE_ENV} must be unset for local fake-provider runs.`,
      );
    }
    return {
      remoteMoneyMovementAllowed: true,
      excludedSpecGlobs: [],
      reason: 'local-fake-provider',
    };
  }

  if (!hasOverride) {
    const directlySelected = REMOTE_MONEY_MOVEMENT_SPECS.filter((entry) =>
      input.argv.some((argument) => argument.includes(entry.file)),
    );
    if (directlySelected.length > 0) {
      throw new Error(
        `Direct remote selection of money-movement specs is blocked before collection: ${directlySelected.map((entry) => entry.file).join(', ')}`,
      );
    }
    if (input.argv.includes('--pass-with-no-tests')) {
      throw new Error(
        '--pass-with-no-tests is forbidden on guarded remote runs because it can hide a blocked direct selection.',
      );
    }
    return {
      remoteMoneyMovementAllowed: false,
      excludedSpecGlobs: REMOTE_MONEY_MOVEMENT_SPEC_GLOBS,
      reason: 'remote-blocked',
    };
  }

  if (input.overrideValue !== REMOTE_MONEY_MOVEMENT_OVERRIDE_ACK) {
    throw new Error(
      `${REMOTE_MONEY_MOVEMENT_OVERRIDE_ENV} was set, but its acknowledgement is invalid.`,
    );
  }
  if (input.isCi) {
    throw new Error(`${REMOTE_MONEY_MOVEMENT_OVERRIDE_ENV} is forbidden in CI.`);
  }
  if (!input.stdinIsTty || !input.stdoutIsTty) {
    throw new Error(
      `${REMOTE_MONEY_MOVEMENT_OVERRIDE_ENV} requires an interactive stdin and stdout TTY.`,
    );
  }

  return {
    remoteMoneyMovementAllowed: true,
    excludedSpecGlobs: [],
    reason: 'remote-interactive-override',
  };
}

export function logMoneyMovementPolicy(policy: MoneyMovementPolicy): void {
  if (policy.reason === 'remote-blocked') {
    const files = REMOTE_MONEY_MOVEMENT_SPECS.map((entry) => entry.file).join(', ');
    console.log(
      `[e2e-safety] remote money-movement blocked; excluded ${REMOTE_MONEY_MOVEMENT_SPECS.length} specs: ${files}`,
    );
    return;
  }

  if (policy.reason === 'remote-interactive-override') {
    console.warn(
      '[e2e-safety] DANGER: interactive remote money-movement override accepted; tests may move real money.',
    );
    return;
  }

  console.log('[e2e-safety] local fake-provider run; money-movement specs enabled.');
}
