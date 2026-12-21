import { loadAnalyticsCheckout, loadAnalyticsPriceBands, loadAnalyticsEmailCoverage } from '../admin-analytics-extras.js';
import { loadAnalyticsFinanceiro } from '../admin-analytics-finance.js';
import { loadAnalyticsListas } from '../admin-analytics-lists.js';
import { loadAnalyticsSaude } from '../admin-analytics-health.js';
import { loadAnalyticsFunil, loadAnalyticsVendas } from '../admin-analytics.js';
import { FinanceiroContestacaoMedError } from "../../../../src/errors/pagamentos/financeiro/contestacao-med.error.js";
import { ContestacaoInvalidaError, registrarContestacao, resolverContestacao, listarContestacoes } from "../admin-pix-contestacoes.js";
import { loadEstatisticas } from '../admin-estatisticas.js';
import {
  corrigirRegistro,
  detalharResgate,
  listarResgates,
  registrarTransferencia,
  ResgateLegadoConflitoError,
  ResgateLegadoInvalidoError,
  ResgateLegadoNaoEncontradoError,
  STATUS_RESGATE_LEGADO,
} from '../legado-resgates/admin.js';
import { loadReceitaComLucro } from "../admin-lucro.js";
import { consultarRecuperacaoRepasse, recuperarRepasse, RecoveryInputSchema } from '../../../../src/use-cases/pagamentos/financeiro/consultar-recuperacao-repasse.js';
import { CampanhaCompartilhamentoPostgres, EmailJaMembroCampanhaError } from '../../../../src/adapters/arrecadacao/campanha-compartilhamento.postgres.js';
/**
 * Admin tRPC router (rsidz.2 + tinly + rsidz.3).
 *
 * The data layer for the operator's DDD-trace drill-down. v1 is read-only.
 *
 *   W1 (rsidz.2): `searchUsers`, `findUsuarioByConta`
 *   tinly:        nested `usuarios.listPaginated` (browse-as-default table)
 *   W2 (rsidz.3): nested `campanhas` sub-router —
 *                 `listByUsuario`, `listByContribuinte`, `findById`
 *                 (contribuicoes lookups are W3 territory — rsidz.4)
 *
 * The entire `admin.*` surface is protected by `adminProcedure`: callers need
 * a valid session and an email present in `ADMIN_ALLOWED_EMAILS`. The gate is
 * server-side; client redirects are presentation only.
 *
 * Tenant scope is hardcoded to `ID_PLATAFORMA_EUNENEM`. Multi-tenancy is
 * deferred; for v1 every admin query is implicitly scoped to eunenem.
 *
 * Procedures intentionally project the engine aggregates down to flat
 * result shapes with just the fields the UI needs. We don't leak the full
 * aggregate over the wire — that's both a footprint and a discipline win:
 * the wire contract is decoupled from the domain model.
 */
import { randomUUID } from "node:crypto";
import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Campanha } from "../../../../src/domain/arrecadacao/entities/campanha.js";
import type { Contribuicao } from "../../../../src/domain/arrecadacao/entities/contribuicao.js";
import type { Recebedor } from "../../../../src/domain/arrecadacao/entities/recebedor.js";
import type {
  IdCampanha,
  IdConta,
  IdContribuicao,
} from "../../../../src/domain/arrecadacao/value-objects/ids.js";
import type { LancamentoFinanceiro } from "../../../../src/domain/pagamentos/financeiro/entities/lancamento-financeiro.js";
import type { IdPagamentoReferencia } from "../../../../src/domain/pagamentos/financeiro/value-objects/ids.js";
import type { Pagamento } from "../../../../src/domain/pagamentos/entities/pagamento.js";
import type { IdContribuicaoPagamento } from "../../../../src/domain/pagamentos/value-objects/ids.js";
import {
  aprovarRepasseRecebedor,
  cancelarRepasseRecebedor,
  type CatalogoAuditJsonObject,
  CONCILIACAO_EXTRATO_LOTE_MAX,
  conciliarPagamentosPixComExtrato,
  CatalogoConflictError,
  CatalogoInitialCampaignDefaultInvalidError,
  estornarPagamento,
  FinanceiroInputInvalidoError,
  FinanceiroRepasseNaoEncontradoError,
  FinanceiroRepasseReenvioInelegivelError,
  FinanceiroRepasseStatusInvalidoError,
  ID_PLATAFORMA_EUNENEM,
  InitialCampaignGiftTemplateInvalidError,
  MAX_CATALOGO_IMAGEM_SIZE_BYTES,
  PagamentoEstornoLancamentoJaTransferidoError,
  PagamentoEstornoPixNaoConcluidoError,
  PagamentoEstornoPixVinculoInvalidoError,
  PagamentoEstornoRecusadoPeloProvedorError,
  PagamentoEstornoStripeOutcomeDesconhecidoError,
  PagamentoEstornoStripeVinculoInvalidoError,
  PagamentoNaoEncontradoError,
  PagamentoTransicaoStatusInvalidaError,
  prepareInitialCampaignTemplateItems,
  resolverManualPagoRepasse,
  retentarTransferenciaRepasse,
  reenviarRepasseContaPeloInter,
  consultarCandidatosReenvio,
  ValorUnitarioPresenteWriteSchema,
} from "../../../../src/index.js";
import type {
  CatalogoCategoria,
  CatalogoLista,
  CatalogoProduto,
} from "../../../../src/adapters/catalogo/repository.js";
import type { TrpcContext } from "./context.js";
import { isEmailAdmin } from "../auth/admin-allowlist.js";
import {
  resolverUsuarioAutenticado,
  SessaoNaoAutenticadaError,
} from "./session-resolver.js";
import {
  isCatalogImageUrlReadable,
  isCatalogImageUrlWritable,
} from "../lib/security/catalog-image-url.js";
import { enforceRateLimit } from "./rate-limit.js";
import { loadCampaignAdministrators } from "../admin-campaign-administrators.js";
import {
  InvalidReceitaPeriodoError,
  loadReceitaDashboard,
  RECEITA_CAMPANHAS_LIMIT,
} from "../admin-receita.js";
import {
  GRANULARIDADES,
  isLocalDate,
  localDateInSaoPaulo,
} from "../../pages/lib/receitaPeriodo.js";
import {
  type CoberturaDespesas,
  DespesasMesFuturo,
  loadDespesasDoMes,
  loadDespesasPainel,
} from "../admin-despesas.js";
import type { Database } from "../../../../src/adapters/database.js";
import {
  InvalidCaixaPeriodoError,
  listarResgatesEfetuados,
  loadCaixaPainel,
  type ResgateEfetuado,
} from "../admin-caixa.js";
import { caixaParaCsv, nomeArquivoCaixa } from "../../pages/lib/caixaCsv.js";
import { CAIXA_GRANULARIDADES } from "../../pages/lib/caixaPeriodo.js";
import {
  alterarValorDespesaManual,
  corrigirMesDespesaManual,
  criarDespesaManual,
  excluirDespesaManual,
  DespesaManualInvalida,
  DespesaManualJaEncerrada,
  DespesaManualNaoEncontrada,
  encerrarDespesaManual,
  listarDespesasManuais,
} from "../admin-despesas-manuais.js";
import { pisoDaCompetencia } from "../nfse/plano-emissao.js";
import { carregarPreviaMensal, MesFuturoError } from "../nfse/previa-mensal.js";
import { listarCadastrosIncompletos } from "../nfse/pendencias-cadastro.js";
import {
  cancelarEmissao,
  carregarPlanoEmissao,
  consultarEmissao,
  EmissaoBloqueadaError,
  type EmissaoNfse,
  EmissaoNaoEncontradaError,
  emitirCompetencia,
  listarEmissaoPorId,
  listarEmissoes,
  OperacaoInvalidaError,
  PlanoMudouError,
  pacoteDaCompetencia,
  xmlDaEmissao,
} from "../nfse/emissao.js";
import {
  AdminPaymentAdministratorsSchema,
  AdminPaymentEvidenceSchema,
  AdminUnmatchedPaymentEvidenceSchema,
  InvalidPaymentEvidenceCursorError,
  InvalidPaymentEvidenceFilterError,
  listAdminPaymentEvidence,
  PaymentEvidenceCampaignQuerySchema,
  PaymentEvidenceExactReferenceSchema,
  PaymentEvidencePayerQuerySchema,
  PaymentEvidenceProviderFilterSchema,
  PaymentEvidenceReferenceResolutionSchema,
  PaymentEvidenceStatusFilterSchema,
  toAdministratorsWire,
} from "../admin-payment-evidence.js";
import {
  AdminCampaignQuerySchema,
  AdminUserQuerySchema,
  InvalidAdminSearchFilterError,
  InvalidAdminUserCursorError,
  listAdminUsers,
  searchAdminUsers,
} from "../admin-user-search.js";
import {
  AdminLegacyUserQuerySchema,
  AdminLegacyUserStatusSchema,
  InvalidAdminLegacyUserCursorError,
  InvalidAdminLegacyUserQueryError,
  listAdminLegacyUsers,
} from "../admin-legacy-users.js";
import { LEGACY_USERS_SEED } from "../../lib/legacy-users.js";
import {
  BucketAdminSchema,
  InvalidAdminUserLancamentosCursorError,
  InvalidAdminUserRepassesCursorError,
  listAdminUserRepasses,
  loadAdminUserFinanceiroSnapshot,
  paginateLancamentosAdmin,
} from "../admin-user-financeiro.js";
import {
  agregarTotaisAdmin,
  TOTAIS_ADMIN_ZERO,
  type TotaisAdmin,
} from "../extrato/classificador-admin.js";
import {
  MovimentoRepasseEstadoSchema,
  projectRepasseEstado,
} from "../extrato/projecao-estados.js";

const t = initTRPC.context<TrpcContext>().create();

/**
 * Admin authz gate (aperture-4n222) — THE server-side security boundary for the
 * entire `admin.*` surface. Applied to EVERY procedure via `adminProcedure`
 * below (incl. the bulk PII readers, the legacy `financeiro` duplicate, and the
 * money-moving `repasses.aprovar` mutation) so there is no per-proc bypass.
 *
 * Two fail-closed checks, in order:
 *   1. AUTHENTICATION — resolve the caller's session via the shared central
 *      resolver (handles the prod `__Secure-` signed cookie + OAuth-orphan
 *      self-heal). No valid session → 401 UNAUTHORIZED. Only
 *      `SessaoNaoAutenticadaError` maps to 401; any other (unexpected) error
 *      propagates as 500 rather than being masked as "not logged in".
 *   2. AUTHORIZATION — the authenticated email must be in the
 *      `ADMIN_ALLOWED_EMAILS` allowlist (normalized compare, same Set the
 *      `auth.me` `isAdmin` flag reads). Not allowlisted → 403 FORBIDDEN.
 *
 * Client-side gating (Vance's frontend redirect) is UX only; this is the gate
 * that actually protects the data.
 */
const adminMiddleware = t.middleware(async ({ ctx, next }) => {
  const { deps, headers } = ctx;

  let adminUsuario;
  try {
    const { usuario } = await resolverUsuarioAutenticado(deps, headers);
    adminUsuario = usuario;
  } catch (err) {
    if (err instanceof SessaoNaoAutenticadaError) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Autenticação necessária.",
      });
    }
    throw err;
  }

  if (
    adminUsuario.idPlataforma !== ID_PLATAFORMA_EUNENEM ||
    !isEmailAdmin(deps.adminAllowedEmails, adminUsuario.email)
  ) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Acesso restrito." });
  }

  return next({ ctx: { ...ctx, adminUsuario } });
});

/** Base procedure for the admin router — gated by `adminMiddleware`. */
const adminProcedure = t.procedure.use(adminMiddleware);

/** Wire shape — kept narrow so we never leak the full Usuario aggregate. */
const UsuarioMatchSchema = z.object({
  idConta: z.string(),
  email: z.string(),
  nomeExibicao: z.string(),
});
export type UsuarioMatch = z.infer<typeof UsuarioMatchSchema>;

/* ─────────────────────────────────────────────────────────────────────────
 * usuarios.listPaginated — browse-as-default users table (aperture-tinly).
 *
 * The stored-only query keeps the existing lean DTO while adding independent
 * campaign-link/title filtering. Platform scope is applied before matching,
 * count and cursor pagination.
 * ────────────────────────────────────────────────────────────────────── */

const UsuarioAdminDTOSchema = z.object({
  id: z.string(),
  idConta: z.string(),
  email: z.string(),
  nomeExibicao: z.string(),
  slug: z.string(),
  criadoEm: z.string(),
});
export type UsuarioAdminDTO = z.infer<typeof UsuarioAdminDTOSchema>;

const SortBySchema = z.enum(["criadoEm", "email", "nomeExibicao"]);
const SortDirSchema = z.enum(["asc", "desc"]);

const ListPaginatedInputSchema = z.object({
  cursor: z.string().nullable(),
  limit: z.number().int().min(1).max(100),
  sortBy: SortBySchema,
  sortDir: SortDirSchema,
  emailPrefix: z.string().max(120).optional(),
  campaignQuery: AdminCampaignQuerySchema.optional(),
});

const ListPaginatedOutputSchema = z.object({
  usuarios: z.array(UsuarioAdminDTOSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().min(0),
});

const LegacyUserItemSchema = z.object({
  email: z.string(),
  nomeExibicao: z.string().nullable(),
  idConta: z.string().nullable(),
  legacyCampaignCount: z.number().int().positive(),
  status: AdminLegacyUserStatusSchema,
  evidencedAt: z.string().datetime().nullable(),
});

const LegacyUsersPageSchema = z.object({
  items: z.array(LegacyUserItemSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().nonnegative(),
  counts: z.object({
    somente_legado: z.number().int().nonnegative(),
    conta_2_0: z.number().int().nonnegative(),
    perfil_2_0: z.number().int().nonnegative(),
    evidencia_inconsistente: z.number().int().nonnegative(),
  }),
});

const LEGADO_RESGATES_BUSCA_SEGURA = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/u;

const legacyUsersRouter = t.router({
  listPaginated: adminProcedure
    .input(
      z.object({
        query: AdminLegacyUserQuerySchema.optional(),
        cursor: z.string().max(1024).nullable(),
        limit: z.number().int().min(1).max(100),
      }),
    )
    .output(LegacyUsersPageSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await listAdminLegacyUsers(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          entries: LEGACY_USERS_SEED,
          query: input.query,
          cursor: input.cursor,
          limit: input.limit,
          cursorSecret: ctx.deps.logPiiHashSalt,
        });
      } catch (error: unknown) {
        if (
          error instanceof InvalidAdminLegacyUserQueryError ||
          error instanceof InvalidAdminLegacyUserCursorError
        ) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    }),

  /**
   * Resgates 1.0 (aperture-gjx7j) — saldos do EuNeném 1.0 importados do
   * snapshot MySQL. `registrar`/`corrigir` só REGISTRAM uma transferência
   * feita por fora: nenhuma chamada Inter/Stripe, nenhum envio de dinheiro.
   */
  resgates: t.router({
    listar: adminProcedure
      .input(
        z.object({
          busca: z.string().max(120).regex(LEGADO_RESGATES_BUSCA_SEGURA).optional(),
          status: z.enum(STATUS_RESGATE_LEGADO).optional(),
          /** Only saldo > 0 — the screen's default view (aperture-vi6zx). */
          comSaldo: z.boolean().optional(),
          page: z.number().int().min(1).max(100_000),
          pageSize: z.number().int().min(1).max(100),
        }),
      )
      .query(({ ctx, input }) => listarResgates(ctx.deps.db, input)),
    detalhe: adminProcedure
      .input(z.object({ legacyProfileId: z.number().int().positive() }))
      .query(async ({ ctx, input }) => {
        const d = await detalharResgate(ctx.deps.db, input.legacyProfileId);
        if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Beneficiária do 1.0 não encontrada." });
        return d;
      }),
    registrar: adminProcedure
      .input(
        z.object({
          legacyProfileId: z.number().int().positive(),
          valorCents: z.number().int().positive(),
          dataEfetiva: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          referenciaBancaria: z.string().max(200),
          motivo: z.string().max(1000),
          idempotencyKey: z.string().min(8).max(100),
          versaoEsperada: z.number().int().nonnegative(),
        }),
      )
      .mutation(({ ctx, input }) =>
        comErrosResgateLegado(() =>
          registrarTransferencia(ctx.deps.db, ctx.adminUsuario.email, input, ctx.deps.clock()),
        ),
      ),
    corrigir: adminProcedure
      .input(
        z.object({
          baixaId: z.string().uuid(),
          motivo: z.string().max(1000),
          idempotencyKey: z.string().min(8).max(100),
          versaoEsperada: z.number().int().nonnegative(),
          novo: z
            .object({
              valorCents: z.number().int().positive(),
              dataEfetiva: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
              referenciaBancaria: z.string().max(200),
            })
            .optional(),
        }),
      )
      .mutation(({ ctx, input }) =>
        comErrosResgateLegado(() => corrigirRegistro(ctx.deps.db, ctx.adminUsuario.email, input, ctx.deps.clock())),
      ),
  }),
});

async function comErrosResgateLegado<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error: unknown) {
    if (error instanceof ResgateLegadoInvalidoError) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
    if (error instanceof ResgateLegadoConflitoError) throw new TRPCError({ code: "CONFLICT", message: error.message });
    if (error instanceof ResgateLegadoNaoEncontradoError) throw new TRPCError({ code: "NOT_FOUND", message: error.message });
    throw error;
  }
}

/* ─────────────────────────────────────────────────────────────────────────
 * usuarios.financeiro.* — detalhe financeiro do usuário no admin
 * (aperture-5jk8y; plano aperture-owmqs + A1; decisões root tyc1uv/y6lmbv).
 *
 * LEITURA PURA. Nenhum botão, nenhuma mutação, nenhum provider.
 *
 * Agregado = "campanhas administradas por esta conta" (papel de
 * administração via `campanha_administradores`, NÃO patrimônio da pessoa).
 * Coadmins são explícitos por campanha. Totais são calculados sobre TODAS
 * as campanhas (sem LIMIT) em um único snapshot READ ONLY REPEATABLE READ;
 * só a lista por campanha é limitada (truncamento declarado).
 *
 * Grão contratual = linha do ledger (`idLancamento`). Classificador único em
 * `server/extrato/classificador-admin.ts`; fatos `estornoAtivo` e
 * `disponivelCanonico` vêm dos predicados canônicos da branch.
 *
 * Celular: `recebedores.celular_titular` (titular do PIX/conta do recebedor
 * ativo — não necessariamente o usuário), COMPLETO (o admin precisa ligar),
 * e SOMENTE em `summary`. Nunca em listas, logs, spans ou erros.
 * ────────────────────────────────────────────────────────────────────── */

/** Celular completo, só dígitos; null quando não informado. */
export function normalizarCelularTitular(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const digits = raw.replace(/\D/g, "");
  return digits.length === 0 ? null : digits;
}

const cents = () => z.number().int().nonnegative();

const TotaisAdminSchema = z.object({
  recebidoConfirmadoCents: cents(),
  disponivelCents: cents(),
  aguardandoLiberacaoCents: cents(),
  aguardandoTransferenciaCents: cents(),
  transferenciaFalhouCents: cents(),
  emTransferenciaCents: cents(),
  enviadoAoBancoCents: cents(),
  transferidoCents: cents(),
  resgatadoConcluidoCents: cents(),
  estornoEmAndamentoCents: cents(),
  inconsistenteCents: cents(),
  pendenteConferenciaCents: cents(),
  estornadoCents: cents(),
  estornadoCount: z.number().int().nonnegative(),
  anomaliaCents: cents(),
  anomaliaCount: z.number().int().nonnegative(),
  lancamentosCount: z.number().int().nonnegative(),
});
export type TotaisAdminDTO = z.infer<typeof TotaisAdminSchema>;

const AdministradorCampanhaSchema = z.object({
  idConta: z.string(),
  nomeExibicao: z.string().nullable(),
  email: z.string().nullable(),
});

const CampanhaFinanceiroAdminSchema = z.object({
  idCampanha: z.string(),
  titulo: z.string(),
  /** Todos os administradores (inclui a própria conta). A UI deriva "compartilhada com". */
  administradores: z.array(AdministradorCampanhaSchema),
  /** Titular do recebedor ativo, completo (só dígitos). null = não informado / sem recebedor ativo. */
  celularTitular: z.string().nullable(),
  totais: TotaisAdminSchema,
});
export type CampanhaFinanceiroAdminDTO = z.infer<typeof CampanhaFinanceiroAdminSchema>;

const USUARIO_FINANCEIRO_CAMPANHAS_LIMIT = 100;

const UsuarioFinanceiroSummarySchema = z.object({
  usuario: UsuarioMatchSchema,
  campanhasTotal: z.number().int().nonnegative(),
  truncated: z.boolean(),
  totais: TotaisAdminSchema,
  /** SUM SQL independente (aprovado ∧ sem cancelado_em), mesmo snapshot. */
  ledgerAprovadoSemCancelCents: cents(),
  /** recebidoConfirmado − ledgerAprovadoSemCancel. Exibir quando ≠ 0; nunca ajustar. */
  diferencaNaoConciliadaCents: z.number().int(),
  campanhas: z.array(CampanhaFinanceiroAdminSchema),
});
export type UsuarioFinanceiroSummaryDTO = z.infer<typeof UsuarioFinanceiroSummarySchema>;

const LancamentoAdminUsuarioSchema = z.object({
  idLancamento: z.string(),
  criadoEm: z.string(),
  pagamentoCriadoEm: z.string().nullable(),
  idCampanha: z.string(),
  campanhaTitulo: z.string(),
  idContribuicao: z.string(),
  contribuicaoNome: z.string().nullable(),
  contribuinteNome: z.string().nullable(),
  idPagamento: z.string(),
  metodo: z.enum(["pix", "credit_card"]).nullable(),
  amountCents: cents(),
  bucket: BucketAdminSchema,
  motivo: z.string().nullable(),
  elegivelRecebido: z.boolean(),
  /** Só para aguardando_liberacao: available_on previsto (ISO). */
  liberacaoPrevistaEm: z.string().nullable(),
  idRepasse: z.string().nullable(),
  repasseStatus: z.string().nullable(),
  transferidoEm: z.string().nullable(),
  canceladoEm: z.string().nullable(),
});
export type LancamentoAdminUsuarioDTO = z.infer<typeof LancamentoAdminUsuarioSchema>;

const UsuarioFinanceiroLancamentosInputSchema = z.object({
  idConta: z.string(),
  cursor: z.string().nullable(),
  limit: z.number().int().min(1).max(100).default(50),
  estado: BucketAdminSchema.nullable().optional(),
  idCampanha: z.string().uuid().nullable().optional(),
});

const UsuarioFinanceiroLancamentosOutputSchema = z.object({
  rows: z.array(LancamentoAdminUsuarioSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().nonnegative(),
});

/**
 * Mesmos campos de RepasseAdminDTOSchema (definido mais abaixo neste
 * arquivo; referenciá-lo aqui violaria a ordem de avaliação do módulo)
 * + `estadoExtrato` (projeção csye7 compartilhada) + `concluidoEm`.
 * Sem `destination`, sem telefone.
 */
const REPASSE_STATUS_VALUES = [
  "solicitado",
  "aprovado",
  "transferindo",
  "verificando",
  "enviado_ao_banco",
  "pago",
  "falhou",
  "cancelado",
] as const;
type RepasseStatusValue = (typeof REPASSE_STATUS_VALUES)[number];
const REPASSE_STATUS_SET: ReadonlySet<string> = new Set(REPASSE_STATUS_VALUES);

const RepasseAdminUsuarioSchema = z.object({
  idRepasse: z.string(),
  idCampanha: z.string(),
  campanhaTitulo: z.string(),
  recebedorNome: z.string().nullable(),
  amountCents: cents(),
  numLancamentos: z.number().int().nonnegative(),
  status: z.enum(REPASSE_STATUS_VALUES),
  solicitadoEm: z.string(),
  aprovadoEm: z.string().nullable(),
  enviadoAoBancoEm: z.string().nullable(),
  bankTransferRef: z.string().nullable(),
  transferReferencia: z.string().nullable(),
  interCodigoSolicitacao: z.string().nullable(),
  transferAttempts: z.number().int().nonnegative(),
  lastTransferError: z.string().nullable(),
  needsManualResolution: z.boolean(),
  estadoExtrato: MovimentoRepasseEstadoSchema,
  concluidoEm: z.string().nullable(),
});
export type RepasseAdminUsuarioDTO = z.infer<typeof RepasseAdminUsuarioSchema>;

const UsuarioFinanceiroRepassesInputSchema = z.object({
  idConta: z.string(),
  cursor: z.string().nullable(),
  limit: z.number().int().min(1).max(100).default(20),
});

const UsuarioFinanceiroRepassesOutputSchema = z.object({
  rows: z.array(RepasseAdminUsuarioSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().nonnegative(),
});

function toTotaisDTO(t: TotaisAdmin): TotaisAdminDTO {
  return { ...t };
}

/**
 * Resolve o usuário no escopo da plataforma. `null` quando inexistente OU de
 * outra plataforma (sem revelar existência) — mesma semântica de
 * `findUsuarioByConta`. Executa ANTES de qualquer leitura financeira.
 */
async function resolveUsuarioAdmin(
  ctx: TrpcContext,
  idConta: string,
): Promise<UsuarioMatch | null> {
  const usuario = await ctx.deps.usuarioRepository.findUsuarioByConta(
    idConta as never,
    ID_PLATAFORMA_EUNENEM as never,
  );
  if (!usuario) return null;
  return {
    idConta: usuario.idConta,
    email: usuario.email,
    nomeExibicao: usuario.nomeExibicao,
  };
}

const usuarioFinanceiroRouter = t.router({
  summary: adminProcedure
    .input(z.object({ idConta: z.string() }))
    .output(UsuarioFinanceiroSummarySchema.nullable())
    .query(async ({ ctx, input }) => {
      const usuario = await resolveUsuarioAdmin(ctx, input.idConta);
      if (!usuario) return null;

      const now = ctx.deps.clock();
      const snapshot = await loadAdminUserFinanceiroSnapshot(ctx.deps.db, {
        idConta: input.idConta,
        platformId: ID_PLATAFORMA_EUNENEM,
        now,
      });

      const totais = agregarTotaisAdmin(snapshot.fatos, now);

      const fatosPorCampanha = new Map<string, typeof snapshot.fatos[number][]>();
      for (const fato of snapshot.fatos) {
        const list = fatosPorCampanha.get(fato.idCampanha) ?? [];
        list.push(fato);
        fatosPorCampanha.set(fato.idCampanha, list);
      }

      const campanhas = snapshot.campanhas
        .slice(0, USUARIO_FINANCEIRO_CAMPANHAS_LIMIT)
        .map((c) => ({
          idCampanha: c.idCampanha,
          titulo: c.titulo,
          administradores: c.administradores.map((a) => ({
            idConta: a.idConta,
            nomeExibicao: a.nomeExibicao,
            email: a.email,
          })),
          celularTitular: normalizarCelularTitular(c.celularTitularRaw),
          totais: toTotaisDTO(
            fatosPorCampanha.has(c.idCampanha)
              ? agregarTotaisAdmin(fatosPorCampanha.get(c.idCampanha) ?? [], now)
              : TOTAIS_ADMIN_ZERO,
          ),
        }));

      return {
        usuario,
        campanhasTotal: snapshot.campanhas.length,
        truncated: snapshot.campanhas.length > USUARIO_FINANCEIRO_CAMPANHAS_LIMIT,
        totais: toTotaisDTO(totais),
        ledgerAprovadoSemCancelCents: snapshot.ledgerAprovadoSemCancelCents,
        diferencaNaoConciliadaCents:
          totais.recebidoConfirmadoCents - snapshot.ledgerAprovadoSemCancelCents,
        campanhas,
      };
    }),

  lancamentos: t.router({
    listPaginated: adminProcedure
      .input(UsuarioFinanceiroLancamentosInputSchema)
      .output(UsuarioFinanceiroLancamentosOutputSchema.nullable())
      .query(async ({ ctx, input }) => {
        const usuario = await resolveUsuarioAdmin(ctx, input.idConta);
        if (!usuario) return null;

        const now = ctx.deps.clock();
        const estado = input.estado ?? null;
        const idCampanha = input.idCampanha ?? null;
        const snapshot = await loadAdminUserFinanceiroSnapshot(ctx.deps.db, {
          idConta: input.idConta,
          platformId: ID_PLATAFORMA_EUNENEM,
          now,
          idCampanha,
          somenteFatos: true,
        });

        let page: ReturnType<typeof paginateLancamentosAdmin>;
        try {
          page = paginateLancamentosAdmin({
            fatos: snapshot.fatos,
            now,
            idConta: input.idConta,
            estado,
            idCampanha,
            cursor: input.cursor,
            limit: input.limit,
            cursorSecret: ctx.deps.logPiiHashSalt,
          });
        } catch (error: unknown) {
          if (error instanceof InvalidAdminUserLancamentosCursorError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Cursor inválido." });
          }
          throw error;
        }

        return {
          rows: page.rows.map(({ fato, classificacao }) => ({
            idLancamento: fato.idLancamento,
            criadoEm: fato.criadoEm.toISOString(),
            pagamentoCriadoEm: fato.pagamentoCriadoEm?.toISOString() ?? null,
            idCampanha: fato.idCampanha,
            campanhaTitulo: fato.campanhaTitulo,
            idContribuicao: fato.idContribuicao,
            contribuicaoNome: fato.contribuicaoNome,
            contribuinteNome: fato.contribuinteNome,
            idPagamento: fato.idPagamento,
            metodo: fato.metodo,
            amountCents: fato.amountCents,
            bucket: classificacao.bucket,
            motivo: classificacao.motivo,
            elegivelRecebido: classificacao.elegivelRecebido,
            liberacaoPrevistaEm:
              classificacao.bucket === "aguardando_liberacao"
                ? (fato.availableOn?.toISOString() ?? null)
                : null,
            idRepasse: fato.idRepasse,
            repasseStatus: fato.repasseStatus,
            transferidoEm: fato.transferidoEm?.toISOString() ?? null,
            canceladoEm: fato.canceladoEm?.toISOString() ?? null,
          })),
          nextCursor: page.nextCursor,
          totalCount: page.totalCount,
        };
      }),
  }),

  repasses: t.router({
    listPaginated: adminProcedure
      .input(UsuarioFinanceiroRepassesInputSchema)
      .output(UsuarioFinanceiroRepassesOutputSchema.nullable())
      .query(async ({ ctx, input }) => {
        const usuario = await resolveUsuarioAdmin(ctx, input.idConta);
        if (!usuario) return null;

        let result: Awaited<ReturnType<typeof listAdminUserRepasses>>;
        try {
          result = await listAdminUserRepasses(ctx.deps.db, {
            idConta: input.idConta,
            platformId: ID_PLATAFORMA_EUNENEM,
            cursor: input.cursor,
            limit: input.limit,
            cursorSecret: ctx.deps.logPiiHashSalt,
          });
        } catch (error: unknown) {
          if (error instanceof InvalidAdminUserRepassesCursorError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Cursor inválido." });
          }
          throw error;
        }

        return {
          rows: result.rows.map((r) => {
            const statusConhecido = REPASSE_STATUS_SET.has(r.status);
            const status = (statusConhecido ? r.status : "falhou") as RepasseStatusValue;
            const estadoExtrato = statusConhecido
              ? projectRepasseEstado(
                  { status: status as never, amountCents: r.amountCents as never },
                  r.ledger,
                )
              : "inconsistente";
            return {
              idRepasse: r.idRepasse,
              idCampanha: r.idCampanha,
              campanhaTitulo: r.campanhaTitulo,
              recebedorNome: r.recebedorNome,
              amountCents: r.amountCents,
              numLancamentos: r.ledger.quantidade,
              status,
              solicitadoEm: r.solicitadoEm.toISOString(),
              aprovadoEm: r.aprovadoEm?.toISOString() ?? null,
              enviadoAoBancoEm: r.enviadoAoBancoEm?.toISOString() ?? null,
              bankTransferRef: r.bankTransferRef,
              transferReferencia: r.transferReferencia,
              interCodigoSolicitacao: r.interCodigoSolicitacao,
              transferAttempts: r.transferAttempts,
              lastTransferError: r.lastTransferError,
              needsManualResolution: r.needsManualResolution,
              estadoExtrato,
              concluidoEm: r.ledger.concluidoEm?.toISOString() ?? null,
            };
          }),
          nextCursor: result.nextCursor,
          totalCount: result.totalCount,
        };
      }),
  }),
});

const usuariosRouter = t.router({
  /** Truthful legacy-snapshot membership and 2.0 account evidence. */
  legado: legacyUsersRouter,
  /** Detalhe financeiro do usuário (aperture-5jk8y). Leitura pura. */
  financeiro: usuarioFinanceiroRouter,

  /**
   * Cursor-paginated tenant-scoped browse of usuarios. Tri-state sort
   * (criadoEm / email / nomeExibicao × asc/desc), LIKE-escaped
   * emailPrefix filter, exact totalCount.
   *
   * The proc projects only the lean DTO the UI consumes. Email and campaign
   * filters are independent AND terms; cursor identity binds both.
   */
  listPaginated: adminProcedure
    .input(ListPaginatedInputSchema)
    .output(ListPaginatedOutputSchema)
    .query(async ({ ctx, input }) => {
      try {
        return await listAdminUsers(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          cursor: input.cursor,
          limit: input.limit,
          sortBy: input.sortBy,
          sortDir: input.sortDir,
          emailPrefix: input.emailPrefix,
          campaignQuery: input.campaignQuery,
          publicOrigin: ctx.deps.publicOrigin,
          cursorSecret: ctx.deps.logPiiHashSalt,
        });
      } catch (error: unknown) {
        if (
          error instanceof InvalidAdminSearchFilterError ||
          error instanceof InvalidAdminUserCursorError
        ) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    }),
});

/**
 * Wire shape for a campanha row in the admin lists. Projection of the
 * Campanha aggregate down to the fields the admin UI actually renders.
 * NEVER widens to the full aggregate (opcoes, idsAdministradores, etc).
 */
const CampanhaAdminDTOSchema = z.object({
  id: z.string(),
  titulo: z.string(),
  status: z.enum(["com-recebedor", "sem-recebedor"]),
  criadaEm: z.string(), // ISO 8601 — clients can parse to Date.
  recebedor: z
    .object({
      nome: z.string(),
    })
    .nullable(),
});
export type CampanhaAdminDTO = z.infer<typeof CampanhaAdminDTOSchema>;

/**
 * Administrador real da campanha no detalhe admin (aperture-9bpre). Lista
 * COMPLETA — o limite de exibição só existe nas tabelas.
 */
const CampanhaAdministradorDTOSchema = z.object({
  idConta: z.string(),
  nomeExibicao: z.string().nullable(),
  email: z.string().nullable(),
  /** False quando a conta não tem linha em `usuarios` na plataforma. */
  temUsuario: z.boolean(),
});

/** Detail wire shape — superset of the row DTO, adds idPlataforma + opcoes count. */
const CampanhaDetailDTOSchema = CampanhaAdminDTOSchema.extend({
  idPlataforma: z.string(),
  qtdOpcoes: z.number().int().min(0),
  /** Slug da campanha para o link público; null = campanha sem slug. */
  slug: z.string().nullable(),
  /** Primeiro administrador elegível entre TODOS; null = nenhum elegível. */
  publicOwnerSlug: z.string().nullable(),
  administradores: z.object({
    rows: z.array(CampanhaAdministradorDTOSchema),
    total: z.number().int().nonnegative(),
  }),
});
export type CampanhaDetailDTO = z.infer<typeof CampanhaDetailDTOSchema>;

const SEARCH_LIMIT = 20;

/** Project a Campanha aggregate down to the admin row DTO. */
function toCampanhaAdminDTO(c: Campanha): CampanhaAdminDTO {
  return {
    id: c.id,
    titulo: c.titulo,
    status: c.dadosRecebedor === null ? "sem-recebedor" : "com-recebedor",
    criadaEm: c.criadaEm.toISOString(),
    recebedor:
      c.dadosRecebedor === null
        ? null
        : { nome: c.dadosRecebedor.nomeTitular },
  };
}

const campanhasRouter = t.router({
  adicionarEmail: adminProcedure
    .input(z.object({ idCampanha: z.string().uuid(), email: z.string().trim().email().max(254), confirmarApenasAcesso: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      // The operator grants access, NEVER changes owner or bank-account data.
      await enforceRateLimit(ctx.deps.db, { key: `admin:compartilhar:${ctx.adminUsuario.id}`, max: 20, windowMs: 3600_000 });
      const sharing = new CampanhaCompartilhamentoPostgres(ctx.deps.db);
      await ctx.deps.db.transaction().execute(async (trx) => {
        const campaign = await trx.selectFrom('campanhas').select('id')
          .where('id', '=', input.idCampanha).where('id_plataforma', '=', ID_PLATAFORMA_EUNENEM)
          .forUpdate().executeTakeFirst();
        if (!campaign) throw new TRPCError({ code: 'NOT_FOUND' });
        await sharing.convidar({ campanhaId: input.idCampanha, plataformaId: ID_PLATAFORMA_EUNENEM,
          email: input.email, atorId: ctx.adminUsuario.id, origem: 'admin' }, trx).catch((error: unknown) => {
            if (error instanceof EmailJaMembroCampanhaError) throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
            throw error;
          });
      });
      await ctx.deps.enviarConviteCampanha(input.email.trim().toLowerCase());
      return { ok: true };
    }),
  /**
   * Campanhas administered by the usuario identified by `idConta`.
   *
   * Uses the 1..N port `findCampanhasByAdministrador` (aperture-u2tko) —
   * returns ALL campanhas the usuario administers, ordered criadaEm ASC.
   * Includes campanhas without a recebedor (mirrors
   * `findFirstByAdministrador` semantics: bank-info readiness does NOT
   * gate visibility in the admin "Administra" tab).
   *
   * Tenant guard: the engine resolves campanhas through the
   * `campanha_administradores` join, which is scoped by `campanha_id` to
   * a single plataforma row. We still filter the returned aggregate by
   * `idPlataforma === ID_PLATAFORMA_EUNENEM` — belt and braces for the
   * multi-tenancy boundary, in case a usuario has memberships across
   * plataformas in the future.
   */
  listByUsuario: adminProcedure
    .input(z.object({ idConta: z.string() }))
    .output(z.object({ campanhas: z.array(CampanhaAdminDTOSchema) }))
    .query(async ({ ctx, input }) => {
      const campanhas =
        await ctx.deps.campanhaRepository.findCampanhasByAdministrador(
          input.idConta as IdConta,
        );
      const visiveis = campanhas.filter(
        (c) => c.idPlataforma === ID_PLATAFORMA_EUNENEM,
      );
      return { campanhas: visiveis.map(toCampanhaAdminDTO) };
    }),

  /**
   * Campanhas this email has CONTRIBUTED to (any status). Reuses the
   * engine port shipped in aperture-2ma52 / PR #94. Tenant-scoped via
   * the explicit `idPlataforma` arg — the SQL filters at the campanhas
   * row level.
   *
   * Email-based by design: visitor checkouts identify the contribuinte by
   * email only (no idConta on `contribuicoes`). The caller passes the
   * usuario's email (already resolved by the picker / detail page).
   */
  listByContribuinte: adminProcedure
    .input(z.object({ email: z.string() }))
    .output(z.object({ campanhas: z.array(CampanhaAdminDTOSchema) }))
    .query(async ({ ctx, input }) => {
      const cleaned = input.email.trim();
      if (cleaned === "") return { campanhas: [] };
      const campanhas =
        await ctx.deps.campanhaRepository.findCampanhasByContribuinte(
          ID_PLATAFORMA_EUNENEM,
          cleaned,
        );
      return {
        campanhas: campanhas.map(toCampanhaAdminDTO),
      };
    }),

  /**
   * Single campanha lookup by id. Used by /admin/campanha/:idCampanha.
   * Tenant-guarded — returns null when the campanha lives on another
   * plataforma (defensive; the engine `findById` does NOT pre-filter
   * by tenant).
   */
  findById: adminProcedure
    .input(z.object({ idCampanha: z.string() }))
    .output(CampanhaDetailDTOSchema.nullable())
    .query(async ({ ctx, input }) => {
      const campanha = await ctx.deps.campanhaRepository.findById(
        input.idCampanha as never,
      );
      if (!campanha) return null;
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) return null;
      const row = toCampanhaAdminDTO(campanha);
      const administradores = (
        await loadCampaignAdministrators(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          campaignIds: [campanha.id],
          perCampaignLimit: null,
        })
      ).get(campanha.id);
      return {
        ...row,
        idPlataforma: campanha.idPlataforma,
        qtdOpcoes: campanha.opcoes.length,
        slug: campanha.slug ?? null,
        publicOwnerSlug: administradores?.publicOwnerSlug ?? null,
        administradores: {
          rows: (administradores?.rows ?? []).map((admin) => ({
            idConta: admin.idConta,
            nomeExibicao: admin.displayName,
            email: admin.email,
            temUsuario: admin.hasUserRow,
          })),
          total: administradores?.total ?? 0,
        },
      };
    }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * contribuicoes — W3 (aperture-rsidz.4).
 *
 * Two procedures, both tenant-guarded against ID_PLATAFORMA_EUNENEM:
 *   - listByCampanha({ idCampanha }) → all contribuicoes for the campanha,
 *     used by the embedded ContribuicoesList on /admin/campanha/:idCampanha.
 *     v1 has NO server-side pagination/filtering — filters apply client-side
 *     in the list component. Documented in §2 of Wheatley's scope: if a
 *     campanha grows past ~500 contribuicoes, file a paging follow-up bead.
 *   - findById({ idContribuicao }) → multi-aggregate lookup for the detail
 *     page (/admin/contribuicao/:idContribuicao). Returns the contribuicao
 *     plus its campanha + recebedor (from the campanha snapshot) + the
 *     contribuinte (if a usuario with that email exists on this plataforma).
 *
 * Wire shape is intentionally narrow — never leaks the full Contribuicao
 * aggregate. Mirrors the projection discipline established by
 * `toCampanhaAdminDTO` above.
 * ────────────────────────────────────────────────────────────────────── */

const ContribuinteDTOSchema = z
  .object({
    nome: z.string(),
    email: z.string(),
    mensagem: z.string().nullable(),
  })
  .nullable();

const ContribuicaoAdminDTOSchema = z.object({
  arquivada: z.boolean(),
  id: z.string(),
  nome: z.string(),
  valorCentavos: z.number().int().nonnegative(),
  grupo: z.string().nullable(),
  idOpcaoContribuicao: z.string(),
  criadaEm: z.string(),
  // Plan 0016 Phase 4 — replaces the pre-0016 `indisponivel: boolean`
  // predicate with the two-input contract the UI badge needs:
  //
  //   - `quantidade` is the contribuição's intrinsic slot cap (1 for a
  //     single-exemplar gift, N for "5 taças de vinho"-style slots).
  //     Migration 022 introduced the column with default 1.
  //   - `quantidadeRestante` = `quantidade - SUM(aprovado items'
  //     quantidade)`. CAN BE NEGATIVE (operator-accepted overshoot —
  //     locked decision #10). Two visitors who both passed the
  //     esgotada gate concurrently both completing their checkouts is
  //     the canonical overshoot scenario.
  //
  // The UI badge derives its two states from these:
  //   - `quantidadeRestante > 0` → render `{quantidade - quantidadeRestante}/{quantidade}` (the "N/M sold" count).
  //   - `quantidadeRestante <= 0` → render the literal word `ESGOTADA`.
  //     The overshoot magnitude is NOT surfaced (operator review nit B).
  //
  // Computed in `toContribuicaoAdminDTO` from the contribuição entity
  // (`quantidade`) plus the bulk somar-quantidades port (the `sold` sum).
  quantidade: z.number().int().positive(),
  quantidadeRestante: z.number().int(),
  // aperture-6iqum — contribuinte attribution from the most-recent
  // aprovado pagamento's intencao.contribuinte. Mirrors the per-
  // pagamento projection xfw5c added on PagamentoAdminDTO. Null when:
  //   - no aprovado pagamento exists yet (gift not received)
  //   - aprovado pagamento has anonymous checkout (contribuinte=null)
  //   - pre-webhook race window before contribuinte_stamped fires
  // Frontend list row shows "presented by X" when non-null,
  // "(sem contribuinte)" affordance otherwise.
  contribuinte: ContribuinteDTOSchema,
});
export type ContribuicaoAdminDTO = z.infer<typeof ContribuicaoAdminDTOSchema>;

const CampanhaSummaryDTOSchema = z.object({
  id: z.string(),
  titulo: z.string(),
});
export type CampanhaSummaryDTO = z.infer<typeof CampanhaSummaryDTOSchema>;

const RecebedorSummaryDTOSchema = z.object({
  nome: z.string(),
});
export type RecebedorSummaryDTO = z.infer<typeof RecebedorSummaryDTOSchema>;

const UsuarioSummaryDTOSchema = z.object({
  idConta: z.string(),
  nomeExibicao: z.string(),
  email: z.string(),
});
export type UsuarioSummaryDTO = z.infer<typeof UsuarioSummaryDTOSchema>;

/**
 * Sync projection — caller hands in the pre-fetched bulk results
 * (sumsByIdContribuicao + contribuintesByIdContribuicao) so the function
 * itself doesn't fan out N+1 lookups. Used by listByCampanha (bulk) and
 * by detail-resolution paths (singletons wrapping the bulk port).
 *
 * Plan 0016 Phase 4: the badge contract changed from boolean
 * `indisponivel` to the (`quantidade`, `quantidadeRestante`) pair so the
 * UI can render either `N/M` (when restante > 0) or the literal
 * `ESGOTADA` (when restante ≤ 0; covers overshoot per locked decision
 * #10). The map carries the SUM of `quantidade` consumed across all
 * aprovado items pointing at this slot; restante = quantidade − sold.
 */
function toContribuicaoAdminDTO(
  c: Contribuicao,
  sumsByIdContribuicao: Map<IdContribuicaoPagamento, number>,
  contribuintesByIdContribuicao: Map<
    string,
    { nome: string; email: string; mensagem?: string } | null
  >,
): ContribuicaoAdminDTO {
  // Plan 0016 Phase 4 (aperture-3htxg): badge derives from (quantidade,
  // quantidadeRestante). The sold sum comes from
  // `somarQuantidadesContribuicoesEmPagamentosAprovados`; overshoot
  // (sum > quantidade) is intentional — quantidadeRestante goes negative
  // and the UI renders ESGOTADA.
  //
  // aperture-6iqum: `contribuinte` is the most-recent aprovado
  // pagamento's intencao.contribuinte (anonymous + pre-webhook race
  // surface as null; UI affordance handles either).
  const sold = sumsByIdContribuicao.get(c.id as unknown as IdContribuicaoPagamento) ?? 0;
  const contribuinte = contribuintesByIdContribuicao.get(c.id) ?? null;
  return {
    id: c.id,
    arquivada: c.arquivada === true,
    nome: c.nome,
    valorCentavos: c.valor as unknown as number,
    grupo: c.grupo,
    idOpcaoContribuicao: c.idOpcaoContribuicao,
    criadaEm: c.criadaEm.toISOString(),
    quantidade: c.quantidade,
    quantidadeRestante: c.quantidade - sold,
    contribuinte:
      contribuinte === null
        ? null
        : {
            nome: contribuinte.nome,
            email: contribuinte.email,
            mensagem: contribuinte.mensagem ?? null,
          },
  };
}

/**
 * Pagamento FSM — 5 states per plan 0015 Locked Decision #7. Hoisted above
 * contribuicoesRouter for aperture-gf2t5 (the new
 * `contribuicoes.listItemsByContribuicao` proc references it). Originally
 * declared just above `financeiroRouter` — call site comments kept inline
 * there for context.
 *
 *   pendente   → processing   (payment_intent.processing — pix QR scanned)
 *   pendente   → aprovado     (charge.succeeded, card happy path)
 *   processing → aprovado     (charge.succeeded after pix/ACH confirmation)
 *   pendente   → rejeitado    (failure before processing)
 *   processing → rejeitado    (failure during processing)
 *   aprovado   → estornado    (charge.refunded — pre-transfer guard enforced)
 */
const PagamentoStatusSchema = z.enum([
  "pendente",
  "processing",
  "aprovado",
  "rejeitado",
  "estornado",
]);

const contribuicoesRouter = t.router({
  /**
   * All contribuicoes for a campanha. Tenant-guarded: resolves the campanha
   * first and verifies idPlataforma; an unknown or cross-tenant campanha
   * returns an empty array (defensive, matches the campanhas.findById null
   * behavior on cross-tenant lookups).
   *
   * NOT paginated server-side (see file header §2). Filters live in the
   * client-side ContribuicoesList state machine.
   */
  listByCampanha: adminProcedure
    .input(z.object({ idCampanha: z.string() }))
    .output(z.object({ contribuicoes: z.array(ContribuicaoAdminDTOSchema) }))
    .query(async ({ ctx, input }) => {
      const campanha = await ctx.deps.campanhaRepository.findById(
        input.idCampanha as IdCampanha,
      );
      if (!campanha) return { contribuicoes: [] };
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
        return { contribuicoes: [] };
      }
      const contribuicoes =
        await ctx.deps.contribuicaoRepository.findByCampanhaId(
          input.idCampanha as IdCampanha,
          { incluirArquivadas: true },
        );
      // Plan 0016 Phase 2 (aperture-eg1s2): bulk-fetch esgotada set +
      // contribuinte attribution in TWO indexed queries. The sums
      // query gives `quantidade` sold per slot; esgotada derives from
      // `quantidade - sold <= 0`.
      const ids = contribuicoes.map(
        (c) => c.id as unknown as IdContribuicaoPagamento,
      );
      const [sumsMap, contribuintesMap] =
        ids.length === 0
          ? [
              new Map<IdContribuicaoPagamento, number>(),
              new Map() as Map<
                string,
                { nome: string; email: string; mensagem?: string } | null
              >,
            ]
          : await Promise.all([
              ctx.deps.pagamentoRepository.somarQuantidadesContribuicoesEmPagamentosAprovados(
                ids,
              ),
              ctx.deps.pagamentoRepository.findContribuintesFromLatestAprovadoPagamento(
                ids,
              ),
            ]);
      return {
        contribuicoes: contribuicoes.map((c) =>
          toContribuicaoAdminDTO(c, sumsMap, contribuintesMap),
        ),
      };
    }),

  /**
   * Plan 0017 / aperture-gf2t5 — pagamento-first reshape.
   *
   * All ItemDoPagamento rows across every pagamento that references this
   * contribuição slot. Flat projection: one row per item, denormalised
   * with the parent pagamento's status + criadoEm + contribuinte so the
   * UI can render an aggregate-context list without nesting.
   *
   * Operator's pain that drove this: clicking "Fralda Ecológica × 6 slots,
   * 5/6" on the campanha drill led to ONE contribuição-slot row, which
   * then surfaced only THAT row's pagamento (since legacy data had qty=1
   * per row). The aggregate "5 of 6 sold to different people" was lost.
   * This proc surfaces ALL items across ALL pagamentos that bought into
   * the slot — restoring the missing aggregate context.
   *
   * Tenant guard: same chain as listByCampanha — contribuicao → campanha
   * → idPlataforma. Cross-tenant returns empty.
   *
   * Sort: pagamento criadoEm DESC (most recent purchase first).
   * Surcharge items are filtered out — they're cart-scope, not slot-scope.
   */
  listItemsByContribuicao: adminProcedure
    .input(z.object({ idContribuicao: z.string() }))
    .output(
      z.object({
        items: z.array(
          z.object({
            id: z.string(),
            idPagamento: z.string(),
            pagamentoStatus: PagamentoStatusSchema,
            pagamentoCriadoEm: z.string(),
            quantidade: z.number().int().positive(),
            lineContributionAmountCents: z.number().int().nonnegative(),
            lineFeeAmountCents: z.number().int().nonnegative(),
            lineReceiverAmountCents: z.number().int().nonnegative(),
            contribuinte: ContribuinteDTOSchema,
          }),
        ),
      }),
    )
    .query(async ({ ctx, input }) => {
      const contribuicao = await ctx.deps.contribuicaoRepository.findById(
        input.idContribuicao as IdContribuicao,
        { incluirArquivadas: true },
      );
      if (!contribuicao) return { items: [] };
      const campanha = await ctx.deps.campanhaRepository.findById(
        contribuicao.idCampanha,
      );
      if (!campanha) return { items: [] };
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
        return { items: [] };
      }

      const pagamentos = await ctx.deps.pagamentoRepository.findByContribuicao(
        input.idContribuicao as IdContribuicaoPagamento,
      );

      // Flatten + filter: only contribuicao-tipo items pointing at THIS slot.
      // Multi-item carts may include items for OTHER slots; we keep only the
      // ones that name input.idContribuicao.
      type ItemRow = {
        id: string;
        idPagamento: string;
        pagamentoStatus: Pagamento["status"];
        pagamentoCriadoEm: string;
        quantidade: number;
        lineContributionAmountCents: number;
        lineFeeAmountCents: number;
        lineReceiverAmountCents: number;
        contribuinte: { nome: string; email: string; mensagem: string | null } | null;
      };
      const rows: ItemRow[] = [];
      for (const p of pagamentos) {
        for (const item of p.intencao.items) {
          if (item.tipo !== "contribuicao") continue;
          if (
            (item.idContribuicao as unknown as string) !==
            input.idContribuicao
          ) {
            continue;
          }
          rows.push({
            id: item.id,
            idPagamento: p.id,
            pagamentoStatus: p.status,
            pagamentoCriadoEm: p.criadoEm.toISOString(),
            quantidade: item.quantidade,
            lineContributionAmountCents: item.composicaoValoresItem
              .lineContributionAmountCents as unknown as number,
            lineFeeAmountCents: item.composicaoValoresItem
              .lineFeeAmountCents as unknown as number,
            lineReceiverAmountCents: item.composicaoValoresItem
              .lineReceiverAmountCents as unknown as number,
            contribuinte:
              p.intencao.contribuinte === null
                ? null
                : {
                    nome: p.intencao.contribuinte.nome,
                    email: p.intencao.contribuinte.email,
                    mensagem: p.intencao.contribuinte.mensagem ?? null,
                  },
          });
        }
      }

      // Sort DESC by pagamentoCriadoEm — most recent purchase first.
      rows.sort((a, b) => (a.pagamentoCriadoEm < b.pagamentoCriadoEm ? 1 : -1));

      return { items: rows };
    }),

  /**
   * Multi-aggregate lookup for the contribuicao detail page (W3).
   *
   * Returns null when:
   *   - the contribuicao does not exist
   *   - the resolving campanha lives on another plataforma (tenant guard)
   *
   * Includes:
   *   - contribuicao: lean DTO of the Arrecadacao aggregate
   *   - campanha: { id, titulo } summary (link target for the campanha block)
   *   - recebedor: { nome } | null — taken from the campanha's dadosRecebedor
   *     snapshot (the active recebedor projection). Null when the campanha
   *     has no recebedor yet ("gift-not-claimed" affordance).
   *   - contribuinte: { idConta, nomeExibicao, email } | null — resolved
   *     via findUsuarioByEmail(plataforma, contribuinte.email). Anonymous
   *     visitor checkouts (no contribuinte attached) → null. Identified
   *     contribuinte whose email is NOT a registered usuario on this
   *     plataforma → also null (rendered as "(sem contribuinte identificado)"
   *     by the page).
   */
  findById: adminProcedure
    .input(z.object({ idContribuicao: z.string() }))
    .output(
      z
        .object({
          contribuicao: ContribuicaoAdminDTOSchema,
          campanha: CampanhaSummaryDTOSchema,
          recebedor: RecebedorSummaryDTOSchema.nullable(),
          contribuinte: UsuarioSummaryDTOSchema.nullable(),
        })
        .nullable(),
    )
    .query(async ({ ctx, input }) => {
      const contribuicao = await ctx.deps.contribuicaoRepository.findById(
        input.idContribuicao as IdContribuicao,
        { incluirArquivadas: true },
      );
      if (!contribuicao) return null;

      const campanha = await ctx.deps.campanhaRepository.findById(
        contribuicao.idCampanha,
      );
      if (!campanha) return null;
      // Tenant guard — never cross the multi-tenant boundary.
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) return null;

      const recebedor: RecebedorSummaryDTO | null =
        campanha.dadosRecebedor === null
          ? null
          : { nome: campanha.dadosRecebedor.nomeTitular };

      // Post-Phase-1: contribuição no longer carries a single contribuinte
      // (data moved to IntencaoPagamento per-pagamento). The
      // contribuinte-summary lookup-by-email path is retired here — the
      // detail screen surfaces per-pagamento contribuintes via the
      // Pagamentos card directly. Always null at the campanha-level summary
      // surface. Follow-up bead can reintroduce a "first/most-recent aprovado
      // pagamento's contribuinte" lookup if the campanha view needs it.
      const contribuinteSummary: UsuarioSummaryDTO | null = null;

      // Plan 0016 Phase 2 (aperture-eg1s2): single-row resolution via
      // the same bulk somar port (Map with one entry). Mirrors the
      // listByCampanha shape so the projection function stays uniform.
      const idCp = contribuicao.id as unknown as IdContribuicaoPagamento;
      const [sumsMap, contribuintesMap] = await Promise.all([
        ctx.deps.pagamentoRepository.somarQuantidadesContribuicoesEmPagamentosAprovados([idCp]),
        ctx.deps.pagamentoRepository.findContribuintesFromLatestAprovadoPagamento([idCp]),
      ]);
      return {
        contribuicao: toContribuicaoAdminDTO(
          contribuicao,
          sumsMap,
          contribuintesMap,
        ),
        campanha: { id: campanha.id, titulo: campanha.titulo },
        recebedor,
        contribuinte: contribuinteSummary,
      };
    }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * financeiro — W5 (aperture-rsidz.6).
 *
 * Fills the bottom section of the contribuicao detail page. The Financeiro
 * BC's double-entry ledger is the operator-visible payoff of the DDD spine:
 * every aprovado pagamento books TWO lancamentos (saldo do recebedor +
 * receita da plataforma). Operators see that booking discipline directly.
 *
 * Single procedure: `listByContribuicao`. Server-side composes across two
 * BCs (Pagamentos → Financeiro) because:
 *   1. W3 locked the FinanceiroSection seam at `(idContribuicao) => JSX`
 *   2. The Financeiro port keys lancamentos by `idPagamento`, NOT by
 *      `idContribuicao` (the ledger only knows pagamento references).
 *   3. A clean port-level `findLancamentosByIdContribuicao` is +1 engine
 *      bead we don't need yet — N ≤ ~3 pagamentos/contribuicao in practice,
 *      so the N+1 loop is bounded and explicit.
 *
 * Output is grouped by pagamento so the UI renders per-pagamento blocks
 * (matches the operator's mental model: "for THIS payment, here are the
 * two ledger entries it booked").
 *
 * Tenant guard: resolves the contribuicao via Arrecadação first → its
 * campanha must live on ID_PLATAFORMA_EUNENEM. Cross-tenant lookups
 * return an empty result (mirrors the contribuicoes.findById null behavior).
 * ────────────────────────────────────────────────────────────────────── */

const LancamentoTipoSchema = z.enum([
  "credito_saldo_recebedor",
  "credito_receita_plataforma",
  // Buyer-paid card surcharge (aperture-bjshv / PR #110). Only emitted when
  // composicaoValores.surchargeCents > 0 — PIX pagamentos still produce two
  // lancamentos. Operator-readable label "Repasse Stripe (taxa cartão)" is
  // applied in the frontend tipo→label map.
  "credito_passthrough_surcharge",
]);

const LancamentoFinanceiroAdminDTOSchema = z.object({
  id: z.string(),
  idPagamento: z.string(),
  idContribuicao: z.string(),
  idCampanha: z.string().nullable(),
  tipo: LancamentoTipoSchema,
  amountCents: z.number().int().nonnegative(),
  criadoEm: z.string(),
  // Plan 0015 Locked Decision #9 — observed timestamps replace the FSM.
  // Lançamento has NO status enum; "state" is derived from the two dates:
  //
  //   transferidoEm: when admin marked the row as transferred to the
  //     recebedor (manual action; no cron yet — operator clicks a button).
  //   canceladoEm: when the parent pagamento went `estornado` AND this
  //     lancamento was still untransferred (cascade-scope-discipline:
  //     transferred rows are NOT cancelled — the estorno gate returns
  //     409 if any lancamento has transferidoEm set).
  //
  // Implicit "states" via query-time predicates:
  //   pending     = transferidoEm IS NULL AND canceladoEm IS NULL
  //   transferred = transferidoEm IS NOT NULL AND canceladoEm IS NULL
  //   cancelado   = canceladoEm IS NOT NULL
  //
  // Phase 1 entity surgery dropped the status + maturaEm fields from the
  // domain entity; Phase 6's parallel-prep additive stubs (status,
  // maturaEm, null transferidoEm/canceladoEm) are now retired and the DTO
  // wires through the real LancamentoFinanceiro fields. (Cross-app drift
  // fix surfaced by Peppy's Phase-7 deploy verify.)
  transferidoEm: z.string().nullable(),
  canceladoEm: z.string().nullable(),
});
export type LancamentoFinanceiroAdminDTO = z.infer<
  typeof LancamentoFinanceiroAdminDTOSchema
>;

const LancamentosByPagamentoSchema = z.object({
  idPagamento: z.string(),
  pagamentoStatus: PagamentoStatusSchema,
  pagamentoCriadoEm: z.string(), // ISO
  lancamentos: z.array(LancamentoFinanceiroAdminDTOSchema),
});
export type LancamentosByPagamento = z.infer<
  typeof LancamentosByPagamentoSchema
>;

function toLancamentoAdminDTO(l: LancamentoFinanceiro): LancamentoFinanceiroAdminDTO {
  return {
    id: l.id,
    idPagamento: l.idPagamento,
    idContribuicao: l.idContribuicao,
    idCampanha: l.idCampanha ?? null,
    tipo: l.tipo,
    amountCents: l.amountCents as unknown as number,
    criadoEm: l.criadoEm.toISOString(),
    // Post-Phase-1 / Phase-6 parallel-prep swap (cross-app drift fix). The
    // entity now carries the two nullable dates directly.
    transferidoEm: l.transferidoEm?.toISOString() ?? null,
    canceladoEm: l.canceladoEm?.toISOString() ?? null,
  };
}

const financeiroRouter = t.router({
  /**
   * All lancamentos financeiros generated by every pagamento attached to a
   * single contribuicao, grouped by pagamento. v1 has no server-side
   * pagination — N pagamentos per contribuicao is bounded small (~≤3
   * lifetime in practice).
   *
   * Composition (server-side, see header §a):
   *   1. PagamentoRepository.findByContribuicao(idContribuicao) → Pagamento[]
   *   2. For each Pagamento p: LivroFinanceiroRepository.findLancamentosByIdPagamento(p.id)
   *   3. Project each Lancamento to the lean admin DTO; group by idPagamento.
   *
   * Pendente/rejeitado pagamentos yield empty lancamento arrays — the UI
   * renders "Sem lançamentos (pagamento ainda não aprovado)" affordance.
   *
   * Sort: pagamentos descending by criadoEm (most recent attempt first).
   */
  listByContribuicao: adminProcedure
    .input(z.object({ idContribuicao: z.string() }))
    .output(
      z.object({
        lancamentosByPagamento: z.array(LancamentosByPagamentoSchema),
      }),
    )
    .query(async ({ ctx, input }) => {
      // Tenant guard: resolve the contribuicao + its campanha; bail on
      // cross-plataforma. Matches contribuicoes.findById behavior.
      const contribuicao = await ctx.deps.contribuicaoRepository.findById(
        input.idContribuicao as IdContribuicao,
        { incluirArquivadas: true },
      );
      if (!contribuicao) return { lancamentosByPagamento: [] };
      const campanha = await ctx.deps.campanhaRepository.findById(
        contribuicao.idCampanha,
      );
      if (!campanha) return { lancamentosByPagamento: [] };
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
        return { lancamentosByPagamento: [] };
      }

      const pagamentos = await ctx.deps.pagamentoRepository.findByContribuicao(
        input.idContribuicao as IdContribuicaoPagamento,
      );

      // Compose per-pagamento groups. N+1 by design (see header §a): N is
      // bounded small, and we explicitly want the per-block shape on the
      // wire so the UI doesn't have to re-group client-side.
      const groups = await Promise.all(
        pagamentos.map(async (p: Pagamento) => {
          const lancamentos =
            await ctx.deps.livroFinanceiroRepository.findLancamentosByIdPagamento(
              p.id as unknown as IdPagamentoReferencia,
            );
          return {
            idPagamento: p.id,
            pagamentoStatus: p.status,
            pagamentoCriadoEm: p.criadoEm.toISOString(),
            lancamentos: lancamentos.map(toLancamentoAdminDTO),
          };
        }),
      );

      // Sort: most recent pagamento first.
      groups.sort((a, b) =>
        a.pagamentoCriadoEm < b.pagamentoCriadoEm ? 1 : -1,
      );

      return { lancamentosByPagamento: groups };
    }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * pagamentos — W4 (aperture-rsidz.5).
 *
 * One procedure: `listByContribuicao({ idContribuicao })` →
 * `{ pagamentos: PagamentoAdminDTO[] }` sorted by `criadoEm desc`.
 *
 * Tenant guard: Pagamento has no idPlataforma directly. We resolve the
 * owning contribuicao first (Arrecadação aggregate) and walk up to the
 * campanha to verify `idPlataforma === ID_PLATAFORMA_EUNENEM`. An
 * unknown / cross-tenant contribuicao returns an empty list (defensive,
 * matches the contribuicoes.listByCampanha pattern).
 *
 * The wire DTO mirrors the Pagamento aggregate but turns Dates into ISO
 * strings (JSON-safe) and inlines the IntencaoPagamento + TransacaoExterna
 * entities. We deliberately ship the FULL aggregate to the client — the
 * UI renders a structured composição table AND a raw JSON viewer for
 * operator inspection, so projecting down would just make us round-trip
 * for the same data.
 *
 * Sort: `findByContribuicao` returns `criadoEm ASC` (aperture-i0pz8); we
 * reverse to DESC so the latest attempt sits first in the admin card list
 * (visitor-retry flow: pendente → rejeitado → new pendente → aprovado).
 *
 * `PagamentoStatusSchema` is hoisted above the financeiro block (shared
 * with W5's per-block header chip).
 * ────────────────────────────────────────────────────────────────────── */

const TransacaoExternaStatusSchema = z.enum(["aprovado", "rejeitado"]);

/**
 * Plan 0016 Phase 4 (aperture-3htxg): per-item wire shape.
 *
 * Each pagamento's intencao now carries N items. Discriminated by `tipo`:
 *
 *   - `'contribuicao'` items carry the contribuição's id + the joined
 *     `contribuicaoNome` for display (so the admin UI doesn't fan out
 *     N lookups by id), `quantidade`, and the per-line denormalised
 *     totals (line === unit × quantidade, validated server-side per
 *     plan 0016 / aperture-aj8qw).
 *
 *   - `'passthrough_surcharge'` items carry a single `amountCents` —
 *     the cart-wide card processing fee. PIX flows have ZERO surcharge
 *     items; cartão flows have EXACTLY ONE, ALWAYS LAST in the array
 *     per locked decision #18 (enforced by the saga).
 *
 * Per-unit values are NOT projected to the wire — the admin UI shows
 * the per-line totals + the per-row × N quantidade. Operators wanting
 * the per-unit audit trail can still expand the raw `intencao` block
 * in the JsonViewer drawer.
 */
const ItemDoPagamentoContribuicaoDTOSchema = z.object({
  id: z.string(),
  tipo: z.literal("contribuicao"),
  idContribuicao: z.string(),
  /**
   * Joined from `contribuicaoRepository.findById(idContribuicao)` at
   * projection time. `null` when the contribuição was deleted between
   * the pagamento + this read (orphan items — the line still bills + the
   * ledger still books, but the slot reference dangles). UI affordance
   * renders the shortId in that case.
   */
  contribuicaoNome: z.string().nullable(),
  quantidade: z.number().int().positive(),
  lineContributionAmountCents: z.number().int().nonnegative(),
  lineFeeAmountCents: z.number().int().nonnegative(),
  lineReceiverAmountCents: z.number().int().nonnegative(),
});
const ItemDoPagamentoSurchargeDTOSchema = z.object({
  id: z.string(),
  tipo: z.literal("passthrough_surcharge"),
  amountCents: z.number().int().nonnegative(),
});
const ItemDoPagamentoAdminDTOSchema = z.discriminatedUnion("tipo", [
  ItemDoPagamentoContribuicaoDTOSchema,
  ItemDoPagamentoSurchargeDTOSchema,
]);
export type ItemDoPagamentoAdminDTO = z.infer<typeof ItemDoPagamentoAdminDTOSchema>;

/**
 * Plan 0016 Phase 4 (aperture-3htxg): aggregate composição wire shape.
 *
 * Sum across items of the per-line values, plus the cart-scope
 * `idCampanha` (mirror of the root) and `responsavelTaxa`. Matches the
 * domain VO `SnapshotComposicaoValoresAggregate` (see plan 0016 /
 * aperture-aj8qw). Surcharge sum is 0 for PIX flows (no surcharge item);
 * positive for cartão flows.
 *
 * Book balance invariant: totalReceiverCents + totalFeeCents +
 * totalSurchargeCents === totalPaidCents (per the domain VO; UI does
 * not re-verify).
 */
const ComposicaoValoresAggregateDTOSchema = z.object({
  idCampanha: z.string(),
  totalContributionCents: z.number().int().nonnegative(),
  totalFeeCents: z.number().int().nonnegative(),
  totalSurchargeCents: z.number().int().nonnegative(),
  totalReceiverCents: z.number().int().nonnegative(),
  totalPaidCents: z.number().int().nonnegative(),
  responsavelTaxa: z.literal("contribuinte"),
});

/**
 * IntencaoPagamento wire shape — Plan 0016 reshape.
 *
 * Pre-0016 carried a single `idContribuicao` + a single
 * `composicaoValores` at root. Plan 0016 (aperture-aj8qw) hoists
 * `idCampanha` (cart-scope invariant), inlines `items[]` (the per-line
 * decomposition), and replaces the single composição with
 * `composicaoValoresAggregate` (sum across items).
 *
 * `contribuinte` (plan 0015 / aperture-7pqee) still lives at this root —
 * IntencaoPagamento-level, NOT per-item, since the visitor's
 * contribuinte data is single-cart-scoped. Nullable until the webhook
 * stamps it at `checkout.session.completed`.
 */
const IntencaoPagamentoDTOSchema = z.object({
  id: z.string(),
  idCampanha: z.string(),
  amountCents: z.number().int().nonnegative(),
  metodo: z.enum(["pix", "credit_card"]),
  externalRef: z.string().nullable(),
  criadaEm: z.string(),
  items: z.array(ItemDoPagamentoAdminDTOSchema).min(1),
  composicaoValoresAggregate: ComposicaoValoresAggregateDTOSchema,
  contribuinte: ContribuinteDTOSchema,
});

const TransacaoExternaDTOSchema = z.object({
  id: z.string(),
  provedor: z.string(),
  status: TransacaoExternaStatusSchema,
  amountCents: z.number().int().nonnegative(),
  criadaEm: z.string(),
  statusBruto: z.string().optional(),
});

/**
 * Plan 0015 derived-liberação extension (aperture-mjgxe). Two sub-states
 * of `aprovado` exposed at the DTO layer as a derived predicate over
 * the new `intencao.balanceTransactionAvailableOn` column:
 *
 *   - `aguardando_liberacao` — status='aprovado' AND
 *     (availableOn IS NULL OR availableOn > now()).
 *     Money received from Stripe but not yet available to the recebedor.
 *     Admin transfer-to-recebedor is BLOCKED in this state.
 *   - `disponivel` — status='aprovado' AND availableOn <= now().
 *     Money is settled; admin transfer is unblocked.
 *   - `null` — any non-aprovado status. The UI shows the status-level
 *     chip (pendente, processing, rejeitado, estornado) without the
 *     liberação overlay.
 *
 * Vance's parallel-prep scaffold (#135, aperture-ft5t1) already reads
 * `pagamento.liberacao` + `pagamento.availableOn` at the top level —
 * the chip + sub-label light up automatically on the wire-shape swap.
 */
const LiberacaoSchema = z.enum(['aguardando_liberacao', 'disponivel']).nullable();
export type Liberacao = z.infer<typeof LiberacaoSchema>;

const PagamentoAdminDTOSchema = z.object({
  id: z.string(),
  status: PagamentoStatusSchema,
  criadoEm: z.string(),
  atualizadoEm: z.string(),
  intencao: IntencaoPagamentoDTOSchema,
  transacaoExterna: TransacaoExternaDTOSchema.optional(),
  /**
   * Plan 0015 / aperture-mjgxe. Server-side derived liberação sub-state
   * (see LiberacaoSchema docblock). Top-level field — NOT nested under
   * intencao — matches Vance's scaffold contract.
   */
  liberacao: LiberacaoSchema,
  /**
   * Plan 0015 / aperture-mjgxe. ISO string of when the money becomes
   * (or became) available to the recebedor. `null` when the webhook
   * hasn't populated it yet (typically a brief window after pi.succeeded
   * for cartão while Stripe's Balance Transaction hasn't been minted).
   * UI sub-label "liberação prevista DD/MM" formats this; only renders
   * when liberacao === 'aguardando_liberacao' AND availableOn !== null.
   */
  availableOn: z.string().nullable(),
});
export type PagamentoAdminDTO = z.infer<typeof PagamentoAdminDTOSchema>;

/**
 * `PagamentoAdminDTO` extended with the financial ledger entries it
 * produced. The `lancamentos` array is empty for every non-aprovado
 * pagamento (no rows exist in the ledger until aprovação) — the UI
 * uses that empty-array signal to skip the financeiro block on
 * pendente/processing/rejeitado payments and show "Sem lançamentos"
 * affordance.
 *
 * Plan 0015 / aperture-aqlv2 contract pin: the Financeiro section
 * on /admin/contribuicao/:id collapses into the Pagamentos section
 * because Financeiro is now a MODULE UNDER Pagamentos (Locked
 * Decision #1). Vance's `aperture-c5vq2` parallel-prep scaffold
 * binds against this shape; the contribuição.detail page renders
 * each pagamento with its lançamentos nested inline.
 *
 * `LancamentoFinanceiroAdminDTOSchema` already encodes the
 * plan-0015 timestamp pair (`transferidoEm`, `canceladoEm`) — no
 * status field. See its docblock above for the implicit-state
 * predicates.
 */
const PagamentoWithLancamentosAdminDTOSchema = PagamentoAdminDTOSchema.extend({
  lancamentos: z.array(LancamentoFinanceiroAdminDTOSchema),
});
export type PagamentoWithLancamentosAdminDTO = z.infer<
  typeof PagamentoWithLancamentosAdminDTOSchema
>;

/**
 * Plan 0015 / aperture-mjgxe. Compute the derived liberação sub-state
 * from (status, availableOn, now).
 *
 * Rules (locked at the bead spec):
 *   - status !== 'aprovado'               → null (no overlay)
 *   - aprovado AND availableOn === null   → 'aguardando_liberacao'
 *     (defensive — brief window before webhook persists availableOn)
 *   - aprovado AND availableOn > now      → 'aguardando_liberacao'
 *   - aprovado AND availableOn <= now     → 'disponivel'
 */
function deriveLiberacao(
  status: Pagamento['status'],
  availableOn: Date | null | undefined,
  now: Date,
): Liberacao {
  if (status !== 'aprovado') return null;
  // Loose-equality catches both null AND undefined — old test fixtures
  // built pre-mjgxe (with `as never` casts) lack the field; production
  // entities always carry null at minimum (set in criarPagamentoPendente).
  if (availableOn == null) return 'aguardando_liberacao';
  return availableOn.getTime() <= now.getTime() ? 'disponivel' : 'aguardando_liberacao';
}

/**
 * Plan 0016 Phase 4 (aperture-3htxg). Project a Pagamento aggregate to
 * its admin wire DTO. The caller pre-joins contribuição names so this
 * function does not fan out per-row lookups; pass an empty map and the
 * UI gracefully falls back to "(contribuição removida)" affordances.
 */
function toPagamentoAdminDTO(
  p: Pagamento,
  now: Date,
  contribuicaoNomesById: Map<string, string>,
): PagamentoAdminDTO {
  return {
    id: p.id,
    status: p.status,
    criadoEm: p.criadoEm.toISOString(),
    atualizadoEm: p.atualizadoEm.toISOString(),
    liberacao: deriveLiberacao(p.status, p.intencao.balanceTransactionAvailableOn ?? null, now),
    availableOn: p.intencao.balanceTransactionAvailableOn?.toISOString() ?? null,
    intencao: {
      id: p.intencao.id,
      idCampanha: p.intencao.idCampanha as unknown as string,
      amountCents: p.intencao.composicaoValoresAggregate
        .totalPaidCents as unknown as number,
      metodo: p.intencao.metodo,
      externalRef: p.intencao.externalRef,
      criadaEm: p.intencao.criadaEm.toISOString(),
      // aperture-xfw5c: surface the contribuinte the webhook stamped at
      // `checkout.session.completed`. Engine's DadosContribuinte carries
      // `mensagem?: string` (optional); the DTO schema is `string | null`
      // (nullable + required) — normalise undefined → null at the
      // boundary so the wire shape stays uniform across rows that did vs
      // didn't capture the optional recadinho.
      contribuinte:
        p.intencao.contribuinte === null
          ? null
          : {
              nome: p.intencao.contribuinte.nome,
              email: p.intencao.contribuinte.email,
              mensagem: p.intencao.contribuinte.mensagem ?? null,
            },
      // Plan 0016: project each item as its admin DTO shape, joining
      // contribuição names for the contribuicao-tipo items so the admin
      // table renders a readable name (not just a UUID). Surcharge items
      // carry only the cart-wide amount. Position is preserved verbatim
      // from the domain — contribuição items first, surcharge always
      // last (enforced by the saga + the DB position constraint).
      items: p.intencao.items.map((item) => {
        if (item.tipo === "contribuicao") {
          return {
            id: item.id,
            tipo: "contribuicao" as const,
            idContribuicao: item.idContribuicao as unknown as string,
            contribuicaoNome:
              contribuicaoNomesById.get(
                item.idContribuicao as unknown as string,
              ) ?? null,
            quantidade: item.quantidade,
            lineContributionAmountCents: item.composicaoValoresItem
              .lineContributionAmountCents as unknown as number,
            lineFeeAmountCents: item.composicaoValoresItem
              .lineFeeAmountCents as unknown as number,
            lineReceiverAmountCents: item.composicaoValoresItem
              .lineReceiverAmountCents as unknown as number,
          };
        }
        return {
          id: item.id,
          tipo: "passthrough_surcharge" as const,
          amountCents: item.composicaoValoresItem
            .amountCents as unknown as number,
        };
      }),
      composicaoValoresAggregate: {
        idCampanha: p.intencao.composicaoValoresAggregate
          .idCampanha as unknown as string,
        totalContributionCents: p.intencao.composicaoValoresAggregate
          .totalContributionCents as unknown as number,
        totalFeeCents: p.intencao.composicaoValoresAggregate
          .totalFeeCents as unknown as number,
        totalSurchargeCents:
          p.intencao.composicaoValoresAggregate.totalSurchargeCents,
        totalReceiverCents: p.intencao.composicaoValoresAggregate
          .totalReceiverCents as unknown as number,
        totalPaidCents: p.intencao.composicaoValoresAggregate
          .totalPaidCents as unknown as number,
        responsavelTaxa:
          p.intencao.composicaoValoresAggregate.responsavelTaxa,
      },
    },
    transacaoExterna:
      p.transacaoExterna === undefined
        ? undefined
        : {
            id: p.transacaoExterna.id,
            provedor: p.transacaoExterna.provedor,
            status: p.transacaoExterna.status,
            amountCents: p.transacaoExterna.amountCents as unknown as number,
            criadaEm: p.transacaoExterna.criadaEm.toISOString(),
            statusBruto: p.transacaoExterna.statusBruto,
          },
  };
}

/**
 * Webhook event DTO schemas. Hoisted above `pagamentosRouter` (aperture-gf2t5)
 * so the new `pagamentos.findById` proc can ride webhook events along on its
 * detail payload. Used by both routers; the webhook section below references
 * these declarations.
 */
const WebhookEventAdminDTOSchema = z.object({
  id: z.string(),
  provider: z.string(),
  eventType: z.string(),
  receivedAt: z.string(), // ISO
  signatureValid: z.boolean(),
  processedAt: z.string().nullable(), // ISO | null
  processingError: z.string().nullable(),
  pagamentoId: z.string().nullable(),
});
export type WebhookEventAdminDTO = z.infer<typeof WebhookEventAdminDTOSchema>;

const WebhookEventDetailDTOSchema = WebhookEventAdminDTOSchema.extend({
  rawPayload: z.unknown(),
  signatureHeader: z.string(),
});
export type WebhookEventDetailDTO = z.infer<typeof WebhookEventDetailDTOSchema>;

const pagamentosRouter = t.router({
  /**
   * Platform-wide, stored-only payment evidence browse. This intentionally
   * excludes provider payloads, contributor/recipient data and credentials;
   * the existing findById drill remains the richer object view.
   */
  listEvidencePaginated: adminProcedure
    .input(
      z.object({
        cursor: z.string().max(1024).nullable().default(null),
        limit: z.number().int().min(1).max(100).default(50),
        provider: PaymentEvidenceProviderFilterSchema.nullable().default(null),
        status: PaymentEvidenceStatusFilterSchema.nullable().default(null),
        payerQuery: PaymentEvidencePayerQuerySchema.optional(),
        campaignQuery: PaymentEvidenceCampaignQuerySchema.optional(),
        exactReference: PaymentEvidenceExactReferenceSchema.optional(),
        day: z.string().optional(),
      }),
    )
    .output(
      z.object({
        rows: z.array(AdminPaymentEvidenceSchema),
        nextCursor: z.string().nullable(),
        totalCount: z.number().int().nonnegative(),
        referenceResolution: PaymentEvidenceReferenceResolutionSchema,
        unmatchedEvidence: z.array(AdminUnmatchedPaymentEvidenceSchema),
        unmatchedEvidenceTruncated: z.boolean(),
      }),
    )
    .query(async ({ ctx, input }) => {
      try {
        return await listAdminPaymentEvidence(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          cursor: input.cursor,
          limit: input.limit,
          provider: input.provider,
          status: input.status,
          payerQuery: input.payerQuery,
          campaignQuery: input.campaignQuery,
          exactReference: input.exactReference,
          day: input.day,
          publicOrigin: ctx.deps.publicOrigin,
          cursorSecret: ctx.deps.logPiiHashSalt,
        });
      } catch (error: unknown) {
        if (
          error instanceof InvalidPaymentEvidenceCursorError ||
          error instanceof InvalidPaymentEvidenceFilterError
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }
    }),

  /**
   * All pagamentos for a contribuicao, sorted criadoEm DESC (latest first).
   * Each pagamento now carries its lançamentos inline (plan 0015 /
   * aperture-aqlv2 — Financeiro is a MODULE UNDER Pagamentos, so the
   * BC-collapsed UI nests lançamentos under each pagamento block).
   *
   * Tenant guard: resolves the contribuicao → campanha → idPlataforma chain.
   * Unknown contribuicao or cross-tenant campanha → empty list (no leak).
   *
   * Composition: for each pagamento p, calls
   * `livroFinanceiroRepository.findLancamentosByIdPagamento(p.id)`. N+1
   * by design — same shape as `financeiro.listByContribuicao` and N is
   * bounded small (≤3 pagamentos/contribuicao in practice). Pendente,
   * processing, rejeitado, and estornado pagamentos yield empty arrays
   * (lançamentos only exist for aprovado; estornado rows have
   * canceladoEm set but the rows themselves persist for the audit
   * trail).
   *
   * The pre-existing `financeiro.listByContribuicao` endpoint stays in
   * place — it has its own LancamentosByPagamento shape that other
   * callers may depend on. Future cleanup: deprecate that endpoint
   * after grep confirms it's only Vance's frontend that consumed it
   * and the frontend has fully migrated to the nested shape here.
   */
  listByContribuicao: adminProcedure
    .input(z.object({ idContribuicao: z.string() }))
    .output(
      z.object({
        pagamentos: z.array(PagamentoWithLancamentosAdminDTOSchema),
      }),
    )
    .query(async ({ ctx, input }) => {
      const contribuicao = await ctx.deps.contribuicaoRepository.findById(
        input.idContribuicao as IdContribuicao,
        { incluirArquivadas: true },
      );
      if (!contribuicao) return { pagamentos: [] };

      const campanha = await ctx.deps.campanhaRepository.findById(
        contribuicao.idCampanha,
      );
      if (!campanha) return { pagamentos: [] };
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
        return { pagamentos: [] };
      }

      const pagamentos =
        await ctx.deps.pagamentoRepository.findByContribuicao(
          input.idContribuicao as IdContribuicaoPagamento,
        );

      // Plan 0015 / aperture-mjgxe: snapshot "now" once for the whole
      // query so every pagamento in the list derives liberação against
      // the same reference timestamp (no cross-row jitter on rapid
      // re-renders).
      const now = ctx.deps.clock();

      // Plan 0016 Phase 4 (aperture-3htxg): pre-resolve every
      // contribuição name referenced by any item across this list so
      // `toPagamentoAdminDTO` projects readable item rows without
      // fanning out N×M lookups (N pagamentos × M items per cart).
      // Same-campanha multi-item carts share the slot pool — the union
      // is typically small (a few dozen at most).
      const referencedIdsContribuicao = new Set<string>();
      for (const p of pagamentos) {
        for (const item of p.intencao.items) {
          if (item.tipo === "contribuicao") {
            referencedIdsContribuicao.add(
              item.idContribuicao as unknown as string,
            );
          }
        }
      }
      const contribuicaoNomesById = new Map<string, string>();
      await Promise.all(
        Array.from(referencedIdsContribuicao).map(async (id) => {
          const found =
            await ctx.deps.contribuicaoRepository.findById(
              id as IdContribuicao,
              { incluirArquivadas: true },
            );
          if (found) contribuicaoNomesById.set(id, found.nome);
        }),
      );

      // Compose lançamentos per pagamento (plan 0015 BC reshape — see
      // header). N+1 by design: N ≤ ~3 in practice; bulk port lookup
      // is a +1 engine bead we don't need yet.
      const enriched = await Promise.all(
        pagamentos.map(async (p) => {
          const lancamentos =
            await ctx.deps.livroFinanceiroRepository.findLancamentosByIdPagamento(
              p.id as unknown as IdPagamentoReferencia,
            );
          return {
            pagamentoDTO: toPagamentoAdminDTO(p, now, contribuicaoNomesById),
            criadoEm: p.criadoEm,
            lancamentosDTO: lancamentos.map(toLancamentoAdminDTO),
          };
        }),
      );

      // Engine port returns criadoEm ASC; admin UI wants DESC.
      enriched.sort((a, b) => b.criadoEm.getTime() - a.criadoEm.getTime());

      return {
        pagamentos: enriched.map((e) => ({
          ...e.pagamentoDTO,
          lancamentos: e.lancamentosDTO,
        })),
      };
    }),

  /**
   * Plan 0017 / aperture-gf2t5 — pagamento-first reshape.
   *
   * All pagamentos for a single CAMPANHA (not contribuição), sorted DESC by
   * criadoEm. The drill-entry point for the new /admin/campanha/:id primary
   * "Pagamentos" section.
   *
   * Approach: fan-out across the campanha's contribuições, dedupe by
   * pagamento.id, project. We don't have a direct `findByCampanha` on the
   * pagamento port — adding one would be a +1 engine bead. The fan-out
   * is bounded (N ≤ ~50 contribuições, ≤ ~3 pagamentos each in practice)
   * and reuses the contract-stable `findByContribuicao` path the rest
   * of the admin layer depends on.
   *
   * Tenant guard: campanha → idPlataforma. Unknown / cross-tenant → empty.
   *
   * DTO: PagamentoWithLancamentosAdminDTO (same shape as listByContribuicao),
   * so the frontend can render the same PagamentoCard component without
   * a separate projection.
   */
  listByCampanha: adminProcedure
    .input(z.object({ idCampanha: z.string() }))
    .output(
      z.object({
        pagamentos: z.array(PagamentoWithLancamentosAdminDTOSchema),
      }),
    )
    .query(async ({ ctx, input }) => {
      const campanha = await ctx.deps.campanhaRepository.findById(
        input.idCampanha as IdCampanha,
      );
      if (!campanha) return { pagamentos: [] };
      if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
        return { pagamentos: [] };
      }

      const contribuicoes =
        await ctx.deps.contribuicaoRepository.findByCampanhaId(
          input.idCampanha as IdCampanha,
          { incluirArquivadas: true },
        );

      // Fan-out + dedupe by pagamento.id. A single pagamento can reference
      // multiple contribuições in the same campanha (multi-item cart per
      // locked decision #8), so the same Pagamento aggregate surfaces N
      // times — once per contribuição item. Dedupe on the first appearance.
      const pagamentosById = new Map<string, Pagamento>();
      for (const c of contribuicoes) {
        const list = await ctx.deps.pagamentoRepository.findByContribuicao(
          c.id as unknown as IdContribuicaoPagamento,
        );
        for (const p of list) {
          if (!pagamentosById.has(p.id)) pagamentosById.set(p.id, p);
        }
      }
      const pagamentos = Array.from(pagamentosById.values());

      // Snapshot clock once for liberação derivation (no cross-row jitter).
      const now = ctx.deps.clock();

      // Pre-resolve contribuição names referenced by any item across the
      // list — same N×M optimisation pattern as listByContribuicao. The
      // contribuições we just loaded above ARE the same campanha's
      // contribuições, so seed the map from those.
      const contribuicaoNomesById = new Map<string, string>();
      for (const c of contribuicoes) {
        contribuicaoNomesById.set(c.id, c.nome);
      }

      const enriched = await Promise.all(
        pagamentos.map(async (p) => {
          const lancamentos =
            await ctx.deps.livroFinanceiroRepository.findLancamentosByIdPagamento(
              p.id as unknown as IdPagamentoReferencia,
            );
          return {
            pagamentoDTO: toPagamentoAdminDTO(p, now, contribuicaoNomesById),
            criadoEm: p.criadoEm,
            lancamentosDTO: lancamentos.map(toLancamentoAdminDTO),
          };
        }),
      );

      enriched.sort((a, b) => b.criadoEm.getTime() - a.criadoEm.getTime());

      return {
        pagamentos: enriched.map((e) => ({
          ...e.pagamentoDTO,
          lancamentos: e.lancamentosDTO,
        })),
      };
    }),

  /**
   * Plan 0017 / aperture-gf2t5 — pagamento-first reshape.
   *
   * Single pagamento by id, with lançamentos + webhook events inline. Powers
   * the new /admin/pagamento/:id detail page (lifted out of the contribuição
   * detail's PagamentoCard).
   *
   * Tenant guard via resolveAdminPagamentoContext (throws 404/403). Pagamento
   * not found → NOT_FOUND. Cross-tenant → FORBIDDEN.
   *
   * Returns the SAME shape as a single row from listByContribuicao /
   * listByCampanha (PagamentoWithLancamentosAdminDTO), so PagamentoCard
   * renders identically. Webhook events ride along for the new page's
   * embedded webhook trail.
   */
  findById: adminProcedure
    .input(z.object({ idPagamento: z.string() }))
    .output(
      z.object({
        pagamento: PagamentoWithLancamentosAdminDTOSchema,
        webhookEvents: z.array(WebhookEventAdminDTOSchema),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { pagamento, campanha } = await resolveAdminPagamentoContext(
        ctx,
        input.idPagamento,
      );

      // Snapshot clock for liberação derivation.
      const now = ctx.deps.clock();

      // Pre-resolve contribuição names across this pagamento's items.
      const referencedIds = new Set<string>();
      for (const item of pagamento.intencao.items) {
        if (item.tipo === "contribuicao") {
          referencedIds.add(item.idContribuicao as unknown as string);
        }
      }
      const contribuicaoNomesById = new Map<string, string>();
      await Promise.all(
        Array.from(referencedIds).map(async (id) => {
          const found = await ctx.deps.contribuicaoRepository.findById(
            id as IdContribuicao,
            { incluirArquivadas: true },
          );
          if (found) contribuicaoNomesById.set(id, found.nome);
        }),
      );
      // campanha is unused below but the resolveAdminPagamentoContext call
      // above is what enforces the tenant guard — keep it destructured to
      // silence the lint and document intent.
      void campanha;

      const lancamentos =
        await ctx.deps.livroFinanceiroRepository.findLancamentosByIdPagamento(
          pagamento.id as unknown as IdPagamentoReferencia,
        );

      const webhookRecords =
        await ctx.deps.webhookEventArchive.findByPagamentoId(pagamento.id, {
          orderBy: "received_at_asc",
        });

      const dto = toPagamentoAdminDTO(pagamento, now, contribuicaoNomesById);
      return {
        pagamento: {
          ...dto,
          lancamentos: lancamentos.map(toLancamentoAdminDTO),
        },
        webhookEvents: webhookRecords.map(toWebhookEventAdminDTO),
      };
    }),

  /**
   * aperture-4uvgf — admin refund trigger (the missing caller for B6's
   * estornarPagamento machinery; spec §10.6 requires this to be literally
   * walkable for BOTH provenances).
   *
   * This mutation is a THIN WRAPPER: every money-safety rule lives inside
   * the use-case and is NOT duplicated here — the 409 lançamento gate
   * (PagamentoEstornoLancamentoJaTransferidoError precedes every external
   * money call), the aprovado/estornado status guard, the provenance
   * routing (transacaoExterna.provedor → Stripe refund vs Inter
   * devolução), and the replay-safe already-estornado path. The only
   * authz this layer adds is adminProcedure's server-side allowlist —
   * satisfying Cipher checklist #5 (devolução callable only through the
   * existing estorno use-case behind its gate; no new public money-out
   * semantics).
   *
   * `reason` is Stripe-only (threaded to refundarPagamento); the Inter
   * path ignores it. Result carries the ACTUAL refund status — 'aceito'
   * (Stripe, synchronous), 'em_processamento' (Inter, webhook will
   * finalize), or 'devolvida' (Inter, already verified) — so the UI can
   * show truth instead of fire-and-forget. Stripe returns `aceito` only for
   * exact succeeded evidence; an accepted-but-pending refund returns
   * `em_processamento` without marking the payment or ledger terminal.
   */
  estornar: adminProcedure
    .input(
      z.object({
        idPagamento: z.string().uuid(),
        reason: z.enum(["duplicate", "fraudulent", "requested_by_customer"]).optional(),
      }),
    )
    .output(
      z.object({
        refundId: z.string(),
        refundStatus: z.enum(["aceito", "em_processamento", "devolvida"]),
        pagamentoStatus: PagamentoStatusSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // aperture-irhxi QA (Izzy/GLaDOS hold 3 — cross-PLATFORM authz gap):
      // adminProcedure only proves the CALLER is an allowlisted EuNeném
      // admin; it does NOT bind the TARGET payment to EuNeném. This engine
      // serves multiple platforms — without this guard a EuNeném admin who
      // knows a EuCasei payment UUID could move that platform's money. The
      // guard runs BEFORE any use-case / provider / repository I/O: it
      // findById's the pagamento, resolves its campanha, and throws
      // FORBIDDEN (tenant_mismatch) for non-EuNeném platforms / NOT_FOUND
      // for unknown ids — the exact check findById already uses.
      await resolveAdminPagamentoContext(ctx, input.idPagamento);
      try {
        const result = await estornarPagamento(
          {
            pagamentoRepository: ctx.deps.pagamentoRepository,
            pagamentoProvider: ctx.deps.pagamentoProvider,
            pixCobrancaProvider: ctx.deps.pixCobrancaProvider,
            pixCobrancaDevolucaoRepository: ctx.deps.pixCobrancaDevolucaoRepository,
            stripeRefundOperationRepository: ctx.deps.stripeRefundOperationRepository,
            pagamentoEventPublisher: ctx.deps.pagamentoEventPublisher,
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            clock: ctx.deps.clock,
            observability: ctx.deps.observability,
          },
          {
            idPagamento: input.idPagamento as never,
            ...(input.reason ? { reason: input.reason } : {}),
          },
        );

        return {
          refundId: result.refundId,
          refundStatus: result.refundStatus,
          pagamentoStatus: result.pagamento.status,
        };
      } catch (error: unknown) {
        if (error instanceof PagamentoNaoEncontradoError) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "pagamento_nao_encontrado",
          });
        }
        if (error instanceof PagamentoTransicaoStatusInvalidaError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "pagamento_status_invalido",
          });
        }
        if (error instanceof PagamentoEstornoLancamentoJaTransferidoError) {
          // The use-case's 409 gate: repasse money already left the house.
          throw new TRPCError({
            code: "CONFLICT",
            message: "lancamento_ja_transferido",
          });
        }
        if (error instanceof PagamentoEstornoRecusadoPeloProvedorError) {
          throw new TRPCError({
            code: "BAD_GATEWAY",
            message: "estorno_recusado_pelo_provedor",
          });
        }
        if (error instanceof PagamentoEstornoPixNaoConcluidoError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `devolucao_${error.status}`,
          });
        }
        if (error instanceof PagamentoEstornoPixVinculoInvalidoError) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "devolucao_vinculo_invalido",
          });
        }
        if (error instanceof PagamentoEstornoStripeOutcomeDesconhecidoError) {
          throw new TRPCError({ code: 'CONFLICT', message: 'estorno_stripe_em_estado_desconhecido' });
        }
        if (error instanceof PagamentoEstornoStripeVinculoInvalidoError) {
          throw new TRPCError({ code: 'CONFLICT', message: 'estorno_stripe_vinculo_invalido' });
        }
        throw error;
      }
    }),

  /**
   * aperture-s7njl — "Conciliar com extrato": recovers Inter PIX payments the
   * reconciler rejected as ATIVA_EXPIRADA although the money arrived
   * (incident 07/12). One id from the payment page, or up to
   * CONCILIACAO_EXTRATO_LOTE_MAX ids for the audit of past cases.
   *
   * THIN WRAPPER: the request carries ONLY payment ids. Eligibility, the
   * statement read (exact txid + amount + cob window, no ambiguity), the
   * rejeitado→aprovado CAS and the audit row (who/when/E2E) all live in the
   * conciliarPagamentosPixComExtrato use case. This layer adds the admin
   * allowlist, the per-payment EuNeném tenant guard (same as estornar), and
   * the authenticated operator as the audit actor — nothing typed by hand.
   */
  conciliarComExtrato: adminProcedure
    .input(
      z.object({
        idsPagamento: z.array(z.string().uuid()).min(1).max(CONCILIACAO_EXTRATO_LOTE_MAX),
      }),
    )
    .output(
      z.object({
        resultados: z.array(
          z.object({
            idPagamento: z.string(),
            resultado: z.enum([
              "aprovado",
              "ja_aprovado",
              "sem_credito",
              "inconclusivo",
              "inelegivel",
              "nao_encontrado",
              "falhou",
              "proibido",
            ]),
            motivo: z.string().nullable(),
            e2eId: z.string().nullable(),
            creditadoEm: z.string().nullable(),
          }),
        ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const reader = ctx.deps.pixExtratoReader;
      if (!reader) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "extrato_nao_configurado" });
      }
      const ids = [...new Set(input.idsPagamento)];
      const permitidos: string[] = [];
      const negados = new Map<string, "nao_encontrado" | "proibido">();
      for (const idPagamento of ids) {
        try {
          // Cross-platform guard BEFORE any provider/repository write.
          await resolveAdminPagamentoContext(ctx, idPagamento);
          permitidos.push(idPagamento);
        } catch (error: unknown) {
          if (error instanceof TRPCError && error.code === "NOT_FOUND") {
            negados.set(idPagamento, "nao_encontrado");
          } else if (error instanceof TRPCError && error.code === "FORBIDDEN") {
            negados.set(idPagamento, "proibido");
          } else {
            throw error;
          }
        }
      }
      const resultados =
        permitidos.length === 0
          ? []
          : await conciliarPagamentosPixComExtrato(
              {
                pagamentoRepository: ctx.deps.pagamentoRepository,
                pagamentoEventPublisher: ctx.deps.pagamentoEventPublisher,
                contribuicaoRepository: ctx.deps.contribuicaoRepository,
                campanhaRepository: ctx.deps.campanhaRepository,
                livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
                pixExtratoReader: reader,
                clock: ctx.deps.clock,
                observability: ctx.deps.observability,
                pixReceiptNotifier: ctx.deps.pixReceiptNotifier,
                lifecyclePaymentFinalized: ctx.deps.lifecyclePaymentFinalized,
              },
              {
                idsPagamento: permitidos,
                ator: { idUsuario: ctx.adminUsuario.id, email: ctx.adminUsuario.email },
              },
            );
      const porId = new Map(resultados.map((r) => [r.idPagamento, r]));
      return {
        resultados: ids.map((idPagamento) => {
          const negado = negados.get(idPagamento);
          const r = porId.get(idPagamento);
          if (negado || !r) {
            return {
              idPagamento,
              resultado: negado ?? ("falhou" as const),
              motivo: null,
              e2eId: null,
              creditadoEm: null,
            };
          }
          return {
            idPagamento,
            resultado: r.resultado,
            motivo:
              r.resultado === "inconclusivo"
                ? r.motivo
                : r.resultado === "inelegivel"
                  ? r.status
                  : null,
            e2eId: r.resultado === "aprovado" ? r.e2eId : null,
            creditadoEm: r.resultado === "aprovado" ? r.creditadoEm.toISOString() : null,
          };
        }),
      };
    }),

  /**
   * aperture-s7njl — statement-conciliation audit row for the payment page:
   * who approved it from the Inter statement, when, and with which E2E.
   */
  conciliacaoExtrato: adminProcedure
    .input(z.object({ idPagamento: z.string().uuid() }))
    .output(
      z.object({
        conciliacao: z
          .object({
            origem: z.enum(["reconciliador", "admin"]),
            e2eId: z.string(),
            valorCents: z.number(),
            creditadoEm: z.string(),
            statusAnterior: z.string(),
            atorEmail: z.string().nullable(),
            conciliadoEm: z.string(),
          })
          .nullable(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await resolveAdminPagamentoContext(ctx, input.idPagamento);
      const row = await ctx.deps.pagamentoRepository.findConciliacaoExtratoPix(
        input.idPagamento as never,
      );
      return {
        conciliacao: row
          ? {
              origem: row.origem,
              e2eId: row.e2eId,
              valorCents: row.valorCents,
              creditadoEm: row.creditadoEm.toISOString(),
              statusAnterior: row.statusAnterior,
              atorEmail: row.atorEmail,
              conciliadoEm: row.conciliadoEm.toISOString(),
            }
          : null,
      };
    }),

  /**
   * aperture-4uvgf — devolução status read for the refund UI. Inter
   * devoluções are ASYNC (em_processamento → the webhook's verify-then-
   * finalize flips them); this read lets the admin surface poll the
   * persisted record until a terminal state. Stripe payments have no
   * devolução row → null.
   */
  devolucaoStatus: adminProcedure
    .input(z.object({ idPagamento: z.string().uuid() }))
    .output(
      z.object({
        devolucao: z
          .object({
            status: z.enum(["em_processamento", "devolvida", "nao_realizada", "rejeitada"]),
            idDevolucao: z.string(),
            rtrId: z.string().nullable(),
            atualizadoEm: z.string(),
          })
          .nullable(),
      }),
    )
    .query(async ({ ctx, input }) => {
      // aperture-irhxi QA (hold 3): same cross-platform guard as estornar —
      // reading another platform's refund lifecycle is also a tenant leak.
      // Runs before the devolução-repository read.
      await resolveAdminPagamentoContext(ctx, input.idPagamento);
      const record = await ctx.deps.pixCobrancaDevolucaoRepository.findByPagamentoId(
        input.idPagamento as never,
      );
      if (!record) return { devolucao: null };
      return {
        devolucao: {
          status: record.status,
          idDevolucao: record.idDevolucao,
          rtrId: record.rtrId ?? null,
          atualizadoEm: record.atualizadoEm.toISOString(),
        },
      };
    }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * webhooks — payment_webhook_events trail per pagamento (aperture-2sp6m).
 *
 * Parent epic: aperture-3zxkn (operator wants webhook trails visible on
 * /admin/contribuicao/:id detail page).
 *
 * Two procedures:
 *   - `listByPagamento({ idPagamento })` — LEAN DTO array (no rawPayload,
 *     no signatureHeader). Tenant guard returns 403 on cross-plataforma.
 *   - `getEventDetail({ idEvent })` — FULL DTO including rawPayload +
 *     signatureHeader for the "Ver payload" modal. Orphan events
 *     (pagamento_id NULL) throw 403; unknown ids throw 404.
 *
 * Tenant guard: webhook event → pagamento → contribuicao → campanha →
 * idPlataforma. The helper `resolveAdminPagamentoContext` factors this
 * out — both procedures use it, and a future admin.pagamentos refactor
 * can adopt it too. Distinct from the silent-empty-array pattern in
 * pagamentos.listByContribuicao + financeiro.listByContribuicao: those
 * procedures take a contribuicao id and return empty on miss/cross-tenant
 * (matches contribuicoes.findById null behavior); these throw concrete
 * 404/403/500 so the admin UI can distinguish "no events yet" (empty
 * array, success) from "you don't have access" (403).
 * ────────────────────────────────────────────────────────────────────── */

// WebhookEventAdminDTOSchema + WebhookEventDetailDTOSchema have been hoisted
// above `pagamentosRouter` (aperture-gf2t5) — `pagamentos.findById` rides
// webhook events along on its detail payload. Declared here as comment-only
// breadcrumb so the webhook section still reads coherently.

/**
 * Resolve the admin tenant-guard chain from a `pagamentoId`. Throws:
 *   - 404 `pagamento_nao_encontrado` when the pagamento doesn't exist
 *   - 500 `dados_corrompidos` when the contribuicao/campanha chain is broken
 *   - 403 `tenant_mismatch` when the campanha is on a different plataforma
 *
 * Returns the resolved `{ pagamento, contribuicao, campanha }` triple so
 * callers can pass any of them to downstream queries without re-fetching.
 */
async function resolveAdminPagamentoContext(
  ctx: TrpcContext,
  idPagamento: string,
): Promise<{
  pagamento: Pagamento;
  contribuicao: Contribuicao;
  campanha: Campanha;
}> {
  const pagamento = await ctx.deps.pagamentoRepository.findById(
    idPagamento as never,
  );
  if (!pagamento) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "pagamento_nao_encontrado",
    });
  }
  // Plan 0016 (aperture-3htxg): tenant chain resolves via the cart-scope
  // `idCampanha` hoisted onto IntencaoPagamento root (locked decision #8 —
  // all items in a cart share one campanha). No need to drill into a
  // contribuição item; the campanha lookup short-circuits.
  const campanha = await ctx.deps.campanhaRepository.findById(
    pagamento.intencao.idCampanha,
  );
  if (!campanha) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "dados_corrompidos: campanha_nao_encontrada",
    });
  }
  if (campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "tenant_mismatch",
    });
  }
  // For callers that still want a representative contribuição (back-compat
  // surface — webhook list + event detail use the triple's campanha but
  // not the contribuicao), resolve the FIRST contribuição-tipo item.
  // Multi-item carts can have several; the first one is always present
  // (cart invariant: items.length ≥ 1 and contribuição items come before
  // the optional surcharge). When the slot has been deleted between the
  // pagamento + this read, we fall back to a placeholder contribuição
  // shape using the cart's campanha — the only datum callers might read.
  const firstContribuicaoItem = pagamento.intencao.items.find(
    (item): item is Extract<typeof item, { tipo: "contribuicao" }> =>
      item.tipo === "contribuicao",
  );
  let contribuicao: Contribuicao | undefined;
  if (firstContribuicaoItem) {
    contribuicao = await ctx.deps.contribuicaoRepository.findById(
      firstContribuicaoItem.idContribuicao as unknown as IdContribuicao,
      { incluirArquivadas: true },
    );
  }
  if (!contribuicao) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "dados_corrompidos: contribuicao_nao_encontrada",
    });
  }
  return { pagamento, contribuicao, campanha };
}

function toWebhookEventAdminDTO(record: {
  id: string;
  provider: string;
  eventType: string;
  receivedAt: Date;
  signatureValid: boolean;
  processedAt: Date | null;
  processingError: string | null;
  pagamentoId: string | null;
}): WebhookEventAdminDTO {
  return {
    id: record.id,
    provider: record.provider,
    eventType: record.eventType,
    receivedAt: record.receivedAt.toISOString(),
    signatureValid: record.signatureValid,
    processedAt: record.processedAt ? record.processedAt.toISOString() : null,
    processingError: record.processingError ?? null,
    pagamentoId: record.pagamentoId ?? null,
  };
}

const webhooksRouter = t.router({
  /**
   * All payment_webhook_events linked to a pagamento, ordered
   * `received_at ASC` (oldest first — visitor lifecycle reads top-to-
   * bottom). LEAN DTO: no rawPayload, no signatureHeader. The
   * "Ver payload" affordance fetches getEventDetail on demand.
   */
  listByPagamento: adminProcedure
    .input(z.object({ idPagamento: z.string() }))
    .output(z.object({ events: z.array(WebhookEventAdminDTOSchema) }))
    .query(async ({ ctx, input }) => {
      // Tenant guard: resolves pagamento → contribuicao → campanha →
      // plataforma. Throws 404 if pagamento missing, 403 if cross-tenant.
      await resolveAdminPagamentoContext(ctx, input.idPagamento);

      const records = await ctx.deps.webhookEventArchive.findByPagamentoId(
        input.idPagamento,
        { orderBy: "received_at_asc" },
      );
      return { events: records.map(toWebhookEventAdminDTO) };
    }),

  /**
   * Full webhook event including rawPayload + signatureHeader. Powers
   * the "Ver payload" modal on the per-pagamento webhook list.
   *
   * Lifecycle:
   *   - 404 when the event id doesn't exist
   *   - 403 when the event is orphan (pagamento_id NULL) — orphan
   *     browsing is explicitly out of scope on the per-pagamento surface
   *   - 403 when the linked pagamento's campanha is on a different
   *     plataforma
   */
  getEventDetail: adminProcedure
    .input(z.object({ idEvent: z.string() }))
    .output(z.object({ event: WebhookEventDetailDTOSchema }))
    .query(async ({ ctx, input }) => {
      const event = await ctx.deps.webhookEventArchive.findById(input.idEvent);
      if (!event) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "evento_nao_encontrado",
        });
      }
      if (event.pagamentoId === null) {
        // Orphan event — never expose via the per-pagamento surface.
        // Operator browses orphans via a separate (out-of-scope) page.
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "evento_orfao_fora_do_escopo",
        });
      }
      // Tenant guard — same chain as listByPagamento; throws 403 on
      // cross-tenant. We don't read the resolved triple here (the event
      // itself carries everything we need), but the guard is what
      // enforces the boundary.
      await resolveAdminPagamentoContext(ctx, event.pagamentoId);

      return {
        event: {
          ...toWebhookEventAdminDTO(event),
          rawPayload: event.rawPayload,
          signatureHeader: event.signatureHeader,
        },
      };
    }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * repasses — aperture-riywh (Track 3 backend).
 *
 * Admin queue + drill-down + approval for RepasseRecebedor (the 2-state
 * FSM landed in Track 1 / aperture-s03dr). Three procedures:
 *
 *   1. list({ statusFilter, cursor, limit })
 *      Cursor-paginated browse across ALL campanhas (defaults to
 *      statusFilter='solicitado' — the action queue). Each row carries
 *      campanha title + recebedor name lookups (N+1 by design — admin
 *      queue is bounded small). Returns totalCount so the UI can render
 *      "N pendentes" without exhausting pagination.
 *
 *   2. aprovar({ idRepasse, bankTransferRef })
 *      Wraps `aprovarRepasseRecebedor` use-case from Track 1.
 *      Idempotent at same terminal state. Typed errors map to TRPCError:
 *        - FinanceiroRepasseNaoEncontradoError → NOT_FOUND
 *        - FinanceiroRepasseStatusInvalidoError → CONFLICT
 *        - FinanceiroInputInvalidoError → BAD_REQUEST
 *
 *   3. show({ idRepasse })
 *      Drill-down detail: repasse summary + linked lançamentos. Each
 *      lançamento gets contribuição-aware enrichment (contribuinte
 *      name from the parent pagamento's intencao).
 *
 * Vance scaffolds the /admin/repasses UI (bead aperture-vi0hy) against
 * the schemas EXPORTED from this block. Parallel-prep per
 * specialist-delegation §9 + contract-pinning 4-layer defense.
 *
 * Supersedes aperture-09hap (admin marcarLancamentoTransferido tRPC) —
 * the approval path is now the bulk transition under aprovar, not a
 * per-lançamento flip.
 * ────────────────────────────────────────────────────────────────────── */

// aperture-vvh2j — widened to the full 7-state transfer FSM (mirrors the
// engine StatusRepasseSchema). Consumed by Vance's /admin/repasses UI.
const RepasseStatusSchema = z.enum([
  "solicitado",
  "aprovado",
  "transferindo",
  "verificando",
  "enviado_ao_banco",
  "pago",
  "falhou",
  "cancelado",
]);
export type RepasseStatus = z.infer<typeof RepasseStatusSchema>;

const RepasseAdminDTOSchema = z.object({
  idRepasse: z.string(),
  idCampanha: z.string(),
  campanhaTitulo: z.string(),
  recebedorNome: z.string().nullable(),
  amountCents: z.number().int().nonnegative(),
  numLancamentos: z.number().int().nonnegative(),
  status: RepasseStatusSchema,
  solicitadoEm: z.string(),
  aprovadoEm: z.string().nullable(),
  enviadoAoBancoEm: z.string().nullable(),
  bankTransferRef: z.string().nullable(),
  // aperture-vvh2j — automated PIX transfer fields.
  transferReferencia: z.string().nullable(),
  interCodigoSolicitacao: z.string().nullable(),
  transferAttempts: z.number().int().nonnegative(),
  lastTransferError: z.string().nullable(),
  // aperture-477nz — verificando repasse awaiting admin manual resolution.
  needsManualResolution: z.boolean(),
});
export type RepasseAdminDTO = z.infer<typeof RepasseAdminDTOSchema>;

// aperture-477nz — a persisted reconciliation candidate (chave MASKED at rest)
// for the admin detail view. The admin copies codigoSolicitacao into
// repasses.resolverManualPago to book a payment they confirm is theirs.
const RepasseReconciliacaoCandidatoDTOSchema = z.object({
  codigoSolicitacao: z.string(),
  valorCents: z.number().int().nonnegative(),
  dataMovimento: z.string().nullable(),
  chaveMascarada: z.string().nullable(),
  descricaoPix: z.string().nullable(),
});
export type RepasseReconciliacaoCandidatoDTO = z.infer<
  typeof RepasseReconciliacaoCandidatoDTOSchema
>;

// aperture-vvh2j — attempt-history row for the admin detail view.
const RepasseTransferAttemptDTOSchema = z.object({
  id: z.string(),
  attemptNo: z.number().int().nonnegative(),
  referencia: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  requestSummary: z.string().nullable(),
  outcome: z.string().nullable(),
  codigoSolicitacao: z.string().nullable(),
  error: z.string().nullable(),
  operation: z.enum(['pagar_pix', 'cancelar', 'resolver_manual', 'reenvio_inter']).nullable(),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  providerRequestId: z.string().max(128).nullable(),
  responseClass: z
    .enum([
      'accepted',
      'validation_rejection',
      'ambiguous_http',
      'pre_send_failure',
      'ambiguous_transport',
      'invalid_response',
      'local_rejection',
      'diagnostic_unavailable',
    ])
    .nullable(),
  diagnosticCode: z
    .enum([
      'invalid_pix_key',
      'invalid_amount',
      'invalid_description',
      'invalid_recipient',
      'invalid_request',
      'provider_rejection',
      'recipient_not_pix',
      'missing_reference',
      'diagnostic_unavailable',
    ])
    .nullable(),
  diagnosticField: z.enum(['pix_key', 'amount', 'description', 'recipient']).nullable(),
  diagnosticReason: z
    .enum([
      'required',
      'invalid_format',
      'out_of_range',
      'not_owned',
      'unsupported',
      'diagnostic_unavailable',
    ])
    .nullable(),
  durationMs: z.number().int().min(0).max(120_000).nullable(),
  stateBefore: RepasseStatusSchema.nullable(),
  stateAfter: RepasseStatusSchema.nullable(),
  // Private Banco Inter non-2xx body. This DTO exists only behind
  // adminProcedure plus the EuNeném campaign boundary in repasses.show.
  providerErrorBodyPrivate: z.string().max(16_384).nullable(),
  providerErrorBodyTruncated: z.boolean().nullable(),
});
export type RepasseTransferAttemptDTO = z.infer<typeof RepasseTransferAttemptDTOSchema>;

const RepasseLancamentoDetailSchema = z.object({
  idLancamento: z.string(),
  idPagamento: z.string(),
  idContribuicao: z.string(),
  amountCents: z.number().int().nonnegative(),
  contribuinteNome: z.string().nullable(),
  pagamentoCriadoEm: z.string(),
});
export type RepasseLancamentoDetail = z.infer<typeof RepasseLancamentoDetailSchema>;

const RepasseDestinationDTOSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('pix'),
    receiverId: z.string().uuid(),
    holderName: z.string().min(1).max(120),
    holderCpfMasked: z.string(),
    keyType: z.enum(['cpf', 'cnpj', 'email', 'telefone', 'aleatoria']),
    keyDisplay: z.string().min(1).max(140),
  }),
  z.object({
    method: z.literal('conta'),
    receiverId: z.string().uuid(),
    holderName: z.string().min(1).max(120),
    holderCpfMasked: z.string(),
    bankCode: z.string().regex(/^\d{3}$/),
    agency: z.string().min(1).max(10),
    agencyDigit: z.string().max(2).nullable(),
    account: z.string().min(1).max(20),
    accountDigit: z.string().min(1).max(2),
    accountType: z.enum(['cc', 'cp', 'pg', 'csl']),
  }),
]);
export type RepasseDestinationDTO = z.infer<typeof RepasseDestinationDTOSchema>;

const RepasseDetailDTOSchema = RepasseAdminDTOSchema.extend({
  // Current saved payout destination. Detail-only: it is deliberately absent
  // from list/public/receiver DTOs and remains behind adminProcedure plus the
  // EuNeném campaign boundary in repasses.show.
  destination: RepasseDestinationDTOSchema.nullable(),
  lancamentos: z.array(RepasseLancamentoDetailSchema),
  // aperture-vvh2j — transfer attempt history, attemptNo ASC.
  attempts: z.array(RepasseTransferAttemptDTOSchema),
  // aperture-477nz — persisted search candidates (masked) for manual resolution.
  candidatos: z.array(RepasseReconciliacaoCandidatoDTOSchema),
});
export type RepasseDetailDTO = z.infer<typeof RepasseDetailDTOSchema>;

function maskHolderCpf(cpf: string): string {
  const digits = cpf.replace(/\D/g, '');
  return digits.length === 11 ? `***.***.***-${digits.slice(-2)}` : '***.***.***-**';
}

function toRepasseDestinationDTO(
  receiver: Recebedor | undefined,
): RepasseDestinationDTO | null {
  if (!receiver) return null;
  const { dadosRecebedor } = receiver;
  const common = {
    receiverId: receiver.id as unknown as string,
    holderName: dadosRecebedor.nomeTitular,
    holderCpfMasked: maskHolderCpf(dadosRecebedor.cpfTitular),
  };
  if (dadosRecebedor.metodo === 'pix') {
    return {
      method: 'pix',
      ...common,
      keyType: dadosRecebedor.tipoChavePix,
      keyDisplay:
        dadosRecebedor.tipoChavePix === 'cpf'
          ? maskHolderCpf(dadosRecebedor.chavePix)
          : dadosRecebedor.chavePix,
    };
  }
  return {
    method: 'conta',
    ...common,
    bankCode: dadosRecebedor.codigoBanco,
    agency: dadosRecebedor.agencia,
    agencyDigit: dadosRecebedor.agenciaDigito,
    account: dadosRecebedor.conta,
    accountDigit: dadosRecebedor.contaDigito,
    accountType: dadosRecebedor.tipoConta,
  };
}

const RepassesListInputSchema = z.object({
  statusFilter: RepasseStatusSchema.or(z.literal("all")).default("solicitado"),
  cursor: z.string().nullable(),
  limit: z.number().int().min(1).max(100).default(20),
});

const RepassesListOutputSchema = z.object({
  rows: z.array(RepasseAdminDTOSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().min(0),
});

const RepassesAprovarInputSchema = z.object({
  idRepasse: z.string().uuid(),
  bankTransferRef: z.string().min(1).max(255).nullable().default(null),
});

const RepassesAprovarOutputSchema = z.object({
  idRepasse: z.string(),
  aprovadoEm: z.string(),
  numLancamentosTransferidos: z.number().int().nonnegative(),
  totalCents: z.number().int().nonnegative(),
});

const RepassesShowInputSchema = z.object({
  idRepasse: z.string().uuid(),
});

const RepassesShowOutputSchema = z.object({
  repasse: RepasseDetailDTOSchema.nullable(),
});

function toRepasseAdminDTO(
  repasse: {
    id: string;
    idCampanha: string;
    amountCents: number;
    status: RepasseStatus;
    solicitadoEm: Date;
    aprovadoEm: Date | null;
    enviadoAoBancoEm: Date | null;
    bankTransferRef: string | null;
    transferReferencia: string | null;
    interCodigoSolicitacao: string | null;
    transferAttempts: number;
    lastTransferError: string | null;
    needsManualResolution: boolean;
  },
  campanhaTitulo: string,
  recebedorNome: string | null,
  numLancamentos: number,
): RepasseAdminDTO {
  return {
    idRepasse: repasse.id,
    idCampanha: repasse.idCampanha,
    campanhaTitulo,
    recebedorNome,
    amountCents: repasse.amountCents as unknown as number,
    numLancamentos,
    status: repasse.status,
    solicitadoEm: repasse.solicitadoEm.toISOString(),
    aprovadoEm: repasse.aprovadoEm?.toISOString() ?? null,
    enviadoAoBancoEm: repasse.enviadoAoBancoEm?.toISOString() ?? null,
    bankTransferRef: repasse.bankTransferRef,
    transferReferencia: repasse.transferReferencia,
    interCodigoSolicitacao: repasse.interCodigoSolicitacao,
    transferAttempts: repasse.transferAttempts,
    lastTransferError: repasse.lastTransferError,
    needsManualResolution: repasse.needsManualResolution,
  };
}

const LocalDateSchema = z
  .string()
  .length(10)
  .refine(isLocalDate, { message: "data_invalida" });

/** aperture-9nmdo — um resgate aceito pelo banco (linha da tela de resgates). */
const ResgateEfetuadoSchema = z.object({
  idRepasse: z.string(),
  idCampanha: z.string(),
  campanhaTitulo: z.string(),
  recebedorNome: z.string().nullable(),
  amountCents: z.number().int(),
  status: z.string(),
  metodo: z.enum(["inter", "manual"]),
  bankTransferRef: z.string().nullable(),
  efetuadoEm: z.string(),
});

function toResgateEfetuadoDTO(r: ResgateEfetuado): z.infer<typeof ResgateEfetuadoSchema> {
  return {
    idRepasse: r.idRepasse,
    idCampanha: r.idCampanha,
    campanhaTitulo: r.campanhaTitulo,
    recebedorNome: r.recebedorNome,
    amountCents: r.amountCents,
    status: r.status,
    metodo: r.metodo,
    bankTransferRef: r.bankTransferRef,
    efetuadoEm: r.efetuadoEm.toISOString(),
  };
}

const repassesRouter = t.router({
  /**
   * aperture-9nmdo — filtro de período da tela de resgates: os resgates
   * aceitos pelo banco em [de, ate), pela MESMA consulta das saídas do
   * Fluxo de caixa (server/admin-caixa.ts). Leitura pura.
   */
  efetuados: adminProcedure
    .input(z.object({ de: LocalDateSchema, ate: LocalDateSchema }))
    .output(z.object({ resgates: z.array(ResgateEfetuadoSchema), totalCents: z.number().int() }))
    .query(async ({ ctx, input }) => {
      try {
        const resgates = await listarResgatesEfetuados(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          ...input,
        });
        return {
          resgates: resgates.map(toResgateEfetuadoDTO),
          totalCents: resgates.reduce((a, r) => a + r.amountCents, 0),
        };
      } catch (error: unknown) {
        if (error instanceof InvalidCaixaPeriodoError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    }),

  list: adminProcedure
    .input(RepassesListInputSchema)
    .output(RepassesListOutputSchema)
    .query(async ({ ctx, input }) => {
      const { repasses, nextCursor, totalCount } =
        await ctx.deps.livroFinanceiroRepository.findRepassesPaginated({
          statusFilter: input.statusFilter,
          cursor: input.cursor,
          limit: input.limit,
        });

      const rows: RepasseAdminDTO[] = (
        await Promise.all(
          repasses.map(async (r) => {
            const campanha = await ctx.deps.campanhaRepository.findById(
              r.idCampanha as IdCampanha,
            );
            // Tenant filter — defensive across plataformas.
            if (campanha && campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
              return null;
            }
            const titulo = campanha?.titulo ?? "(campanha removida)";
            const recebedorAtivo =
              await ctx.deps.recebedorRepository.findAtivoByCampanhaId(
                r.idCampanha as IdCampanha,
              );
            const recebedorNome =
              recebedorAtivo?.dadosRecebedor.nomeTitular ?? null;
            const linked =
              await ctx.deps.livroFinanceiroRepository.findLancamentosByIdRepasse(
                r.id,
              );
            return toRepasseAdminDTO(r, titulo, recebedorNome, linked.length);
          }),
        )
      ).filter((row): row is RepasseAdminDTO => row !== null);

      return { rows, nextCursor, totalCount };
    }),

  aprovar: adminProcedure
    .input(RepassesAprovarInputSchema)
    .output(RepassesAprovarOutputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const result = await aprovarRepasseRecebedor(
          {
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            clock: ctx.deps.clock,
            observability: ctx.deps.observability,
            // aperture-vvh2j — approve now transactionally enqueues the
            // executar job on the FSM-write's connection (approve = pay).
            repasseJobEnqueuer: ctx.deps.repasseJobEnqueuer,
          },
          {
            idRepasse: input.idRepasse as never,
            bankTransferRef: input.bankTransferRef,
          },
        );

        return {
          idRepasse: result.repasse.id,
          aprovadoEm: (
            result.repasse.aprovadoEm ?? ctx.deps.clock()
          ).toISOString(),
          numLancamentosTransferidos: result.lancamentosAfetados,
          totalCents: result.repasse.amountCents as unknown as number,
        };
      } catch (error: unknown) {
        if (error instanceof FinanceiroContestacaoMedError) throw new TRPCError({code: "CONFLICT", message: error.message});
        if (error instanceof FinanceiroRepasseNaoEncontradoError) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "repasse_nao_encontrado",
          });
        }
        if (error instanceof FinanceiroRepasseStatusInvalidoError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "repasse_status_invalido",
          });
        }
        if (error instanceof FinanceiroInputInvalidoError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }
    }),

  show: adminProcedure
    .input(RepassesShowInputSchema)
    .output(RepassesShowOutputSchema)
    .query(async ({ ctx, input }) => {
      const repasse = await ctx.deps.livroFinanceiroRepository.findRepasseById(
        input.idRepasse as never,
      );
      if (!repasse) return { repasse: null };

      const campanha = await ctx.deps.campanhaRepository.findById(
        repasse.idCampanha as IdCampanha,
      );
      if (!campanha || campanha.idPlataforma !== ID_PLATAFORMA_EUNENEM) {
        return { repasse: null };
      }
      const recebedorAtivo =
        await ctx.deps.recebedorRepository.findAtivoByCampanhaId(
          repasse.idCampanha as IdCampanha,
        );
      const linked =
        await ctx.deps.livroFinanceiroRepository.findLancamentosByIdRepasse(
          repasse.id,
        );

      const lancamentos: RepasseLancamentoDetail[] = await Promise.all(
        linked.map(async (l) => {
          const pagamento = await ctx.deps.pagamentoRepository.findById(
            l.idPagamento as never,
          );
          const contribuinteNome =
            pagamento?.intencao.contribuinte?.nome ?? null;
          const pagamentoCriadoEm = (
            pagamento?.criadoEm ?? l.criadoEm
          ).toISOString();
          return {
            idLancamento: l.id,
            idPagamento: l.idPagamento,
            idContribuicao: l.idContribuicao,
            amountCents: l.amountCents as unknown as number,
            contribuinteNome,
            pagamentoCriadoEm,
          };
        }),
      );

      const attemptRows =
        await ctx.deps.livroFinanceiroRepository.findTransferAttemptsByRepasseId(
          input.idRepasse as never,
        );
      const attempts: RepasseTransferAttemptDTO[] = attemptRows.map((a) => ({
        id: a.id,
        attemptNo: a.attemptNo,
        referencia: a.referencia,
        startedAt: a.startedAt.toISOString(),
        finishedAt: a.finishedAt?.toISOString() ?? null,
        requestSummary: a.requestSummary,
        outcome: a.outcome,
        codigoSolicitacao: a.codigoSolicitacao,
        error: a.error,
        operation: a.operation,
        httpStatus: a.httpStatus,
        providerRequestId: a.providerRequestId,
        responseClass: a.responseClass,
        diagnosticCode: a.diagnosticCode,
        diagnosticField: a.diagnosticField,
        diagnosticReason: a.diagnosticReason,
        durationMs: a.durationMs,
        stateBefore: a.stateBefore,
        stateAfter: a.stateAfter,
        providerErrorBodyPrivate: a.providerErrorBodyPrivate,
        providerErrorBodyTruncated: a.providerErrorBodyTruncated,
      }));

      // aperture-477nz — persisted search-reconciliation candidates (chave
      // MASKED at rest). The admin reads these and copies a codigoSolicitacao
      // into repasses.resolverManualPago to book a payment they confirm is ours.
      const candidatoRows =
        await ctx.deps.livroFinanceiroRepository.findCandidatosByRepasseId(
          input.idRepasse as never,
        );
      const candidatos: RepasseReconciliacaoCandidatoDTO[] = candidatoRows.map(
        (c) => ({
          codigoSolicitacao: c.codigoSolicitacao,
          valorCents: c.valorCents,
          dataMovimento: c.dataMovimento,
          chaveMascarada: c.chaveMascarada,
          descricaoPix: c.descricaoPix,
        }),
      );

      const detailDTO: RepasseDetailDTO = {
        ...toRepasseAdminDTO(
          repasse,
          campanha.titulo,
          recebedorAtivo?.dadosRecebedor.nomeTitular ?? null,
          linked.length,
        ),
        destination: toRepasseDestinationDTO(recebedorAtivo),
        lancamentos,
        attempts,
        candidatos,
      };

      return { repasse: detailDTO };
    }),

  /**
   * cancelar({ idRepasse }) — aperture-vvh2j. The ONLY claim-release path:
   * transitions a `falhou` repasse to `cancelado`, freeing its lançamentos
   * back to the recebedor's disponivel bucket. Acting admin recorded on the
   * audit trail (canceladoPor). Typed errors map like aprovar:
   *   - FinanceiroRepasseNaoEncontradoError → NOT_FOUND
   *   - FinanceiroRepasseStatusInvalidoError → CONFLICT (só cancela um `falhou`)
   *   - FinanceiroInputInvalidoError → BAD_REQUEST
   */
  cancelar: adminProcedure
    .input(z.object({ idRepasse: z.string().uuid() }))
    .output(
      z.object({
        idRepasse: z.string(),
        status: z.string(),
        numLancamentosLiberados: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Acting admin's email for the audit trail — resolved the same way the
      // adminMiddleware gate does (central session resolver).
      const { usuario } = await resolverUsuarioAutenticado(
        ctx.deps,
        ctx.headers,
      );
      try {
        const result = await cancelarRepasseRecebedor(
          {
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            clock: ctx.deps.clock,
            observability: ctx.deps.observability,
          },
          {
            idRepasse: input.idRepasse,
            canceladoPor: usuario.email,
          },
        );

        return {
          idRepasse: result.repasse.id,
          status: result.repasse.status,
          numLancamentosLiberados: result.lancamentosLiberados,
        };
      } catch (error: unknown) {
        if (error instanceof FinanceiroContestacaoMedError) throw new TRPCError({code: "CONFLICT", message: error.message});
        if (error instanceof FinanceiroRepasseNaoEncontradoError) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "repasse_nao_encontrado",
          });
        }
        if (error instanceof FinanceiroRepasseStatusInvalidoError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "só é possível cancelar um repasse em falhou",
          });
        }
        if (error instanceof FinanceiroInputInvalidoError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }
    }),

  /**
   * retry({ idRepasse }) — aperture-vvh2j. Re-enqueues the executar job for a
   * `falhou` repasse (reusing its stable transferReferencia). Only a `falhou`
   * repasse is retryable. Same error mapping as cancelar; StatusInvalido →
   * CONFLICT for a non-`falhou` repasse.
   */
  retry: adminProcedure
    .input(z.object({ idRepasse: z.string().uuid() }))
    .output(
      z.object({
        idRepasse: z.string(),
        status: z.string(),
        transferAttempts: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const result = await retentarTransferenciaRepasse(
          {
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            repasseJobEnqueuer: ctx.deps.repasseJobEnqueuer,
            observability: ctx.deps.observability,
          },
          {
            idRepasse: input.idRepasse,
          },
        );

        return {
          idRepasse: result.repasse.id,
          status: result.repasse.status,
          transferAttempts: result.repasse.transferAttempts,
        };
      } catch (error: unknown) {
        if (error instanceof FinanceiroContestacaoMedError) throw new TRPCError({code: "CONFLICT", message: error.message});
        if (error instanceof FinanceiroRepasseNaoEncontradoError) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "repasse_nao_encontrado",
          });
        }
        if (error instanceof FinanceiroRepasseStatusInvalidoError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "só é possível retentar um repasse em falhou",
          });
        }
        if (error instanceof FinanceiroInputInvalidoError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }
    }),

  /**
   * reenviarPeloInter({ idRepasse, motivo }) — aperture-mno2s. "Enviar pelo
   * Inter agora": admin-only, never automatic. For a `conta` repasse approved
   * by the old manual path (ledger stamped transferido, zero send attempts, no
   * bank reference): un-stamps the ledger and enqueues the real Inter send.
   * Any attempt or bank reference ⇒ CONFLICT, nothing changes. The acting
   * admin and motivo land on the attempt audit trail.
   */
  /** Informational extrato lookup for the resend screen — never blocks. */
  candidatosReenvio: adminProcedure
    .input(z.object({ idRepasse: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      try {
        const r = await consultarCandidatosReenvio(
          {
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            transferenciaProvider: ctx.deps.transferenciaProvider,
            clock: ctx.deps.clock,
          },
          input.idRepasse as never,
        );
        return { disponivel: r.disponivel, candidatos: [...r.candidatos] };
      } catch {
        return { disponivel: false, candidatos: [] };
      }
    }),

  reenviarPeloInter: adminProcedure
    .input(
      z.object({
        idRepasse: z.string().uuid(),
        motivo: z.string().trim().max(1000).optional(),
      }),
    )
    .output(z.object({ idRepasse: z.string(), status: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { usuario } = await resolverUsuarioAutenticado(ctx.deps, ctx.headers);
      try {
        const result = await reenviarRepasseContaPeloInter(
          {
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            repasseJobEnqueuer: ctx.deps.repasseJobEnqueuer,
            transferenciaProvider: ctx.deps.transferenciaProvider,
            clock: ctx.deps.clock,
            observability: ctx.deps.observability,
          },
          {
            idRepasse: input.idRepasse,
            ...(input.motivo ? { motivo: input.motivo } : {}),
            solicitadoPor: usuario.email,
          },
        );
        return { idRepasse: result.repasse.id, status: result.repasse.status };
      } catch (error: unknown) {
        if (error instanceof FinanceiroContestacaoMedError) throw new TRPCError({code: "CONFLICT", message: error.message});
        if (error instanceof FinanceiroRepasseNaoEncontradoError) {
          throw new TRPCError({ code: "NOT_FOUND", message: "repasse_nao_encontrado" });
        }
        if (error instanceof FinanceiroRepasseReenvioInelegivelError) {
          throw new TRPCError({ code: "CONFLICT", message: mensagemReenvioInelegivel(error) });
        }
        if (error instanceof FinanceiroInputInvalidoError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    }),

  /**
   * resolverManualPago({ idRepasse, codigoSolicitacao }) — aperture-477nz.
   * The admin CONFIRMED that one of the persisted reconciliation candidates is
   * ours and supplies its Inter codigoSolicitacao. Books IDENTICALLY to the
   * auto-pago path (stamps transferido_em on the linked lançamentos + audit
   * row carrying the acting admin). Legal ONLY from a `verificando` repasse
   * flagged `needsManualResolution`; any other state is an idempotent no-op
   * (the repository's concurrency guard) that returns the current status —
   * the frontend re-reads and shows the actual resolution. Acting admin's
   * email is recorded on the audit trail (resolvidoPor). NOT_FOUND if the
   * repasse doesn't exist.
   */
  resolverManualPago: adminProcedure
    .input(
      z.object({
        idRepasse: z.string().uuid(),
        codigoSolicitacao: z.string().trim().min(1).max(255).optional(),
        motivo: z.string().trim().max(1000).optional(),
      }),
    )
    .output(
      z.object({
        idRepasse: z.string(),
        status: z.string(),
        needsManualResolution: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { usuario } = await resolverUsuarioAutenticado(
        ctx.deps,
        ctx.headers,
      );
      try {
        const result = await resolverManualPagoRepasse(
          {
            livroFinanceiroRepository: ctx.deps.livroFinanceiroRepository,
            clock: ctx.deps.clock,
            observability: ctx.deps.observability,
          },
          {
            idRepasse: input.idRepasse,
            ...(input.codigoSolicitacao ? { interCodigoSolicitacao: input.codigoSolicitacao } : {}),
            ...(input.motivo ? { motivo: input.motivo } : {}),
            resolvidoPor: usuario.email,
          },
        );

        return {
          idRepasse: result.repasse.id,
          status: result.repasse.status,
          needsManualResolution: result.repasse.needsManualResolution,
        };
      } catch (error: unknown) {
        if (error instanceof FinanceiroContestacaoMedError) throw new TRPCError({code: "CONFLICT", message: error.message});
        if (error instanceof FinanceiroRepasseNaoEncontradoError) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "repasse_nao_encontrado",
          });
        }
        if (error instanceof FinanceiroRepasseStatusInvalidoError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "repasse_status_invalido",
          });
        }
        if (error instanceof FinanceiroInputInvalidoError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }
    }),

  /**
   * resolverManualFalhou({ idRepasse }) — aperture-477nz. The admin ASSERTS no
   * payment was made (a positive no-payment assertion). Transitions to
   * `falhou`; no money moves. From `falhou` the admin can retry or cancelar.
   * Legal ONLY from a `verificando` repasse flagged `needsManualResolution`;
   * any other state is an idempotent no-op returning the current status. Acting
   * admin recorded on the audit trail. NOT_FOUND if the repasse doesn't exist.
   */
  // Retired unsafe assertion path: callers must inspect fresh bank evidence.
  resolverManualFalhou: adminProcedure
    .input(z.object({ idRepasse: z.string().uuid() }))
    .mutation(() => { throw new TRPCError({ code: "BAD_REQUEST", message: "Use a consulta de recuperação antes de retentar" }); }),
  consultarRecuperacao: adminProcedure
    .input(z.object({ idRepasse: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      try { return await consultarRecuperacaoRepasse(ctx.deps, input.idRepasse); }
      catch (error) {
        if (error instanceof FinanceiroInputInvalidoError) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        throw error;
      }
    }),
  recuperar: adminProcedure.input(RecoveryInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { usuario } = await resolverUsuarioAutenticado(ctx.deps, ctx.headers);
      try {
        const result = await recuperarRepasse(ctx.deps, input, usuario.email);
        return { idRepasse: result.repasse.id, status: result.repasse.status };
      } catch (error) {
        if (error instanceof FinanceiroRepasseNaoEncontradoError) throw new TRPCError({ code: "NOT_FOUND", message: "Repasse não encontrado." });
        if (error instanceof FinanceiroInputInvalidoError) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        throw error;
      }
    }),

});

/* ─────────────────────────────────────────────────────────────────────────
 * admin.catalog — editable catalogue administration (aperture-d4pmw).
 *
 * The repository persists full records, so this transport layer owns input
 * validation, server-generated identifiers, patch semantics and timestamps.
 * Every procedure uses the existing adminProcedure security boundary above.
 * ────────────────────────────────────────────────────────────────────── */

const UuidSchema = z.string().uuid();
const IsoDateSchema = z.string().datetime();
const POSTGRES_INTEGER_MAX = 2_147_483_647;
const SafePositiveIntegerSchema = z
  .number()
  .int()
  .min(1)
  .max(POSTGRES_INTEGER_MAX);
const NonNegativeIntegerSchema = z
  .number()
  .int()
  .min(0)
  .max(POSTGRES_INTEGER_MAX);
const ProductNameSchema = z.string().trim().min(1).max(200);
const ListNameSchema = z.string().trim().min(1).max(200);
const CategoryLabelSchema = z.string().trim().min(1).max(120);
const DescriptionSchema = z.string().trim().max(2_000);
const EmojiSchema = z.string().trim().min(1).max(32);
const BG_COLOR_TOKENS = [
  "var(--blue)",
  "var(--blue-soft)",
  "var(--cream-2)",
  "var(--lilac-soft)",
  "var(--pink-soft)",
  "var(--yellow-soft)",
] as const;
const BgColorInputSchema = z.enum(BG_COLOR_TOKENS);
const BgColorOutputSchema = z
  .string()
  .refine((value) => (BG_COLOR_TOKENS as readonly string[]).includes(value));
const ImageUrlSchema = z.string().min(1).max(2048);

const CategoriaSlugSchema = z
  .string()
  .max(80)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "slug deve usar somente minúsculas, números e hífens",
  )
  .refine((value) => value !== "personalizado", {
    message: "slug reservado",
  });

const ProdutoAdminDTOSchema = z.object({
  id: UuidSchema,
  idLegado: z.string().nullable(),
  nome: z.string().min(1).max(200),
  precoCents: SafePositiveIntegerSchema,
  quantidadeSugerida: SafePositiveIntegerSchema,
  emoji: z.string().min(1).max(32),
  bgColor: BgColorOutputSchema,
  idCategoria: UuidSchema,
  position: NonNegativeIntegerSchema,
  imageUrl: ImageUrlSchema.nullable(),
  ativo: z.boolean(),
  criadoEm: IsoDateSchema,
  atualizadoEm: IsoDateSchema,
});

const CategoriaAdminDTOSchema = z.object({
  id: UuidSchema,
  slug: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  position: NonNegativeIntegerSchema,
  quantidadeProdutos: NonNegativeIntegerSchema,
  criadoEm: IsoDateSchema,
});

const ListaAdminDTOSchema = z.object({
  id: UuidSchema,
  slug: z.string().max(80).nullable(),
  nome: z.string().min(1).max(200),
  descricao: DescriptionSchema.nullable(),
  imageUrl: ImageUrlSchema.nullable(),
  position: NonNegativeIntegerSchema,
  ativo: z.boolean(),
  aplicarCampanhaInicial: z.boolean(),
  quantidadeItens: NonNegativeIntegerSchema,
  criadoEm: IsoDateSchema,
  atualizadoEm: IsoDateSchema,
});

const ListaAdminDetailDTOSchema = ListaAdminDTOSchema.extend({
  items: z.array(
    z.object({
      idProduto: UuidSchema,
      quantidade: SafePositiveIntegerSchema,
      position: NonNegativeIntegerSchema,
    }),
  ),
});

function requireCatalogImageUrlWritable(
  ctx: Pick<TrpcContext, "deps">,
  value: string | null | undefined,
): void {
  if (
    value !== null &&
    value !== undefined &&
    !isCatalogImageUrlWritable(value, ctx.deps.objectStorage)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "imageUrl deve apontar para um ativo local ou upload gerenciado do catálogo.",
    });
  }
}

function requireCatalogImageUrlReadable(
  ctx: Pick<TrpcContext, "deps">,
  value: string | null,
): void {
  if (
    value !== null &&
    !isCatalogImageUrlReadable(value, ctx.deps.objectStorage)
  ) {
    throw new Error("stored catalog image URL violates the read policy");
  }
}

function produtoAdminDTO(
  ctx: Pick<TrpcContext, "deps">,
  produto: CatalogoProduto,
) {
  requireCatalogImageUrlReadable(ctx, produto.imageUrl);
  return {
    id: produto.id,
    idLegado: produto.idLegado,
    nome: produto.nome,
    precoCents: produto.precoCents,
    quantidadeSugerida: produto.quantidadeSugerida,
    emoji: produto.emoji,
    bgColor: produto.bgColor,
    idCategoria: produto.idCategoria,
    position: produto.position,
    imageUrl: produto.imageUrl,
    ativo: produto.ativo,
    criadoEm: produto.criadoEm.toISOString(),
    atualizadoEm: produto.atualizadoEm.toISOString(),
  };
}

function categoriaAdminDTO(
  categoria: CatalogoCategoria,
  quantidadeProdutos: number,
) {
  return {
    id: categoria.id,
    slug: categoria.slug,
    label: categoria.label,
    position: categoria.position,
    quantidadeProdutos,
    criadoEm: categoria.criadoEm.toISOString(),
  };
}

function listaAdminDTO(
  ctx: Pick<TrpcContext, "deps">,
  lista: CatalogoLista,
  quantidadeItens: number,
) {
  requireCatalogImageUrlReadable(ctx, lista.imageUrl);
  return {
    id: lista.id,
    slug: lista.slug,
    nome: lista.nome,
    descricao: lista.descricao,
    imageUrl: lista.imageUrl,
    position: lista.position,
    ativo: lista.ativo,
    aplicarCampanhaInicial: lista.aplicarCampanhaInicial,
    quantidadeItens,
    criadoEm: lista.criadoEm.toISOString(),
    atualizadoEm: lista.atualizadoEm.toISOString(),
  };
}

function catalogNotFound(message: string): TRPCError {
  return new TRPCError({ code: "NOT_FOUND", message });
}

function catalogMutationError(error: unknown): unknown {
  if (
    error instanceof CatalogoInitialCampaignDefaultInvalidError ||
    error instanceof InitialCampaignGiftTemplateInvalidError
  ) {
    return new TRPCError({
      code: "CONFLICT",
      message:
        "A lista padrão da campanha inicial precisa ficar ativa e conter de 1 a 50 itens válidos.",
    });
  }
  return error;
}

interface CatalogAuditSpec {
  readonly action: string;
  readonly targetType: "produto" | "categoria" | "lista" | "object";
  readonly targetId: string | null;
  readonly metadata?: CatalogoAuditJsonObject;
}

function failureCode(error: unknown): string {
  return error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR";
}

async function withCatalogAudit<T>(
  ctx: Pick<TrpcContext, "deps"> & {
    readonly adminUsuario: { readonly id: string };
  },
  spec: CatalogAuditSpec,
  operation: () => Promise<T>,
  successMetadata?: (result: T) => CatalogoAuditJsonObject,
): Promise<T> {
  const requestId = randomUUID();
  const common = {
    requestId,
    actorUsuarioId: ctx.adminUsuario.id,
    action: spec.action,
    targetType: spec.targetType,
    targetId: spec.targetId,
  } as const;

  await ctx.deps.catalogoAdminAudit.append({
    ...common,
    phase: "requested",
    metadata: spec.metadata ?? {},
  });

  let result: T;
  try {
    result = await operation();
  } catch (error: unknown) {
    const mappedError = catalogMutationError(error);
    await ctx.deps.catalogoAdminAudit.append({
      ...common,
      phase: "failed",
      metadata: {
        ...(spec.metadata ?? {}),
        failureCode: failureCode(mappedError),
      },
    });
    throw mappedError;
  }

  // This append intentionally sits outside the operation catch. If the side
  // effect completed but the terminal audit write fails, the durable
  // `requested` row remains visibly incomplete; recording `failed` would lie
  // about the domain outcome.
  await ctx.deps.catalogoAdminAudit.append({
    ...common,
    phase: "succeeded",
    metadata: {
      ...(spec.metadata ?? {}),
      ...(successMetadata?.(result) ?? {}),
    },
  });
  return result;
}

const CreateProductInputSchema = z
  .object({
    nome: ProductNameSchema,
    precoCents: ValorUnitarioPresenteWriteSchema,
    quantidadeSugerida: SafePositiveIntegerSchema.default(1),
    emoji: EmojiSchema,
    bgColor: BgColorInputSchema,
    idCategoria: UuidSchema,
    imageUrl: ImageUrlSchema.nullable().optional().default(null),
  })
  .strict();

const UpdateProductInputSchema = z
  .object({
    id: UuidSchema,
    nome: ProductNameSchema.optional(),
    precoCents: ValorUnitarioPresenteWriteSchema.optional(),
    quantidadeSugerida: SafePositiveIntegerSchema.optional(),
    emoji: EmojiSchema.optional(),
    bgColor: BgColorInputSchema.optional(),
    idCategoria: UuidSchema.optional(),
    imageUrl: ImageUrlSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.nome !== undefined ||
      input.precoCents !== undefined ||
      input.quantidadeSugerida !== undefined ||
      input.emoji !== undefined ||
      input.bgColor !== undefined ||
      input.idCategoria !== undefined ||
      input.imageUrl !== undefined,
    "ao menos um campo deve ser informado",
  );

const UpdateListInputSchema = z
  .object({
    id: UuidSchema,
    nome: ListNameSchema.optional(),
    descricao: DescriptionSchema.nullable().optional(),
    imageUrl: ImageUrlSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.nome !== undefined ||
      input.descricao !== undefined ||
      input.imageUrl !== undefined,
    "ao menos um campo deve ser informado",
  );

const catalogRouter = t.router({
  listProducts: adminProcedure
    .input(
      z
        .object({
          search: z.string().max(200).optional(),
          idCategoria: UuidSchema.optional(),
          includeInactive: z.boolean().default(false),
          page: z.number().int().min(1).max(100_000).default(1),
          pageSize: z.number().int().min(1).max(100).default(20),
        })
        .strict()
        .default({ includeInactive: false, page: 1, pageSize: 20 }),
    )
    .output(
      z.object({
        products: z.array(ProdutoAdminDTOSchema),
        total: NonNegativeIntegerSchema,
      }),
    )
    .query(async ({ ctx, input }) => {
      const result = await ctx.deps.catalogoRepository.findProdutosPage({
        search: input.search,
        idCategoria: input.idCategoria,
        includeInactive: input.includeInactive,
        offset: (input.page - 1) * input.pageSize,
        limit: input.pageSize,
      });
      return {
        products: result.items.map(({ produto }) =>
          produtoAdminDTO(ctx, produto),
        ),
        total: result.total,
      };
    }),

  createProduct: adminProcedure
    .input(CreateProductInputSchema)
    .output(ProdutoAdminDTOSchema)
    .mutation(async ({ ctx, input }) => {
      requireCatalogImageUrlWritable(ctx, input.imageUrl);
      const produtoId = randomUUID();
      return withCatalogAudit(
        ctx,
        {
          action: "catalog.product.create",
          targetType: "produto",
          targetId: produtoId,
          metadata: { idCategoria: input.idCategoria },
        },
        async () => {
          const categoria =
            await ctx.deps.catalogoRepository.findCategoriaById(
              input.idCategoria,
            );
          if (!categoria) throw catalogNotFound("Categoria não encontrada.");

          const now = ctx.deps.clock();
          const produto: CatalogoProduto = {
            id: produtoId,
            idLegado: null,
            nome: input.nome,
            precoCents: input.precoCents,
            quantidadeSugerida: input.quantidadeSugerida,
            emoji: input.emoji,
            bgColor: input.bgColor,
            idCategoria: input.idCategoria,
            position:
              await ctx.deps.catalogoRepository.findNextProdutoPosition(
                input.idCategoria,
              ),
            imageUrl: input.imageUrl,
            // aperture: the admin UI no longer exposes popularidade (operator
            // request, 2026-07-30). The domain field + DB column stay — new
            // products simply carry null. The customer read path
            // (catalogo-router popularity mapping) is untouched.
            popularidade: null,
            ativo: true,
            criadoEm: now,
            atualizadoEm: now,
          };
          await ctx.deps.catalogoRepository.createProduto(produto);
          return produtoAdminDTO(ctx, produto);
        },
      );
    }),

  updateProduct: adminProcedure
    .input(UpdateProductInputSchema)
    .output(ProdutoAdminDTOSchema)
    .mutation(async ({ ctx, input }) => {
      return withCatalogAudit(
        ctx,
        {
          action: "catalog.product.update",
          targetType: "produto",
          targetId: input.id,
          metadata: {
            fields: Object.keys(input)
              .filter((field) => field !== "id" && field !== "imageUrl")
              .sort(),
            imageUrlSupplied: input.imageUrl !== undefined,
          },
        },
        async () => {
          const existing = await ctx.deps.catalogoRepository.findProdutoById(
            input.id,
          );
          if (!existing) throw catalogNotFound("Produto não encontrado.");

          const imageUrlChanged =
            input.imageUrl !== undefined &&
            input.imageUrl !== existing.imageUrl;
          if (imageUrlChanged) {
            requireCatalogImageUrlWritable(ctx, input.imageUrl);
          }

          const categoryChanged =
            input.idCategoria !== undefined &&
            input.idCategoria !== existing.idCategoria;
          if (categoryChanged) {
            const categoria =
              await ctx.deps.catalogoRepository.findCategoriaById(
                input.idCategoria as string,
              );
            if (!categoria) throw catalogNotFound("Categoria não encontrada.");
          }

          const idCategoria = input.idCategoria ?? existing.idCategoria;
          const produto = await ctx.deps.catalogoRepository.updateProduto(
            input.id,
            {
              ...(input.nome !== undefined ? { nome: input.nome } : {}),
              ...(input.precoCents !== undefined
                ? { precoCents: input.precoCents }
                : {}),
              ...(input.quantidadeSugerida !== undefined
                ? { quantidadeSugerida: input.quantidadeSugerida }
                : {}),
              ...(input.emoji !== undefined ? { emoji: input.emoji } : {}),
              ...(input.bgColor !== undefined
                ? { bgColor: input.bgColor }
                : {}),
              ...(input.idCategoria !== undefined ? { idCategoria } : {}),
              ...(categoryChanged
                ? {
                    position:
                      await ctx.deps.catalogoRepository.findNextProdutoPosition(
                        idCategoria,
                      ),
                  }
                : {}),
              ...(imageUrlChanged
                ? { imageUrl: input.imageUrl }
                : {}),
              atualizadoEm: ctx.deps.clock(),
            },
          );
          if (!produto) throw catalogNotFound("Produto não encontrado.");
          return produtoAdminDTO(ctx, produto);
        },
      );
    }),

  setProductAtivo: adminProcedure
    .input(z.object({ id: UuidSchema, ativo: z.boolean() }).strict())
    .output(ProdutoAdminDTOSchema)
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.product.set_active",
          targetType: "produto",
          targetId: input.id,
          metadata: { ativo: input.ativo },
        },
        async () => {
          const produto = await ctx.deps.catalogoRepository.updateProduto(
            input.id,
            {
              ativo: input.ativo,
              atualizadoEm: ctx.deps.clock(),
            },
          );
          if (!produto) throw catalogNotFound("Produto não encontrado.");
          return produtoAdminDTO(ctx, produto);
        },
      ),
    ),

  listCategories: adminProcedure
    .input(z.object({}).strict().optional())
    .output(z.array(CategoriaAdminDTOSchema))
    .query(async ({ ctx }) => {
      const rows =
        await ctx.deps.catalogoRepository.findCategoriasComContagem();
      return rows.map(({ categoria, quantidadeProdutos }) =>
        categoriaAdminDTO(categoria, quantidadeProdutos),
      );
    }),

  createCategory: adminProcedure
    .input(
      z.object({
        slug: CategoriaSlugSchema,
        label: CategoryLabelSchema,
        position: NonNegativeIntegerSchema,
      }).strict(),
    )
    .output(CategoriaAdminDTOSchema)
    .mutation(async ({ ctx, input }) => {
      const categoriaId = randomUUID();
      return withCatalogAudit(
        ctx,
        {
          action: "catalog.category.create",
          targetType: "categoria",
          targetId: categoriaId,
          metadata: { position: input.position },
        },
        async () => {
          const categoria: CatalogoCategoria = {
            id: categoriaId,
            slug: input.slug,
            label: input.label,
            position: input.position,
            criadoEm: ctx.deps.clock(),
          };
          try {
            await ctx.deps.catalogoRepository.createCategoria(categoria);
          } catch (error: unknown) {
            if (error instanceof CatalogoConflictError) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "Slug de categoria já existe.",
              });
            }
            throw error;
          }
          return categoriaAdminDTO(categoria, 0);
        },
      );
    }),

  updateCategory: adminProcedure
    .input(
      z
        .object({
          id: UuidSchema,
          label: CategoryLabelSchema.optional(),
          position: NonNegativeIntegerSchema.optional(),
        })
        .strict()
        .refine(
          (input) => input.label !== undefined || input.position !== undefined,
          "ao menos um campo deve ser informado",
        ),
    )
    .output(CategoriaAdminDTOSchema)
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.category.update",
          targetType: "categoria",
          targetId: input.id,
          metadata: {
            fields: Object.keys(input)
              .filter((field) => field !== "id")
              .sort(),
          },
        },
        async () => {
          const currentRows =
            await ctx.deps.catalogoRepository.findCategoriasComContagem();
          const current = currentRows.find(
            ({ categoria }) => categoria.id === input.id,
          );
          if (!current) throw catalogNotFound("Categoria não encontrada.");
          const categoria: CatalogoCategoria = {
            ...current.categoria,
            label: input.label ?? current.categoria.label,
            position: input.position ?? current.categoria.position,
          };
          const updated =
            await ctx.deps.catalogoRepository.updateCategoria(categoria);
          if (!updated) throw catalogNotFound("Categoria não encontrada.");
          return categoriaAdminDTO(categoria, current.quantidadeProdutos);
        },
      ),
    ),

  deleteCategory: adminProcedure
    .input(z.object({ id: UuidSchema }).strict())
    .output(z.object({ deleted: z.literal(true) }))
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.category.delete",
          targetType: "categoria",
          targetId: input.id,
        },
        async () => {
          const outcome =
            await ctx.deps.catalogoRepository.deleteCategoriaVazia(input.id);
          if (outcome === "not_found") {
            throw catalogNotFound("Categoria não encontrada.");
          }
          if (outcome === "not_empty") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Categoria possui produtos.",
            });
          }
          return { deleted: true as const };
        },
      ),
    ),

  listLists: adminProcedure
    .input(
      z
        .object({
          includeInactive: z.boolean().default(false),
        })
        .strict()
        .default({ includeInactive: false }),
    )
    .output(z.array(ListaAdminDTOSchema))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.deps.catalogoRepository.findListasResumo(input);
      return rows.map(({ lista, quantidadeItens }) =>
        listaAdminDTO(ctx, lista, quantidadeItens),
      );
    }),

  getList: adminProcedure
    .input(z.object({ id: UuidSchema }).strict())
    .output(ListaAdminDetailDTOSchema)
    .query(async ({ ctx, input }) => {
      const current =
        await ctx.deps.catalogoRepository.findListaByIdComItens(input.id);
      if (!current) throw catalogNotFound("Lista não encontrada.");
      return {
        ...listaAdminDTO(ctx, current.lista, current.itens.length),
        items: current.itens.map(({ item }) => ({
          idProduto: item.idProduto,
          quantidade: item.quantidade,
          position: item.position,
        })),
      };
    }),

  setInitialCampaignDefault: adminProcedure
    .input(z.object({ id: UuidSchema.nullable() }).strict())
    .output(z.object({ selectedId: UuidSchema.nullable() }))
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.list.set_initial_campaign_default",
          targetType: "lista",
          targetId: input.id,
          metadata: { selected: input.id !== null },
        },
        async () => {
          const outcome =
            await ctx.deps.catalogoRepository.setInitialCampaignDefault(
              input.id,
              (template) => {
                prepareInitialCampaignTemplateItems(template, (url) =>
                  isCatalogImageUrlReadable(url, ctx.deps.objectStorage),
                );
              },
            );
          if (outcome.status === "not_found") {
            throw catalogNotFound("Lista não encontrada.");
          }
          if (outcome.status === "invalid_config") {
            throw new CatalogoInitialCampaignDefaultInvalidError(
              outcome.reason,
            );
          }
          return { selectedId: input.id };
        },
      ),
    ),

  createList: adminProcedure
    .input(
      z.object({
        nome: ListNameSchema,
        descricao: DescriptionSchema.nullable().optional().default(null),
        imageUrl: ImageUrlSchema.nullable().optional().default(null),
      }).strict(),
    )
    .output(ListaAdminDTOSchema)
    .mutation(async ({ ctx, input }) => {
      requireCatalogImageUrlWritable(ctx, input.imageUrl);
      const listaId = randomUUID();
      return withCatalogAudit(
        ctx,
        {
          action: "catalog.list.create",
          targetType: "lista",
          targetId: listaId,
        },
        async () => {
          const now = ctx.deps.clock();
          const lista: CatalogoLista = {
            id: listaId,
            slug: null,
            nome: input.nome,
            descricao: input.descricao,
            imageUrl: input.imageUrl,
            position:
              await ctx.deps.catalogoRepository.findNextListaPosition(),
            ativo: true,
            aplicarCampanhaInicial: false,
            criadoEm: now,
            atualizadoEm: now,
          };
          await ctx.deps.catalogoRepository.createLista(lista);
          return listaAdminDTO(ctx, lista, 0);
        },
      );
    }),

  updateList: adminProcedure
    .input(UpdateListInputSchema)
    .output(ListaAdminDTOSchema)
    .mutation(async ({ ctx, input }) => {
      return withCatalogAudit(
        ctx,
        {
          action: "catalog.list.update",
          targetType: "lista",
          targetId: input.id,
          metadata: {
            fields: Object.keys(input)
              .filter((field) => field !== "id" && field !== "imageUrl")
              .sort(),
            imageUrlSupplied: input.imageUrl !== undefined,
          },
        },
        async () => {
          const current =
            await ctx.deps.catalogoRepository.findListaByIdComItens(input.id);
          if (!current) throw catalogNotFound("Lista não encontrada.");
          const imageUrlChanged =
            input.imageUrl !== undefined &&
            input.imageUrl !== current.lista.imageUrl;
          if (imageUrlChanged) {
            requireCatalogImageUrlWritable(ctx, input.imageUrl);
          }
          const lista = await ctx.deps.catalogoRepository.updateLista(
            input.id,
            {
              ...(input.nome !== undefined ? { nome: input.nome } : {}),
              ...(input.descricao !== undefined
                ? { descricao: input.descricao }
                : {}),
              ...(imageUrlChanged
                ? { imageUrl: input.imageUrl }
                : {}),
              atualizadoEm: ctx.deps.clock(),
            },
          );
          if (!lista) throw catalogNotFound("Lista não encontrada.");
          return listaAdminDTO(ctx, lista, current.itens.length);
        },
      );
    }),

  setListAtivo: adminProcedure
    .input(z.object({ id: UuidSchema, ativo: z.boolean() }).strict())
    .output(ListaAdminDTOSchema)
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.list.set_active",
          targetType: "lista",
          targetId: input.id,
          metadata: { ativo: input.ativo },
        },
        async () => {
          const current =
            await ctx.deps.catalogoRepository.findListaByIdComItens(input.id);
          if (!current) throw catalogNotFound("Lista não encontrada.");
          const lista = await ctx.deps.catalogoRepository.updateLista(
            input.id,
            {
              ativo: input.ativo,
              atualizadoEm: ctx.deps.clock(),
            },
          );
          if (!lista) throw catalogNotFound("Lista não encontrada.");
          return listaAdminDTO(ctx, lista, current.itens.length);
        },
      ),
    ),

  setListItems: adminProcedure
    .input(
      z.object({
        idLista: UuidSchema,
        items: z
          .array(
            z.object({
              idProduto: UuidSchema,
              quantidade: SafePositiveIntegerSchema,
              position: NonNegativeIntegerSchema,
            }).strict(),
          )
          .max(1_000),
      }).strict(),
    )
    .output(z.object({ updated: z.literal(true) }))
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.list.set_items",
          targetType: "lista",
          targetId: input.idLista,
          metadata: { itemCount: input.items.length },
        },
        async () => {
          const productIds = new Set<string>();
          const positions = new Set<number>();
          for (const item of input.items) {
            if (productIds.has(item.idProduto)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Produto duplicado na lista.",
              });
            }
            if (positions.has(item.position)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Posição duplicada na lista.",
              });
            }
            productIds.add(item.idProduto);
            positions.add(item.position);
          }

          const outcome =
            await ctx.deps.catalogoRepository.replaceListaItens(
              input.idLista,
              input.items.map((item) => ({
                id: randomUUID(),
                idLista: input.idLista,
                idProduto: item.idProduto,
                quantidade: item.quantidade,
                position: item.position,
              })),
            );
          if (outcome.status === "list_not_found") {
            throw catalogNotFound("Lista não encontrada.");
          }
          if (outcome.status === "products_not_found") {
            throw catalogNotFound("Produto referenciado não encontrado.");
          }
          return { updated: true as const };
        },
      ),
    ),

  emitirUrlUploadImagemProduto: adminProcedure
    .input(
      z.object({
        contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
        sizeBytes: z
          .number()
          .int()
          .min(1)
          .max(MAX_CATALOGO_IMAGEM_SIZE_BYTES),
      }).strict(),
    )
    .output(
      z.object({
        uploadUrl: z.string(),
        objectKey: z
          .string()
          .regex(
            /^catalogo\/produtos\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/,
          ),
        publicUrl: ImageUrlSchema,
      }),
    )
    .mutation(async ({ ctx, input }) =>
      withCatalogAudit(
        ctx,
        {
          action: "catalog.product_image.presign",
          targetType: "object",
          targetId: null,
          metadata: {
            contentType: input.contentType,
            sizeBytes: input.sizeBytes,
          },
        },
        async () => {
          await enforceRateLimit(ctx.deps.db, {
            key: `trpc:admin.catalog.presign:user:${ctx.adminUsuario.id}`,
            max: 10,
            windowMs: 60_000,
            clock: ctx.deps.clock,
          });

          const result =
            await ctx.deps.objectStorage.emitirUrlUploadPresignadaCatalogo(
              input,
            );
          requireCatalogImageUrlWritable(ctx, result.publicUrl);
          return result;
        },
        (result) => ({ objectKey: result.objectKey }),
      ),
    ),
});

/* ─────────────────────────────────────────────────────────────────────────
 * receita.* — aba Receita EuNeném (aperture-9bpre; plano aperture-owmqs
 * A2.1; contrato ROOT no epic aperture-qda35).
 *
 * LEITURA PURA. Taxas da plataforma registradas no ledger, por EVENTO:
 * registradas por criado_em, cancelamentos por cancelado_em, resultado =
 * diferença (pode ser negativo). Nenhuma fórmula filtra pelo status atual do
 * pagamento. Não é saldo de campanhas nem lucro.
 *
 * `painel` (aperture-zn5cm) alimenta a tela 1b: KPIs, 12 meses e semanas do
 * mês corrente, com Tarifas e Recebido no banco, de UM snapshot READ ONLY
 * REPEATABLE READ. `dashboard` devolve cards + série + decomposições +
 * conciliação + inconsistências por período; a tela não o usa mais, mas a
 * prévia da NFS-e (PR #144) depende dele e dos tipos dele.
 * ────────────────────────────────────────────────────────────────────── */

const ReceitaSomaSchema = z.object({
  taxasRegistradasCents: cents(),
  cancelamentosCents: cents(),
});

/** Diferença de conciliação: exibida como está, pode ter qualquer sinal. */
const ReceitaDiferencaSchema = z.object({
  taxasRegistradasCents: z.number().int(),
  cancelamentosCents: z.number().int(),
});

const ReceitaMetricasShape = {
  taxasRegistradasCents: cents(),
  cancelamentosCents: cents(),
  /** registradas − cancelamentos. Pode ser negativo. */
  resultadoDeTaxasCents: z.number().int(),
};

const ReceitaCardSchema = z.object({
  de: LocalDateSchema,
  ate: LocalDateSchema,
  ...ReceitaMetricasShape,
  lancamentosRegistrados: z.number().int().nonnegative(),
  lancamentosCancelados: z.number().int().nonnegative(),
  pagamentosComTaxa: z.number().int().nonnegative(),
  /** Informativo: repasse do custo de cartão. Nunca é receita. */
  adicionalCartao: z.object({
    registradoCents: cents(),
    canceladoCents: cents(),
  }),
});

const ReceitaCampanhaSchema = z.object({
  idCampanha: z.string(),
  titulo: z.string(),
  campaignSlug: z.string().nullable(),
  publicOwnerSlug: z.string().nullable(),
  administrators: AdminPaymentAdministratorsSchema,
  ...ReceitaMetricasShape,
});

const ReceitaInconsistenciaSchema = z.object({
  count: z.number().int().nonnegative(),
  cents: cents(),
});

/** Limites fixos da fonte. São declarações, não medições. */
const RECEITA_LIMITES_DE_DADOS = {
  custoProvedor: "desconhecido",
  receitaLiquida: "desconhecida",
  estornoParcial: "nao_refletido_no_ledger",
  disputa: "nao_refletida_no_ledger",
  linhasSemPagamentoResolvivel: "nao_contadas_cobertura_inconclusiva",
} as const;

const ReceitaLimitesDeDadosSchema = z.object({
  custoProvedor: z.literal("desconhecido"),
  receitaLiquida: z.literal("desconhecida"),
  estornoParcial: z.literal("nao_refletido_no_ledger"),
  disputa: z.literal("nao_refletida_no_ledger"),
  linhasSemPagamentoResolvivel: z.literal("nao_contadas_cobertura_inconclusiva"),
});

const ReceitaDashboardSchema = z.object({
  snapshotAt: z.string().datetime(),
  timezone: z.literal("America/Sao_Paulo"),
  periodo: z.object({
    de: LocalDateSchema,
    ate: LocalDateSchema,
    granularidade: z.enum(GRANULARIDADES),
  }),
  cards: z.object({
    semanaAtual: ReceitaCardSchema,
    mesAtual: ReceitaCardSchema,
    periodo: ReceitaCardSchema,
  }),
  serie: z.array(
    z.object({
      inicio: LocalDateSchema,
      fim: LocalDateSchema,
      parcial: z.boolean(),
      ...ReceitaMetricasShape,
    }),
  ),
  porCampanha: z.object({
    rows: z.array(ReceitaCampanhaSchema).max(RECEITA_CAMPANHAS_LIMIT),
    campanhasTotal: z.number().int().nonnegative(),
    truncated: z.boolean(),
    foraDaLista: ReceitaSomaSchema,
  }),
  porMeioProvedor: z.array(
    z.object({
      metodo: z.enum(["pix", "credit_card", "nao_registrado"]),
      provedor: z.enum(["stripe", "inter", "nao_registrado"]),
      ...ReceitaMetricasShape,
    }),
  ),
  conciliacao: z.object({
    totalIndependente: ReceitaSomaSchema,
    somaSerie: ReceitaSomaSchema,
    somaPorCampanha: ReceitaSomaSchema,
    somaPorMeioProvedor: ReceitaSomaSchema,
    diferencas: z.object({
      serie: ReceitaDiferencaSchema,
      porCampanha: ReceitaDiferencaSchema,
      porMeioProvedor: ReceitaDiferencaSchema,
    }),
  }),
  inconsistencias: z.object({
    estornadoSemCancelamento: ReceitaInconsistenciaSchema,
    canceladoSemEstorno: ReceitaInconsistenciaSchema,
  }),
  primeiroRegistroTaxaEm: z.string().datetime().nullable(),
  limitesDeDados: ReceitaLimitesDeDadosSchema,
});
export type ReceitaDashboardDTO = z.infer<typeof ReceitaDashboardSchema>;

/**
 * Painel 1b (aperture-zn5cm). Tarifas = resultado de taxas do ledger;
 * Recebido = os três tipos de lançamento do pagamento (≈ total pago),
 * registrado por criado_em − estornado por cancelado_em. Estimativa.
 */
const ReceitaPainelMetricaSchema = z.object({
  registradoCents: cents(),
  canceladoCents: cents(),
  /** registrado − cancelado. Pode ser negativo. */
  resultadoCents: z.number().int(),
});

const ReceitaPainelValoresShape = {
  tarifas: ReceitaPainelMetricaSchema,
  recebido: ReceitaPainelMetricaSchema,
};

/** `de` inclusivo, `ate` exclusivo; datas locais de São Paulo. */
const ReceitaPainelIntervaloSchema = z.object({
  de: LocalDateSchema,
  ate: LocalDateSchema,
  ...ReceitaPainelValoresShape,
});

const ReceitaPainelSomaDiferencaSchema = z.object({
  registradoCents: z.number().int(),
  canceladoCents: z.number().int(),
});

const LucroPeriodoSchema = z.object({
  de: LocalDateSchema, ate: LocalDateSchema,
  valorCents: z.number().int().nullable(),
  metaRecorrenteCents: z.number().int().nonnegative().optional(),
  faltamCents: z.number().int().nonnegative().optional(),
  parcial: z.boolean().optional(),
  estado: z.enum(["completo", "incompleto", "sem_dados", "futuro"]),
});
const ReceitaPainelSchema = z.object({
  lucro: z.object({ meses: z.array(LucroPeriodoSchema), semanas: z.array(LucroPeriodoSchema) }),
  snapshotAt: z.string().datetime(),
  timezone: z.literal("America/Sao_Paulo"),
  hoje: LocalDateSchema,
  janela: z.object({ de: LocalDateSchema, ate: LocalDateSchema }),
  kpis: z.object({
    /** Dia 1 até hoje (inclusive). */
    mesAtual: ReceitaPainelIntervaloSchema,
    mesAnterior: ReceitaPainelIntervaloSchema,
    /** Semana inteira seg–dom que contém hoje; pode atravessar o mês. */
    semanaAtual: ReceitaPainelIntervaloSchema,
    semanaAnterior: ReceitaPainelIntervaloSchema,
  }),
  /** 12 meses em ordem; só o último (mês corrente) é parcial. */
  meses: z
    .array(ReceitaPainelIntervaloSchema.extend({ parcial: z.boolean() }))
    .length(12),
  /** Semanas seg–dom do mês corrente, recortadas ao mês. */
  semanas: z.array(
    ReceitaPainelIntervaloSchema.extend({
      estado: z.enum(["passada", "atual", "futura"]),
    }),
  ),
  /** SUM independente da janela − soma dos dias. Exibir quando ≠ 0. */
  diferencaConciliacao: z.object({
    tarifas: ReceitaPainelSomaDiferencaSchema,
    recebido: ReceitaPainelSomaDiferencaSchema,
  }),
  inconsistencias: z.object({
    estornadoSemCancelamento: ReceitaInconsistenciaSchema,
    canceladoSemEstorno: ReceitaInconsistenciaSchema,
  }),
});
export type ReceitaPainelDTO = z.infer<typeof ReceitaPainelSchema>;

function toReceitaCampanhaDTO(
  campanha: Awaited<ReturnType<typeof loadReceitaDashboard>>["porCampanha"]["rows"][number],
): z.infer<typeof ReceitaCampanhaSchema> {
  return {
    idCampanha: campanha.idCampanha,
    titulo: campanha.titulo,
    campaignSlug: campanha.campaignSlug,
    publicOwnerSlug: campanha.administrators.publicOwnerSlug,
    administrators: toAdministratorsWire(campanha.administrators),
    taxasRegistradasCents: campanha.taxasRegistradasCents,
    cancelamentosCents: campanha.cancelamentosCents,
    resultadoDeTaxasCents: campanha.resultadoDeTaxasCents,
  };
}

function receitaBadRequest(error: unknown): never {
  if (error instanceof InvalidReceitaPeriodoError) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
  }
  throw error;
}

const receitaRouter = t.router({
  dashboard: adminProcedure
    .input(
      z.object({
        de: LocalDateSchema,
        ate: LocalDateSchema,
        granularidade: z.enum(GRANULARIDADES),
      }),
    )
    .output(ReceitaDashboardSchema)
    .query(async ({ ctx, input }) => {
      try {
        const dashboard = await loadReceitaDashboard(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          periodo: input,
          now: ctx.deps.clock(),
        });
        return {
          snapshotAt: dashboard.snapshotAt.toISOString(),
          timezone: dashboard.timezone,
          periodo: dashboard.periodo,
          cards: dashboard.cards,
          serie: [...dashboard.serie],
          porCampanha: {
            rows: dashboard.porCampanha.rows.map(toReceitaCampanhaDTO),
            campanhasTotal: dashboard.porCampanha.campanhasTotal,
            truncated: dashboard.porCampanha.truncated,
            foraDaLista: dashboard.porCampanha.foraDaLista,
          },
          porMeioProvedor: [...dashboard.porMeioProvedor],
          conciliacao: dashboard.conciliacao,
          inconsistencias: dashboard.inconsistencias,
          primeiroRegistroTaxaEm:
            dashboard.primeiroRegistroTaxaEm?.toISOString() ?? null,
          limitesDeDados: RECEITA_LIMITES_DE_DADOS,
        };
      } catch (error: unknown) {
        return receitaBadRequest(error);
      }
    }),

  painel: adminProcedure.output(ReceitaPainelSchema).query(async ({ ctx }) => {
    const painel = await loadReceitaComLucro(ctx.deps.db, {
      interAccountRef: ctx.deps.interFeeAccountRef,
      platformId: ID_PLATAFORMA_EUNENEM,
      now: ctx.deps.clock(),
    });
    return {
      lucro: painel.lucro,
      snapshotAt: painel.snapshotAt.toISOString(),
      timezone: painel.timezone,
      hoje: painel.hoje,
      janela: painel.janela,
      kpis: painel.kpis,
      meses: [...painel.meses],
      semanas: [...painel.semanas],
      diferencaConciliacao: painel.diferencaConciliacao,
      inconsistencias: painel.inconsistencias,
    };
  }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * notaFiscal.previaMensal — PRÉVIA (dry run) da NFS-e mensal (aperture-dh1k7).
 *
 * Só leitura: nada é enviado ao Sistema Nacional e nada é escrito no banco.
 * O valor é o "Resultado de taxas" do mês (mesmo read model da Receita).
 * Senha e PFX do certificado nunca entram neste DTO.
 * ────────────────────────────────────────────────────────────────────── */

const MesSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

const NotaFiscalCampoSchema = z.object({
  grupo: z.string(),
  tag: z.string(),
  rotulo: z.string(),
  /** Exatamente o valor que vai no XML, ou "(omitido…)". */
  valor: z.string(),
  origem: z.enum(["ledger", "env", "default", "derivado", "fixo"]),
  aConfirmar: z.boolean(),
  nota: z.string().nullable(),
});

const NotaFiscalAssinaturaSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("assinada"),
    certificadoCnpj: z.string().nullable(),
    certificadoConfereComPrestador: z.boolean(),
    certificadoValidoAte: z.string().datetime(),
  }),
  z.object({
    status: z.literal("nao_assinada"),
    motivo: z.enum(["sem_certificado", "certificado_ilegivel"]),
  }),
]);

const NotaFiscalDpsSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("sem_valor") }),
  z.object({ status: z.literal("config_incompleta"), faltando: z.array(z.string()) }),
  z.object({
    status: z.literal("gerada"),
    idDps: z.string().regex(/^DPS[0-9]{42}$/),
    valorServico: z.string(),
    campos: z.array(NotaFiscalCampoSchema),
    xml: z.string(),
    assinatura: NotaFiscalAssinaturaSchema,
  }),
]);

const NotaFiscalPreviaSchema = z.object({
  titularConsultadoEm: z.string().datetime(),
  pendencias: z.array(z.object({ campanhaId:z.string(), motivo:z.string(), resultadoCents:z.number().int() })),
  notas: z.array(z.object({ cpf:z.string(), nome:z.string(), resultadoCents:z.number().int(), houveTroca:z.boolean(), temEndereco:z.boolean(), dps:NotaFiscalDpsSchema })),
  /** aperture-a070i — o que a emissão exige (IBSCBS declarado → NBS e endereço), para o resumo da tela. */
  exigencias: z.object({ ibscbsDeclarado: z.boolean(), cnbsDefinido: z.boolean() }),
  mes: MesSchema,
  rotulo: z.string(),
  situacao: z.enum(["fechado", "em_andamento"]),
  /**
   * Piso de competência da emissão (só produção), decidido no servidor pela
   * mesma regra do plano (`competencia_anterior_ao_inicio`). A tela usa para
   * desligar "Emitir NFS-e" antes do clique.
   */
  pisoEmissao: z.object({
    competenciaMinima: MesSchema.nullable(),
    rotuloMinima: z.string().nullable(),
    abaixoDoPiso: z.boolean(),
  }),
  periodo: z.object({ de: LocalDateSchema, ate: LocalDateSchema }),
  timezone: z.literal("America/Sao_Paulo"),
  snapshotAt: z.string().datetime(),
  valor: z.object({
    ...ReceitaMetricasShape,
    lancamentosRegistrados: z.number().int().nonnegative(),
    lancamentosCancelados: z.number().int().nonnegative(),
    pagamentosComTaxa: z.number().int().nonnegative(),
  }),
  porMeioProvedor: z.array(
    z.object({
      metodo: z.enum(["pix", "credit_card", "nao_registrado"]),
      provedor: z.enum(["stripe", "inter", "nao_registrado"]),
      ...ReceitaMetricasShape,
    }),
  ),
  /** Informativo: repasse do custo de cartão. Nunca entra no valor da nota. */
  adicionalCartao: z.object({ registradoCents: cents(), canceladoCents: cents() }),
  inconsistencias: z.object({
    estornadoSemCancelamento: ReceitaInconsistenciaSchema,
    canceladoSemEstorno: ReceitaInconsistenciaSchema,
  }),
  configuracao: z.object({
    problemas: z.array(
      z.object({ variavel: z.string(), motivo: z.enum(["ausente", "invalido"]) }),
    ),
  }),
  avisos: z.array(
    z.enum([
      "mes_em_andamento",
      "resultado_nao_positivo",
      "config_com_problemas",
      "xml_nao_assinado",
      "certificado_de_outro_cnpj",
      "certificado_vencido",
      "inconsistencias_no_periodo",
      "detalhamento_nao_concilia",
      "tot_trib_pendente",
    ]),
  ),
  dps: NotaFiscalDpsSchema,
});
export type NotaFiscalPreviaDTO = z.infer<typeof NotaFiscalPreviaSchema>;

const NotaFiscalPlanoSchema = z.object({
  mes: MesSchema,
  rotulo: z.string(),
  ambiente: z.enum(["1", "2"]),
  serie: z.string(),
  notas: z.array(
    z.object({
      tomadorCpf: z.string(),
      tomadorNome: z.string(),
      valorCents: z.number().int(),
      campanhas: z.array(z.string()),
      /** aperture-xdylg — endereço que vai na DPS, se houver. */
      endereco: z
        .object({ cMun: z.string(), cep: z.string(), logradouro: z.string(), numero: z.string(), complemento: z.string().nullable().optional(), bairro: z.string() })
        .nullable(),
    }),
  ),
  puladas: z.array(z.object({ referencia: z.string(), motivo: z.string(), valorCents: z.number().int() })),
  fixada: z.boolean(),
  divergencias: z.array(z.string()),
  impressao: z.string(),
  quantidade: z.number().int().nonnegative(),
  totalCents: z.number().int(),
  bloqueios: z.array(z.string()),
  avisos: z.array(z.string()),
  camposFiscais: z.array(NotaFiscalCampoSchema),
});

const NotaFiscalEmissaoSchema = z.object({
  id: z.string(),
  ambiente: z.enum(["1", "2"]),
  competencia: z.string(),
  tomadorCpf: z.string(),
  tomadorNome: z.string(),
  valorCents: z.number().int(),
  serie: z.string(),
  nDps: z.string(),
  idDps: z.string(),
  status: z.enum(["pendente", "enviando", "incerta", "rejeitada", "autorizada", "cancelada"]),
  tentativas: z.number().int(),
  chaveAcesso: z.string().nullable(),
  numeroNfse: z.string().nullable(),
  erros: z.array(z.object({ codigo: z.string(), descricao: z.string(), complemento: z.string().nullable() })).nullable(),
  cancelamentoStatus: z.enum(["incerto", "rejeitado"]).nullable(),
  cancelamentoMotivo: z.enum(["1", "2", "9"]).nullable(),
  cancelamentoTexto: z.string().nullable(),
  criadaEm: z.string().datetime(),
  enviadaEm: z.string().datetime().nullable(),
  autorizadaEm: z.string().datetime().nullable(),
  canceladaEm: z.string().datetime().nullable(),
  temDpsXml: z.boolean(),
  temNfseXml: z.boolean(),
});
export type NotaFiscalEmissaoDTO = z.infer<typeof NotaFiscalEmissaoSchema>;

function emissaoDTO(e: EmissaoNfse): NotaFiscalEmissaoDTO {
  return {
    id: e.id,
    ambiente: e.ambiente,
    competencia: e.competencia,
    tomadorCpf: e.tomadorCpf,
    tomadorNome: e.tomadorNome,
    valorCents: e.valorCents,
    serie: e.serie,
    nDps: e.nDps,
    idDps: e.idDps,
    status: e.status,
    tentativas: e.tentativas,
    chaveAcesso: e.chaveAcesso,
    numeroNfse: e.numeroNfse,
    erros: e.erros ? [...e.erros] : null,
    cancelamentoStatus: e.cancelamentoStatus,
    cancelamentoMotivo: e.cancelamentoMotivo,
    cancelamentoTexto: e.cancelamentoTexto,
    criadaEm: e.criadaEm.toISOString(),
    enviadaEm: e.enviadaEm?.toISOString() ?? null,
    autorizadaEm: e.autorizadaEm?.toISOString() ?? null,
    canceladaEm: e.canceladaEm?.toISOString() ?? null,
    temDpsXml: e.temDpsXml,
    temNfseXml: e.temNfseXml,
  };
}

function depsEmissao(deps: TrpcContext["deps"]) {
  return { db: deps.db, config: deps.nfse, clienteSefin: deps.nfseClienteSefin, clock: deps.clock };
}

function erroEmissao(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof MesFuturoError) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
  if (error instanceof EmissaoBloqueadaError) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${error.message}:${error.bloqueios.join(",")}` });
  }
  if (error instanceof PlanoMudouError) throw new TRPCError({ code: "CONFLICT", message: error.message });
  if (error instanceof EmissaoNaoEncontradaError) throw new TRPCError({ code: "NOT_FOUND", message: error.message });
  if (error instanceof OperacaoInvalidaError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
  return receitaBadRequest(error);
}

const notaFiscalRouter = t.router({
  previaMensal: adminProcedure
    .input(z.object({ mes: MesSchema }))
    .output(NotaFiscalPreviaSchema)
    .query(async ({ ctx, input }) => {
      let previa: Awaited<ReturnType<typeof carregarPreviaMensal>>;
      try {
        previa = await carregarPreviaMensal(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          mes: input.mes,
          now: ctx.deps.clock(),
          config: ctx.deps.nfse,
        });
      } catch (error: unknown) {
        if (error instanceof MesFuturoError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        return receitaBadRequest(error);
      }
      const { dps } = previa;
      return {
        ...previa,
        pisoEmissao: pisoDaCompetencia(ctx.deps.nfse, previa.mes),
        titularConsultadoEm: previa.titularConsultadoEm.toISOString(),
        pendencias: [...previa.pendencias],
        exigencias: { ibscbsDeclarado: ctx.deps.nfse.ibscbs.valor === "declarar", cnbsDefinido: ctx.deps.nfse.cNBS.valor !== null },
        notas: previa.notas.map(n => ({ ...n, temEndereco: n.endereco !== null, dps: n.dps.status === "sem_valor" ? n.dps : n.dps.status === "config_incompleta" ? { ...n.dps, faltando:[...n.dps.faltando] } : {
          ...n.dps, campos:[...n.dps.campos], assinatura:n.dps.assinatura.status !== "assinada" ? n.dps.assinatura : {
            ...n.dps.assinatura, certificadoValidoAte:n.dps.assinatura.certificadoValidoAte.toISOString()
          }
        }})),
        snapshotAt: previa.snapshotAt.toISOString(),
        porMeioProvedor: [...previa.porMeioProvedor],
        configuracao: { problemas: [...previa.configuracao.problemas] },
        avisos: [...previa.avisos],
        dps:
          dps.status === "sem_valor"
            ? { status: "sem_valor" as const }
            : dps.status === "config_incompleta"
              ? { status: "config_incompleta" as const, faltando: [...dps.faltando] }
              : {
                  status: "gerada" as const,
                  idDps: dps.idDps,
                  valorServico: dps.valorServico,
                  campos: [...dps.campos],
                  xml: dps.xml,
                  assinatura:
                    dps.assinatura.status === "assinada"
                      ? {
                          status: "assinada" as const,
                          certificadoCnpj: dps.assinatura.certificadoCnpj,
                          certificadoConfereComPrestador:
                            dps.assinatura.certificadoConfereComPrestador,
                          certificadoValidoAte: dps.assinatura.certificadoValidoAte.toISOString(),
                        }
                      : { status: "nao_assinada" as const, motivo: dps.assinatura.motivo },
                },
      };
    }),

  /* ── Emissão REAL (aperture-wp6j6) ─────────────────────────────────────
   * Só por clique do admin, com confirmação: o cliente reenvia a quantidade
   * e o total que viu no plano; se o servidor recalcular outra coisa, nada é
   * enviado. Sem job/cron. XML só sai por `xml`, nunca na listagem.
   * ──────────────────────────────────────────────────────────────────── */
  planoEmissao: adminProcedure
    .input(z.object({ mes: MesSchema }))
    .output(NotaFiscalPlanoSchema)
    .query(async ({ ctx, input }) => {
      try {
        const p = await carregarPlanoEmissao(depsEmissao(ctx.deps), { platformId: ID_PLATAFORMA_EUNENEM, mes: input.mes });
        return { ...p, notas: p.notas.map((n) => ({ ...n, campanhas: [...n.campanhas] })), divergencias: [...p.divergencias], puladas: [...p.puladas], bloqueios: [...p.bloqueios], avisos: [...p.avisos], camposFiscais: [...p.camposFiscais] };
      } catch (error: unknown) {
        return erroEmissao(error);
      }
    }),

  emissoes: adminProcedure
    .input(z.object({ mes: MesSchema }))
    .output(z.array(NotaFiscalEmissaoSchema))
    .query(async ({ ctx, input }) => {
      const lista = await listarEmissoes(ctx.deps.db, { ambiente: ctx.deps.nfse.ambiente.valor, mes: input.mes });
      return lista.map(emissaoDTO);
    }),

  emitir: adminProcedure
    .input(
      z.object({
        mes: MesSchema,
        /** Impressão (sha256) do plano que o admin viu na confirmação. */
        confirmacao: z.object({ impressao: z.string().regex(/^[0-9a-f]{64}$/) }),
      }),
    )
    .output(z.object({ resultados: z.array(z.object({ tomadorCpf: z.string(), resultado: z.string() })) }))
    .mutation(async ({ ctx, input }) => {
      try {
        const r = await emitirCompetencia(depsEmissao(ctx.deps), {
          platformId: ID_PLATAFORMA_EUNENEM,
          mes: input.mes,
          autorId: ctx.adminUsuario.id,
          confirmacao: input.confirmacao,
        });
        return { resultados: [...r.resultados] };
      } catch (error: unknown) {
        return erroEmissao(error);
      }
    }),

  consultar: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .output(NotaFiscalEmissaoSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return emissaoDTO(await consultarEmissao(depsEmissao(ctx.deps), input));
      } catch (error: unknown) {
        return erroEmissao(error);
      }
    }),

  cancelar: adminProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        motivo: z.enum(["1", "2", "9"]),
        // TSMotivo: 15 a 255, Latin-1 imprimível sem espaço nas pontas.
        texto: z.string().trim().min(15).max(255).regex(/^[!-ÿ](?:[ -ÿ]*[!-ÿ])?$/),
        /** O admin redigita a chave de acesso na confirmação. */
        confirmacaoChave: z.string().regex(/^\d{50}$/),
      }),
    )
    .output(NotaFiscalEmissaoSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const atual = (await listarEmissaoPorId(ctx.deps.db, input.id)) ?? null;
        if (atual === null) throw new EmissaoNaoEncontradaError();
        if (atual.chaveAcesso !== input.confirmacaoChave) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "nfse_confirmacao_nao_confere" });
        }
        return emissaoDTO(
          await cancelarEmissao(depsEmissao(ctx.deps), {
            id: input.id,
            motivo: input.motivo,
            texto: input.texto,
            autorId: ctx.adminUsuario.id,
          }),
        );
      } catch (error: unknown) {
        return erroEmissao(error);
      }
    }),

  xml: adminProcedure
    .input(z.object({ id: z.string().uuid(), tipo: z.enum(["dps", "nfse", "cancelamento"]) }))
    .output(z.object({ xml: z.string().nullable() }))
    .query(async ({ ctx, input }) => {
      try {
        return { xml: await xmlDaEmissao(ctx.deps.db, input) };
      } catch (error: unknown) {
        return erroEmissao(error);
      }
    }),

  /** aperture-a070i — "Baixar todas": ZIP (base64) com os XML das NFS-e + status.csv de todas as notas do mês. */
  pacote: adminProcedure
    .input(z.object({ mes: MesSchema }))
    .output(z.object({ nome: z.string(), zipBase64: z.string() }))
    .query(async ({ ctx, input }) => {
      try {
        const { nome, zip } = await pacoteDaCompetencia(ctx.deps.db, { ambiente: ctx.deps.nfse.ambiente.valor, mes: input.mes, quando: ctx.deps.clock() });
        return { nome, zipBase64: zip.toString("base64") };
      } catch (error: unknown) {
        return erroEmissao(error);
      }
    }),

  /** aperture-xdylg — listas com taxa no mês e cadastro fiscal incompleto (sem CPF na saída). */
  cadastrosIncompletos: adminProcedure
    .input(z.object({ mes: MesSchema }))
    .output(
      z.array(
        z.object({
          campanhaId: z.string(),
          campanhaTitulo: z.string(),
          responsaveis: z.array(z.object({ nome: z.string(), email: z.string() })),
          taxaCents: z.number().int(),
          motivos: z.array(z.enum(["sem_recebedor", "cpf_invalido", "nome_ausente", "sem_endereco"])),
        }),
      ),
    )
    .query(async ({ ctx, input }) => {
      const lista = await listarCadastrosIncompletos(ctx.deps.db, { platformId: ID_PLATAFORMA_EUNENEM, mes: input.mes });
      return lista.map((l) => ({ ...l, responsaveis: [...l.responsaveis], motivos: [...l.motivos] }));
    }),
});


// ────────────────────────────────────────────────────────────────────
//  despesas.* — aba Despesas (aperture-5qoz0 PR3). Tarifas OBSERVADAS no
//  provedor, pela data de débito; pendente/falho aparecem como tal na
//  cobertura, nunca como zero. Nenhuma chamada a provedor nesta leitura.
// ────────────────────────────────────────────────────────────────────

const ContagemCoberturaSchema = z.object({
  confirmados: z.number().int().nonnegative(),
  semTarifa: z.number().int().nonnegative().optional(),
  pendentes: z.number().int().nonnegative(),
  falhos: z.number().int().nonnegative(),
});

const DespesasValoresShape = {
  stripeCents: z.number().int().nonnegative(),
  interCents: z.number().int().nonnegative(),
  /** Despesas recorrentes/manuais (aperture-0ngn4), sempre confirmadas. */
  manualCents: z.number().int().nonnegative(),
  metaRecorrenteCents: z.number().int().nonnegative().optional(),
  /** Stripe + Inter + manuais. */
  totalCents: z.number().int().nonnegative(),
  naoVinculadas: z.object({
    count: z.number().int().nonnegative(),
    cents: z.number().int().nonnegative(),
  }),
  /**
   * Pagamentos do período (data do pagamento): confirmados/pendentes/falhos.
   * `manual`: ocorrências do período, todas confirmadas.
   */
  cobertura: z.object({
    stripe: ContagemCoberturaSchema,
    inter: ContagemCoberturaSchema,
    manual: ContagemCoberturaSchema,
  }),
};

const DespesasIntervaloSchema = z.object({
  de: LocalDateSchema,
  ate: LocalDateSchema,
  ...DespesasValoresShape,
});

const CoberturaDespesasSchema = z.object({
  desdeInicio: ContagemCoberturaSchema,
  desde: LocalDateSchema,
  ultimaLeituraEm: z.string().datetime().nullable(),
});

const DespesasPainelSchema = z.object({
  snapshotAt: z.string().datetime(),
  timezone: z.literal("America/Sao_Paulo"),
  hoje: LocalDateSchema,
  janela: z.object({ de: LocalDateSchema, ate: LocalDateSchema }),
  kpis: z.object({
    mesAtual: DespesasIntervaloSchema,
    mesAnterior: DespesasIntervaloSchema,
    semanaAtual: DespesasIntervaloSchema,
    semanaAnterior: DespesasIntervaloSchema,
  }),
  meses: z.array(DespesasIntervaloSchema.extend({ parcial: z.boolean() })).length(12),
  semanas: z.array(
    DespesasIntervaloSchema.extend({ estado: z.enum(["passada", "atual", "futura"]) }),
  ),
  cobertura: z.object({ stripe: CoberturaDespesasSchema, inter: CoberturaDespesasSchema }),
  diferencaConciliacao: z.object({
    stripeCents: z.number().int(),
    interCents: z.number().int(),
    naoVinculadasCents: z.number().int(),
  }),
});

/** Detalhe de um mês (aperture-r6725): itens + o mesmo resumo da barra. */
const TarifaDoMesSchema = z.object({
  id: z.string(),
  provedor: z.enum(["stripe", "inter"]),
  dia: LocalDateSchema,
  ocorridaEm: z.string().datetime(),
  valorCents: z.number().int().nonnegative(),
  idPagamento: z.string().nullable(),
  pagamentoDia: LocalDateSchema.nullable(),
});

const PagamentoSemTarifaSchema = z.object({
  idPagamento: z.string(),
  dia: LocalDateSchema,
  criadoEm: z.string().datetime(),
  status: z.enum(["pending", "failed", "no_fee"]),
});

const ProvedorDoMesSchema = z.object({
  tarifas: z.array(TarifaDoMesSchema),
  semTarifa: z.array(PagamentoSemTarifaSchema),
});

const DespesasDoMesSchema = z.object({
  snapshotAt: z.string().datetime(),
  hoje: LocalDateSchema,
  mes: MesSchema,
  limites: z.object({ primeiroMes: MesSchema, ultimoMes: MesSchema }),
  resumo: DespesasIntervaloSchema,
  stripe: ProvedorDoMesSchema,
  inter: ProvedorDoMesSchema,
  manuais: z.array(
    z.object({
      despesaId: z.string(),
      nome: z.string(),
      categoria: z.string().nullable(),
      recorrencia: z.enum(["mensal", "unica"]),
      dia: LocalDateSchema,
      valorCents: z.number().int().nonnegative(),
      nota: z.string().nullable(),
    }),
  ),
  naoVinculadas: z.array(TarifaDoMesSchema),
});

function toCoberturaDTO(
  cobertura: CoberturaDespesas,
): z.infer<typeof CoberturaDespesasSchema> {
  return { ...cobertura, ultimaLeituraEm: cobertura.ultimaLeituraEm?.toISOString() ?? null };
}

// despesas.manuais.* — cadastro de despesas recorrentes/manuais
// (aperture-0ngn4). Valor conhecido; nada é reescrito: mudar o valor cria
// vigência nova, encerrar grava o fim uma vez.

const NomeDespesaSchema = z.string().trim().min(1).max(120);
const ValorCentsSchema = z.number().int().positive().max(100_000_000_00);

const TipoDespesaManualSchema = z.discriminatedUnion("recorrencia", [
  z.object({
    recorrencia: z.literal("mensal"),
    diaCobranca: z.number().int().min(1).max(28),
    /** aperture-9nmdo: cobra a cada N meses a partir do mês do início. */
    intervaloMeses: z.number().int().min(1).max(12).optional(),
    inicio: LocalDateSchema,
    fim: LocalDateSchema.optional(),
  }),
  z.object({ recorrencia: z.literal("unica"), data: LocalDateSchema }),
]);

const DespesaManualSchema = z.object({
  id: z.string().uuid(),
  nome: z.string(),
  categoria: z.string().nullable(),
  recorrencia: z.enum(["mensal", "unica"]),
  diaCobranca: z.number().int().nullable(),
  intervaloMeses: z.number().int().min(1).max(12),
  inicio: LocalDateSchema.nullable(),
  fim: LocalDateSchema.nullable(),
  data: LocalDateSchema.nullable(),
  valores: z.array(z.object({ vigenteDesde: LocalDateSchema, valorCents: z.number().int() })),
  valorAtualCents: z.number().int().nonnegative(),
  /** Correções de uma cobrança, em ordem de criação; `vigente` = a que conta. */
  ajustes: z.array(
    z.object({
      competencia: LocalDateSchema,
      valorCents: z.number().int().nonnegative(),
      valorOriginalCents: z.number().int().nonnegative(),
      nota: z.string(),
      vigente: z.boolean(),
      criadoEm: z.string(),
    }),
  ),
});

function erroDespesaManual(error: unknown): never {
  if (error instanceof DespesaManualInvalida) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
  }
  if (error instanceof DespesaManualNaoEncontrada) {
    throw new TRPCError({ code: "NOT_FOUND", message: error.message });
  }
  if (error instanceof DespesaManualJaEncerrada) {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  throw error;
}

const despesasManuaisRouter = t.router({
  excluir: adminProcedure
    .input(z.object({id:z.string().uuid(), confirmar:z.literal(true)}))
    .output(z.object({ok:z.literal(true)}))
    .mutation(async ({ctx,input})=>{
      try {
        await excluirDespesaManual(ctx.deps.db,{platformId:ID_PLATAFORMA_EUNENEM,id:input.id,actorId:ctx.adminUsuario.id});
        return {ok:true as const};
      } catch(error:unknown) {erroDespesaManual(error);}
    }),

  listar: adminProcedure
    .output(z.object({ despesas: z.array(DespesaManualSchema) }))
    .query(async ({ ctx }) => {
      const despesas = await listarDespesasManuais(ctx.deps.db, {
        platformId: ID_PLATAFORMA_EUNENEM,
        hoje: localDateInSaoPaulo(ctx.deps.clock()),
      });
      return {
        despesas: despesas.map((d) => ({
          id: d.id,
          nome: d.nome,
          categoria: d.categoria,
          recorrencia: d.recorrencia,
          diaCobranca: d.diaCobranca,
          intervaloMeses: d.intervaloMeses,
          inicio: d.inicio,
          fim: d.fim,
          data: d.data,
          valores: [...d.valores],
          valorAtualCents: d.valorAtualCents,
          ajustes: d.ajustes.map((a) => ({
            competencia: a.competencia,
            valorCents: a.valorCents,
            valorOriginalCents: a.valorOriginalCents,
            nota: a.nota,
            vigente: a.vigente,
            criadoEm: a.criadoEm.toISOString(),
          })),
        })),
      };
    }),

  criar: adminProcedure
    .input(
      z.object({
        nome: NomeDespesaSchema,
        categoria: z.string().trim().max(60).optional(),
        valorCents: ValorCentsSchema,
        tipo: TipoDespesaManualSchema,
      }),
    )
    .output(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await criarDespesaManual(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          ...input,
        });
      } catch (error: unknown) {
        erroDespesaManual(error);
      }
    }),

  alterarValor: adminProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        valorCents: ValorCentsSchema,
        vigenteDesde: LocalDateSchema,
      }),
    )
    .output(z.object({ ok: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      try {
        await alterarValorDespesaManual(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          ...input,
        });
        return { ok: true as const };
      } catch (error: unknown) {
        erroDespesaManual(error);
      }
    }),

  /** aperture-9nmdo — corrige o valor da cobrança de um mês; nota obrigatória. */
  corrigirMes: adminProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
        valorCents: z.number().int().nonnegative().max(100_000_000_00),
        nota: z.string().trim().min(1).max(500),
      }),
    )
    .output(z.object({ competencia: LocalDateSchema }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await corrigirMesDespesaManual(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          ...input,
          actorId: ctx.adminUsuario.id,
        });
      } catch (error: unknown) {
        erroDespesaManual(error);
      }
    }),

  encerrar: adminProcedure
    .input(z.object({ id: z.string().uuid(), fim: LocalDateSchema }))
    .output(z.object({ ok: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      try {
        await encerrarDespesaManual(ctx.deps.db, { platformId: ID_PLATAFORMA_EUNENEM, ...input });
        return { ok: true as const };
      } catch (error: unknown) {
        erroDespesaManual(error);
      }
    }),
});

const despesasRouter = t.router({
  manuais: despesasManuaisRouter,
  painel: adminProcedure.output(DespesasPainelSchema).query(async ({ ctx }) => {
    const painel = await loadDespesasPainel(ctx.deps.db, {
      platformId: ID_PLATAFORMA_EUNENEM,
      now: ctx.deps.clock(),
      interAccountRef: ctx.deps.interFeeAccountRef,
    });
    return {
      snapshotAt: painel.snapshotAt.toISOString(),
      timezone: painel.timezone,
      hoje: painel.hoje,
      janela: painel.janela,
      kpis: painel.kpis,
      meses: [...painel.meses],
      semanas: [...painel.semanas],
      cobertura: {
        stripe: toCoberturaDTO(painel.cobertura.stripe),
        inter: toCoberturaDTO(painel.cobertura.inter),
      },
      diferencaConciliacao: painel.diferencaConciliacao,
    };
  }),
  /** Um mês discriminado (aperture-r6725). Leitura pura. */
  mes: adminProcedure
    .input(z.object({ mes: MesSchema }))
    .output(DespesasDoMesSchema)
    .query(async ({ ctx, input }) => {
      let d: Awaited<ReturnType<typeof loadDespesasDoMes>>;
      try {
        d = await loadDespesasDoMes(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          now: ctx.deps.clock(),
          interAccountRef: ctx.deps.interFeeAccountRef,
          mes: input.mes,
        });
      } catch (error: unknown) {
        if (error instanceof DespesasMesFuturo) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "mes_futuro" });
        }
        throw error;
      }
      const tarifa = (t: (typeof d.naoVinculadas)[number]) => ({
        ...t,
        ocorridaEm: t.ocorridaEm.toISOString(),
      });
      const provedor = (p: typeof d.stripe) => ({
        tarifas: p.tarifas.map(tarifa),
        semTarifa: p.semTarifa.map((s) => ({ ...s, criadoEm: s.criadoEm.toISOString() })),
      });
      return {
        snapshotAt: d.snapshotAt.toISOString(),
        hoje: d.hoje,
        mes: d.mes,
        limites: d.limites,
        resumo: d.resumo,
        stripe: provedor(d.stripe),
        inter: provedor(d.inter),
        manuais: [...d.manuais],
        naoVinculadas: d.naoVinculadas.map(tarifa),
      };
    }),
});

/* ─────────────────────────────────────────────────────────────────────────
 * caixa.* — Fluxo de caixa (aperture-zoxel). LEITURA PURA: entradas
 * (pagamentos aprovados no livro) × saídas (repasses com transferido_em),
 * pendentes à parte. Ver server/admin-caixa.ts.
 * ──────────────────────────────────────────────────────────────────────── */

const CaixaEntradaValoresSchema = z.object({
  presenteCents: z.number().int(),
  taxaCents: z.number().int(),
  adicionalCartaoCents: z.number().int(),
  brutoCents: z.number().int(),
  estornosCents: z.number().int(),
  liquidoCents: z.number().int(),
});
const CaixaSaidaMetodoSchema = z.object({
  cents: z.number().int(),
  repasses: z.number().int(),
});
const CaixaPendenteSchema = z.object({
  cents: z.number().int(),
  repasses: z.number().int(),
});
const CaixaSomaSchema = z.object({
  entradasBrutasCents: z.number().int(),
  estornosCents: z.number().int(),
  saidasCents: z.number().int(),
});
const CaixaPainelSchema = z.object({
  snapshotAt: z.string().datetime(),
  timezone: z.literal("America/Sao_Paulo"),
  hoje: LocalDateSchema,
  periodo: z.object({
    de: LocalDateSchema,
    ate: LocalDateSchema,
    granularidade: z.enum(CAIXA_GRANULARIDADES),
  }),
  entradas: CaixaEntradaValoresSchema.extend({
    pagamentos: z.number().int(),
    porMetodo: z.object({
      pix: CaixaEntradaValoresSchema,
      credit_card: CaixaEntradaValoresSchema,
      nao_registrado: CaixaEntradaValoresSchema,
    }),
  }),
  saidas: z.object({
    totalCents: z.number().int(),
    repasses: z.number().int(),
    porMetodo: z.object({ inter: CaixaSaidaMetodoSchema, manual: CaixaSaidaMetodoSchema }),
    resgates: z.array(ResgateEfetuadoSchema),
  }),
  pendentes: z.object({
    aprovadosNaoTransferidos: CaixaPendenteSchema,
    emVerificacao: CaixaPendenteSchema,
    semComprovante: CaixaPendenteSchema,
  }),
  saldoCents: z.number().int(),
  serie: z.array(
    z.object({
      inicio: LocalDateSchema,
      fim: LocalDateSchema,
      parcial: z.boolean(),
      entradasBrutasCents: z.number().int(),
      estornosCents: z.number().int(),
      entradasLiquidasCents: z.number().int(),
      saidasCents: z.number().int(),
      saldoCents: z.number().int(),
    }),
  ),
  conciliacao: z.object({
    totalIndependente: CaixaSomaSchema,
    somaSerie: CaixaSomaSchema,
    totalPagoDosPagamentosCents: z.number().int(),
    totalNoLivroDosResgatesCents: z.number().int(),
    diferencas: z.object({
      entradasBrutasCents: z.number().int(),
      estornosCents: z.number().int(),
      saidasCents: z.number().int(),
      totalPagoCents: z.number().int(),
      repassesCents: z.number().int(),
    }),
  }),
});

const CaixaPeriodoInputSchema = z.object({
  de: LocalDateSchema,
  ate: LocalDateSchema,
  granularidade: z.enum(CAIXA_GRANULARIDADES),
});

async function lerCaixa(
  ctx: { deps: { db: Database; clock: () => Date } },
  input: z.infer<typeof CaixaPeriodoInputSchema>,
) {
  try {
    return await loadCaixaPainel(ctx.deps.db, {
      platformId: ID_PLATAFORMA_EUNENEM,
      periodo: input,
      now: ctx.deps.clock(),
    });
  } catch (error: unknown) {
    if (error instanceof InvalidCaixaPeriodoError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
    }
    throw error;
  }
}

const caixaRouter = t.router({
  painel: adminProcedure
    .input(CaixaPeriodoInputSchema)
    .output(CaixaPainelSchema)
    .query(async ({ ctx, input }) => {
      const painel = await lerCaixa(ctx, input);
      return {
        ...painel,
        snapshotAt: painel.snapshotAt.toISOString(),
        saidas: { ...painel.saidas, resgates: painel.saidas.resgates.map(toResgateEfetuadoDTO) },
        serie: [...painel.serie],
      };
    }),
  csv: adminProcedure
    .input(CaixaPeriodoInputSchema)
    .output(z.object({ nomeArquivo: z.string(), conteudo: z.string() }))
    .query(async ({ ctx, input }) => {
      const painel = await lerCaixa(ctx, input);
      return { nomeArquivo: nomeArquivoCaixa(painel.periodo), conteudo: caixaParaCsv(painel) };
    }),
});

function mensagemReenvioInelegivel(error: FinanceiroRepasseReenvioInelegivelError): string {
  if (error.motivo === "possivel_pagamento_manual") {
    const lista = error.candidatos
      .map(
        (c) =>
          `${c.e2eId ?? "sem E2E"} — R$ ${(c.valorCents / 100).toFixed(2)} em ${c.dataMovimento ?? "data não informada"}`,
      )
      .join("; ");
    return `Envio bloqueado: o extrato do Inter mostra débito(s) que podem ser o pagamento deste repasse (${lista}). Se o repasse já foi pago, não há nada a enviar. Caso contrário, pague manualmente e aprove registrando a referência bancária, ou acione a engenharia (esta ação não tem exceção). Nada foi alterado.`;
  }
  if (error.motivo === "extrato_inconclusivo") {
    return "Envio bloqueado: não foi possível ler o extrato do Inter por completo. Tente novamente mais tarde; nada foi alterado.";
  }
  return "Este repasse não pode ser enviado pelo Inter por esta ação (já houve tentativa, referência bancária ou não é conta).";
}

export const adminRouter = t.router({
  sugestoes: t.router({
    listar: adminProcedure.input(z.object({ pagina: z.number().int().min(0).max(100000).default(0) })).query(async ({ ctx, input }) => {
      const rows = await ctx.deps.db.selectFrom('sugestoes')
        .innerJoin('usuarios', 'usuarios.id', 'sugestoes.id_usuario')
        .select(['sugestoes.id', 'sugestoes.texto', 'sugestoes.contexto', 'sugestoes.criada_em', 'sugestoes.lida_em', 'usuarios.email', 'usuarios.nome_exibicao'])
        .where('usuarios.id_plataforma', '=', ID_PLATAFORMA_EUNENEM)
        .orderBy('sugestoes.criada_em', 'desc').orderBy('sugestoes.id', 'desc')
        .limit(26).offset(input.pagina * 25).execute();
      return { itens: rows.slice(0, 25), temMais: rows.length > 25 };
    }),
    marcarLida: adminProcedure.input(z.object({ id: z.string().uuid() })).mutation(async ({ ctx, input }) => {
      const row = await ctx.deps.db.updateTable('sugestoes').set({ lida_em: new Date() })
        .where('id', '=', input.id).where('lida_em', 'is', null)
        .where('id_usuario', 'in', ctx.deps.db.selectFrom('usuarios').select('id').where('id_plataforma', '=', ID_PLATAFORMA_EUNENEM))
        .returning('id').executeTakeFirst();
      if (!row) {
        const existente = await ctx.deps.db.selectFrom('sugestoes').select('id').where('id', '=', input.id)
          .where('id_usuario', 'in', ctx.deps.db.selectFrom('usuarios').select('id').where('id_plataforma', '=', ID_PLATAFORMA_EUNENEM)).executeTakeFirst();
        if (!existente) throw new TRPCError({ code: 'NOT_FOUND', message: 'Sugestão não encontrada.' });
      }
      return { ok: true };
    }),
  }),
  /** Nested sub-router for usuarios browse + paginated list. */
  usuarios: usuariosRouter,

  /** Editable catalogue administration. Every child inherits adminProcedure. */
  catalog: catalogRouter,

  /**
   * Bounded user picker search across email, display name and current
   * campaigns. `prefix` remains accepted for existing callers; new callers
   * use `query`. Canonical campaign links are parsed locally and never fetched.
   * Empty input returns no rows rather than the full table.
   */
  searchUsers: adminProcedure
    .input(
      z
        .object({
          prefix: z.string().max(120).optional(),
          query: AdminUserQuerySchema.optional(),
        })
        .refine((input) => input.prefix !== undefined || input.query !== undefined, {
          message: "query_required",
        }),
    )
    .output(z.array(UsuarioMatchSchema))
    .query(async ({ ctx, input }) => {
      try {
        return await searchAdminUsers(ctx.deps.db, {
          platformId: ID_PLATAFORMA_EUNENEM,
          query: input.query ?? input.prefix ?? "",
          publicOrigin: ctx.deps.publicOrigin,
          limit: SEARCH_LIMIT,
        });
      } catch (error: unknown) {
        if (error instanceof InvalidAdminSearchFilterError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    }),

  /**
   * Single usuario lookup by `idConta` (the public conta id from URL).
   * Used by the /admin/usuario/:idConta detail page after the picker
   * hands off the id. Returns null when nothing matches OR when the
   * resolved Usuario is on a different plataforma — the page renders
   * a 404 either way.
   *
   * Backed by `UsuarioRepository.findUsuarioByConta` (aperture-lp9cw):
   * single-query JOIN that collapses the legacy 2-hop pattern
   * (findContaById → findUsuarioById → manual tenant filter) into one
   * round-trip. Tenant guard is enforced by the port itself — the
   * `idPlataforma` arg is part of the WHERE clause, so a wrong-tenant
   * idConta returns undefined rather than leaking a cross-plataforma
   * Usuario.
   */
  findUsuarioByConta: adminProcedure
    .input(
      z.object({
        idConta: z.string(),
      }),
    )
    .output(UsuarioMatchSchema.nullable())
    .query(async ({ ctx, input }) => {
      const usuario = await ctx.deps.usuarioRepository.findUsuarioByConta(
        input.idConta as never,
        ID_PLATAFORMA_EUNENEM as never,
      );
      if (!usuario) return null;
      return {
        idConta: usuario.idConta,
        email: usuario.email,
        nomeExibicao: usuario.nomeExibicao,
      };
    }),

  campanhas: campanhasRouter,

  /** Nested sub-router for contribuicoes drill + multi-aggregate detail (W3). */
  contribuicoes: contribuicoesRouter,

  /** Nested sub-router for pagamentos lifecycle list per contribuicao (W4). */
  pagamentos: pagamentosRouter,
  contestacoes: t.router({
    listar: adminProcedure.input(z.object({idPagamento: z.string().uuid().optional(), idCampanha: z.string().uuid().optional()}))
      .query(({ctx, input}) => listarContestacoes(ctx.deps.db, ID_PLATAFORMA_EUNENEM, input)),
    registrar: adminProcedure.input(z.object({
      pagamentoOuE2e: z.string().trim().min(1).max(100), casoId: z.string().trim().min(1).max(100).optional(),
      valorCents: z.number().int().positive(), ocorridaEm: z.coerce.date(), notas: z.string().max(2000),
    })).mutation(async ({ctx, input}) => {
      try { return await registrarContestacao(ctx.deps.db, ID_PLATAFORMA_EUNENEM, ctx.adminUsuario.id, input); }
      catch (error) {
        if (error instanceof ContestacaoInvalidaError) throw new TRPCError({code: "BAD_REQUEST", message: error.message});
        throw error;
      }
    }),
    resolver: adminProcedure.input(z.object({
      id: z.string().uuid(), estado: z.enum(["liberada", "devolvida"]), resolvidaEm: z.coerce.date(), notas: z.string().max(2000),
    })).mutation(async ({ctx, input}) => {
      try { return await resolverContestacao(ctx.deps.db, ID_PLATAFORMA_EUNENEM, ctx.adminUsuario.id, input); }
      catch (error) {
        if (error instanceof ContestacaoInvalidaError) throw new TRPCError({code: "BAD_REQUEST", message: error.message});
        throw error;
      }
    }),
  }),


  /** Receita EuNeném — taxas da plataforma por evento (aperture-9bpre). */
  analytics: t.router({
    financeiro: adminProcedure.input(z.object({ meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3) }).default({ meses: 3 }))
      .query(({ ctx, input }) => loadAnalyticsFinanceiro(ctx.deps.db, ID_PLATAFORMA_EUNENEM, ctx.deps.clock(), input.meses)),
    listas: adminProcedure.input(z.object({ meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3) }).default({ meses: 3 }))
      .query(({ ctx, input }) => loadAnalyticsListas(ctx.deps.db, ID_PLATAFORMA_EUNENEM, ctx.deps.clock(), input.meses)),
    saudeDetalhe: adminProcedure.input(z.object({ id: z.string().regex(/^(provider-checkout|provider-payout|webhook|checkout|email):[0-9a-f-]{36}$/) }))
      .query(async ({ ctx, input }) => (await loadAnalyticsSaude(ctx.deps.db, ID_PLATAFORMA_EUNENEM, ctx.deps.clock(), 12, input.id)).recentes[0] ?? null),
    trafego: adminProcedure.input(z.object({ meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3) }).default({ meses: 3 }))
      .query(({ ctx, input }) => ctx.deps.adminTraffic.load(ctx.deps.clock(), input.meses)),
    saude: adminProcedure.input(z.object({ meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3) }).default({ meses: 3 }))
      .query(async ({ ctx, input }) => { const now=ctx.deps.clock(); const [base,extra]=await Promise.all([loadAnalyticsSaude(ctx.deps.db, ID_PLATAFORMA_EUNENEM, now, input.meses), loadAnalyticsEmailCoverage(ctx.deps.db, ID_PLATAFORMA_EUNENEM, now, input.meses)]); return {...base,emailCobertura:extra}; }),
    funil: adminProcedure.input(z.object({ meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3) }).default({ meses: 3 }))
      .query(async ({ ctx, input }) => { const now=ctx.deps.clock(); const [base,extra]=await Promise.all([loadAnalyticsFunil(ctx.deps.db, ID_PLATAFORMA_EUNENEM, now, input.meses), loadAnalyticsCheckout(ctx.deps.db, ID_PLATAFORMA_EUNENEM, now, input.meses)]); return {...base,checkout:extra}; }),
    vendas: adminProcedure.input(z.object({ meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3) }).default({ meses: 3 }))
      .query(async ({ ctx, input }) => { const now=ctx.deps.clock(); const [base,extra]=await Promise.all([loadAnalyticsVendas(ctx.deps.db, ID_PLATAFORMA_EUNENEM, now, input.meses), loadAnalyticsPriceBands(ctx.deps.db, ID_PLATAFORMA_EUNENEM, now, input.meses)]); return {...base,faixasPreco:extra}; }),
  }),
  estatisticas: adminProcedure.query(({ctx}) => loadEstatisticas(ctx.deps.db, ID_PLATAFORMA_EUNENEM, ctx.deps.clock())),
  receita: receitaRouter,
  despesas: despesasRouter,
  caixa: caixaRouter,

  /** Prévia (dry run, sem envio) da NFS-e mensal da EuNeném (aperture-dh1k7). */
  notaFiscal: notaFiscalRouter,

  /** Nested sub-router for the Financeiro BC lancamentos drill (W5). */
  financeiro: financeiroRouter,

  /**
   * Per-pagamento webhook event trail (aperture-2sp6m). Powers the
   * "Eventos webhook" expandable affordance on /admin/contribuicao/:id
   * (Vance bead aperture-pf348).
   */
  webhooks: webhooksRouter,

  /**
   * Admin queue + drill-down + approval for RepasseRecebedor
   * (aperture-riywh). Powers the new top-level /admin/repasses tab
   * (Vance bead aperture-vi0hy).
   */
  repasses: repassesRouter,
});
