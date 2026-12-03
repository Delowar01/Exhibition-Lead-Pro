import { AppError } from "../middlewares/errorHandler.js";
import type { AuthUser } from "../middlewares/requireAuth.js";
import { logger } from "../lib/logger.js";
import { config } from "../config.js";
import { getQueue } from "../lib/jobs/queue.js";
import * as repo from "../repositories/ai.repository.js";
import type { RawAgg } from "../repositories/ai.repository.js";
import * as subsRepo from "../repositories/subscriptions.repository.js";
import { allowancesOf } from "../lib/billing/plan-versions.js";
import { getCachedAiSettings, setCachedAiSettings, invalidateAiSettingsCache } from "../lib/ai-settings-cache.js";
import { AI_FEATURES, type AiFeature, type AiUsage } from "../ai/types.js";
import { isRealProvider, stubRegistered } from "../ai/providers/index.js";
import { hasPricing, estimateCostMicroUsd, ceilingCostMicroUsd, pricingVersion } from "../ai/pricing.js";
import * as platformAi from "./platform-ai.service.js";
import {
  normalizeWorkflowRules,
  WORKFLOW_RULE_BOUNDS,
  type WorkflowRules,
} from "../lib/workflow-intelligence.js";

// The only real provider name the releases before the platform AI policy can resolve from a
// tenant row. Tenant rows are kept within it so that an application rollback finds no row
// it cannot serve (see updateSettings).
const ROLLBACK_SAFE_PROVIDER = "gemini" as const;

// Service layer for the AI Platform Foundation: resolves per-tenant settings (with a
// short in-process cache so the hot scan/score path stays fast), enforces the
// enabled/feature-flag/budget gates, records the append-only invocation ledger, and
// aggregates usage/cost for the tenant + platform dashboards.
//
// SAFETY: an ABSENT settings row === platform defaults (enabled, all features on,
// unlimited budgets). Existing tenants therefore keep working with zero behavior
// change — the gates only fire when an admin has explicitly disabled a feature or set
// a budget that has been exhausted.
//
// Batch 41 (PB-3.3 / U4) — plan-version AI allowances SEED the monthly budgets
// through this SAME resolver (no second budget system): for each budget,
//   explicit tenant budget in ai_settings (non-null)  → wins ("tenant")
//   else the pinned PUBLISHED plan version's allowance → applies ("plan")
//   else                                               → unlimited ("none")
// Legacy / pre-Batch-41 versions carry no allowances, so nothing changes for
// them; an invalid version reference contributes no allowance either (the
// limits path already fails closed on it). Reservations, usage accounting and
// the 429 path are untouched — they read the resolved budget as before.

export interface EffectiveAiSettings {
  companyId: number;
  // The tenant's STORED provider and model (ai_settings). Which provider actually serves
  // the tenant is decided by the Platform Owner's AI provider policy — see
  // effectiveProviderOf below and src/ai/policy.ts. The stored value selects a provider
  // only for the deterministic test provider, outside production.
  provider: string;
  model: string;
  enabled: boolean;
  featureFlags: Record<string, boolean>; // raw stored flags; a missing key means "enabled"
  monthlyTokenBudget: number | null;
  monthlyCostBudgetMicroUsd: number | null;
  // Stage 5F: normalized, complete tenant workflow-intelligence thresholds. This is the
  // SINGLE source of truth for both the settings read path (GET /ai/settings) and the
  // workflow runtime (risk detection, health, bottlenecks, simulate, alerts) so the two
  // can never drift apart.
  workflowRules: WorkflowRules;
  hasCustomSettings: boolean;
  updatedAt: Date | null;
  // Batch 41: where each effective budget comes from (tenant override, plan
  // version allowance, or none = unlimited) + the allowance itself.
  budgetSource: { tokens: BudgetSource; cost: BudgetSource };
  planAllowance: { planVersionId: number | null; aiTokensPerMonth: number | null; aiCostMicroUsdPerMonth: number | null };
}

export type BudgetSource = "tenant" | "plan" | "none";
export const AI_BUDGET_EXCEEDS_PLAN_ALLOWANCE = "AI_BUDGET_EXCEEDS_PLAN_ALLOWANCE";
export const AI_MODEL_NOT_SUPPORTED = "AI_MODEL_NOT_SUPPORTED";
// The budget columns are 32-bit integers: a larger value is a client error, not a database error.
const MAX_BUDGET_INT = 2_147_483_647;

function defaults(companyId: number): EffectiveAiSettings {
  return {
    companyId,
    provider: config.ai.provider,
    model: config.ai.model,
    enabled: true,
    featureFlags: {},
    monthlyTokenBudget: null,
    monthlyCostBudgetMicroUsd: null,
    workflowRules: normalizeWorkflowRules(null),
    hasCustomSettings: false,
    updatedAt: null,
    budgetSource: { tokens: "none", cost: "none" },
    planAllowance: { planVersionId: null, aiTokensPerMonth: null, aiCostMicroUsdPerMonth: null },
  };
}

export function invalidateSettingsCache(companyId: number): void {
  invalidateAiSettingsCache(companyId);
}

// The pinned PUBLISHED plan version's AI allowances (none for a legacy NULL
// reference, an unpinned tenant, or an invalid reference — fail closed to "no
// allowance", never to a budget the row cannot prove).
async function planAllowanceFor(companyId: number): Promise<EffectiveAiSettings["planAllowance"]> {
  const none = { planVersionId: null, aiTokensPerMonth: null, aiCostMicroUsdPerMonth: null };
  const sub = await subsRepo.findByCompanyId(companyId);
  if (!sub || sub.planVersionId == null) return none;
  const version = await subsRepo.findPlanVersionById(sub.planVersionId);
  if (!version || version.planId !== sub.plan || !version.publishedAt) return none;
  const a = allowancesOf(version.snapshot);
  return { planVersionId: version.id, aiTokensPerMonth: a.aiTokensPerMonth, aiCostMicroUsdPerMonth: a.aiCostMicroUsdPerMonth };
}

// Release correction M1 — the plan allowance is a CAP, not a default.
//   • no allowance on the plan version (every legacy / version-1 snapshot, a
//     NULL pin, an invalid reference) → the tenant's own budget applies, or
//     none: exactly the pre-existing behaviour, so grandfathered tenants see
//     no change;
//   • an allowance on the pinned version → the effective budget never exceeds
//     it. A tenant admin may still set a LOWER budget of their own (source
//     "tenant"); a missing or higher tenant value resolves to the allowance
//     (source "plan"). Raising a tenant's allowance is a plan-version decision
//     of the Platform Owner (assign a version with a higher allowance) — never
//     an ordinary tenant setting.
// The single budget engine is unchanged: it keeps reading the effective values.
function capBudget(tenant: number | null, cap: number | null): { value: number | null; source: BudgetSource } {
  if (cap == null) return { value: tenant, source: tenant != null ? "tenant" : "none" };
  if (tenant != null && tenant <= cap) return { value: tenant, source: "tenant" };
  return { value: cap, source: "plan" };
}

export function applyPlanAllowance(
  base: Pick<EffectiveAiSettings, "monthlyTokenBudget" | "monthlyCostBudgetMicroUsd">,
  allowance: EffectiveAiSettings["planAllowance"],
): Pick<EffectiveAiSettings, "monthlyTokenBudget" | "monthlyCostBudgetMicroUsd" | "budgetSource" | "planAllowance"> {
  const tokens = capBudget(base.monthlyTokenBudget, allowance.aiTokensPerMonth);
  const cost = capBudget(base.monthlyCostBudgetMicroUsd, allowance.aiCostMicroUsdPerMonth);
  return {
    monthlyTokenBudget: tokens.value,
    monthlyCostBudgetMicroUsd: cost.value,
    budgetSource: { tokens: tokens.source, cost: cost.source },
    planAllowance: allowance,
  };
}

export async function resolveSettings(companyId: number): Promise<EffectiveAiSettings> {
  const now = Date.now();
  const cached = getCachedAiSettings(companyId, now);
  if (cached) return cached;

  const row = await repo.getSettingsByCompany(companyId);
  const base: EffectiveAiSettings = row
    ? {
        companyId,
        provider: row.provider,
        model: row.model,
        enabled: row.enabled,
        featureFlags: (row.featureFlags ?? {}) as Record<string, boolean>,
        monthlyTokenBudget: row.monthlyTokenBudget,
        monthlyCostBudgetMicroUsd: row.monthlyCostBudgetMicroUsd,
        workflowRules: normalizeWorkflowRules(row.workflowRules),
        hasCustomSettings: true,
        updatedAt: row.updatedAt,
        budgetSource: { tokens: "none", cost: "none" },
        planAllowance: { planVersionId: null, aiTokensPerMonth: null, aiCostMicroUsdPerMonth: null },
      }
    : defaults(companyId);
  const value: EffectiveAiSettings = { ...base, ...applyPlanAllowance(base, await planAllowanceFor(companyId)) };

  if (config.ai.settingsCacheTtlMs > 0) {
    setCachedAiSettings(companyId, value, now + config.ai.settingsCacheTtlMs);
  }
  return value;
}

export function isFeatureEnabled(s: EffectiveAiSettings, feature: AiFeature): boolean {
  return s.enabled && s.featureFlags[feature] !== false;
}

function humanFeature(feature: AiFeature): string {
  return feature.replace(/_/g, " ");
}

export function monthStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function nextMonthStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth() + 1, 1);
}

// Enforcement gate called before an AI provider call. No-op when there is no tenant
// context (system call) or when settings are at their defaults. Throws a clear
// AppError when an admin has disabled the feature (403). Budget enforcement moved to
// reserveBudgetIfConfigured (Batch 6) so it is atomic under concurrency.
export async function ensureAiAllowed(companyId: number | null | undefined, feature: AiFeature): Promise<void> {
  if (companyId == null) return;
  const s = await resolveSettings(companyId);
  if (!s.enabled) {
    throw new AppError(403, "AI features are disabled for your organization", { code: "AI_DISABLED" });
  }
  if (s.featureFlags[feature] === false) {
    throw new AppError(403, `AI ${humanFeature(feature)} is disabled for your organization`, {
      code: "AI_FEATURE_DISABLED",
    });
  }
}

// ---- Batch 6: atomic budget reservation -------------------------------------------

// Reserves a conservative token/cost slice against the tenant's month budget BEFORE
// the provider call (atomic: advisory-locked check + reservation insert in one
// transaction, so concurrent requests cannot collectively overspend). Returns true
// when a reservation was made (caller must release it after finalizing the ledger
// row); false when the tenant has no budgets configured (fast path — no extra I/O).
// Throws the budget-exhausted 429 (with safe metadata for the UI) on denial.
export async function reserveBudgetIfConfigured(
  companyId: number,
  requestId: string,
  model: string,
): Promise<boolean> {
  const s = await resolveSettings(companyId);
  if (s.monthlyTokenBudget == null && s.monthlyCostBudgetMicroUsd == null) return false;

  const reserveTokens = config.ai.budget.reserveTokens;
  // Cost reservation prices the reserved tokens half as input / half as output — a
  // deliberate middle estimate (actual usage replaces it at finalize) — at the model's
  // dearest tier where it has one, so a reservation never under-reserves.
  const reserveCost = ceilingCostMicroUsd(model, reserveTokens / 2, reserveTokens / 2);
  const check = await repo.reserveBudget({
    companyId,
    requestId,
    reserveTokens,
    reserveCostMicroUsd: reserveCost,
    monthFrom: monthStart(),
    tokenBudget: s.monthlyTokenBudget,
    costBudgetMicroUsd: s.monthlyCostBudgetMicroUsd,
    ttlMs: config.ai.budget.reservationTtlMs,
  });
  if (check.ok) return true;

  const resetAt = nextMonthStart().toISOString();
  const details: Record<string, unknown> = {
    kind: check.exceeded,
    periodStart: monthStart().toISOString(),
    resetAt,
    usedTokens: check.usedTokens,
    usedCostUsd: microToUsd(check.usedCostMicroUsd),
    tokenBudget: s.monthlyTokenBudget,
    costBudgetUsd: s.monthlyCostBudgetMicroUsd == null ? null : microToUsd(s.monthlyCostBudgetMicroUsd),
  };
  const message =
    check.exceeded === "tokens"
      ? "Monthly AI token budget exhausted for your organization"
      : "Monthly AI cost budget exhausted for your organization";
  throw new AppError(429, message, { code: "AI_BUDGET_EXCEEDED", details });
}

export async function releaseBudgetReservation(requestId: string): Promise<void> {
  try {
    await repo.releaseReservation(requestId);
  } catch (err) {
    // Non-fatal: the reservation expires on its own TTL.
    logger.warn({ err, requestId }, "Failed to release AI budget reservation (will expire)");
  }
}

// ---- Batch 6: reliable, idempotent ledger writes ------------------------------------

export const AI_LEDGER_RETRY_JOB = "ai:ledger-retry";

// Operational counter for ledger-write failures (surfaced by the alert sweep so an
// operator is notified instead of usage silently under-counting).
let ledgerWriteFailures = 0;
export function ledgerWriteFailureCount(): number {
  return ledgerWriteFailures;
}
export function resetLedgerWriteFailureCount(): void {
  ledgerWriteFailures = 0;
}

export type InvocationStatus =
  | "success"
  | "error"
  | "timeout"
  | "cache_hit"
  | "dedup_reused"
  | "budget_denied"
  | "rate_limited";

export interface RecordInvocationParams {
  requestId: string;
  ctx?: { companyId?: number | null; userId?: number | null; entityType?: string | null; entityId?: number | null };
  feature: AiFeature;
  provider: string;
  model: string;
  promptKey?: string | null;
  promptVersion?: number | null;
  status: InvocationStatus;
  usage: AiUsage;
  costMicroUsd: number;
  latencyMs: number;
  attempts?: number;
  confidence?: number | null;
  errorMessage?: string | null;
  errorCategory?: string | null;
}

function toInsertValues(params: RecordInvocationParams, createdAt: Date) {
  return {
    requestId: params.requestId,
    companyId: params.ctx?.companyId ?? null,
    userId: params.ctx?.userId ?? null,
    entityType: params.ctx?.entityType ?? null,
    entityId: params.ctx?.entityId ?? null,
    feature: params.feature,
    provider: params.provider,
    model: params.model,
    promptKey: params.promptKey ?? null,
    promptVersion: params.promptVersion ?? null,
    status: params.status,
    attempts: params.attempts ?? 1,
    estimatedUsage: params.usage.missingMetadata === true,
    inputTokens: params.usage.inputTokens,
    outputTokens: params.usage.outputTokens,
    totalTokens: params.usage.totalTokens,
    estimatedCostMicroUsd: params.costMicroUsd,
    pricingVersion: params.costMicroUsd > 0 || params.status === "success" ? pricingVersion() : null,
    confidence: params.confidence ?? null,
    latencyMs: params.latencyMs,
    errorMessage: params.errorMessage ?? null,
    errorCategory: params.errorCategory ?? null,
    createdAt,
  };
}

// Append one row to the ledger. NEVER throws (recording must not fail the AI result
// path) but is no longer fire-and-forget-and-lost: the write is awaited, idempotent
// by requestId, and on failure it is (a) logged, (b) counted for the operator alert,
// and (c) re-queued through the existing job queue, which retries with backoff and
// dead-letters visibly. A retried write can never duplicate a row (unique requestId
// + ON CONFLICT DO NOTHING).
// A foreign-key violation means the referenced row (company/user) was deleted
// after the AI call started — the ledger row can never be written, so retrying
// is pointless (it would dead-letter after burning every attempt).
function isForeignKeyViolation(err: unknown): boolean {
  let e: unknown = err;
  while (e && typeof e === "object") {
    if ((e as { code?: unknown }).code === "23503") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

// Returns true when the ledger row is DURABLE — written, queued for retry, or
// intentionally dropped (tenant deleted). Returns false only when both the write
// AND the retry enqueue failed; callers must then keep the budget reservation
// (it expires via TTL) so unrecorded usage cannot silently reopen budget headroom.
export async function recordInvocation(params: RecordInvocationParams): Promise<boolean> {
  const values = toInsertValues(params, new Date());
  try {
    await repo.insertInvocation(values);
    return true;
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      logger.warn(
        { feature: params.feature, requestId: params.requestId },
        "AI ledger row dropped: referenced company/user no longer exists",
      );
      return true;
    }
    ledgerWriteFailures += 1;
    logger.error({ err, feature: params.feature, requestId: params.requestId }, "Failed to record AI invocation; queueing retry");
    try {
      await getQueue().enqueue(
        AI_LEDGER_RETRY_JOB,
        { ...values, createdAt: values.createdAt.toISOString() },
        { dedupeKey: `ai-ledger:${params.requestId}` },
      );
      return true;
    } catch (enqueueErr) {
      logger.error({ err: enqueueErr, requestId: params.requestId }, "Failed to queue AI ledger retry");
      return false;
    }
  }
}

// Job handler body for AI_LEDGER_RETRY_JOB: throws on failure so the queue's
// backoff/dead-letter machinery applies; insert stays idempotent via requestId.
// FK violations are permanent (tenant deleted mid-write) — drop, don't retry.
export async function runLedgerRetryJob(payload: Record<string, unknown>): Promise<void> {
  try {
    await repo.insertInvocation({
      ...(payload as object),
      createdAt: new Date(String(payload.createdAt)),
    } as Parameters<typeof repo.insertInvocation>[0]);
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      logger.warn({ requestId: payload.requestId }, "AI ledger retry dropped: referenced company/user no longer exists");
      return;
    }
    throw err;
  }
}

// ---- Presentation helpers -------------------------------------------------

export function microToUsd(micro: number): number {
  return Number((micro / 1_000_000).toFixed(6));
}

function effectiveFlags(s: EffectiveAiSettings): Record<AiFeature, boolean> {
  const out = {} as Record<AiFeature, boolean>;
  for (const f of AI_FEATURES) out[f] = s.featureFlags[f] !== false;
  return out;
}

// The provider and model that serve this tenant NOW under the platform policy (or, when
// nothing can serve, the ones to report). This is what GET /ai/settings and GET
// /ai/health show, so they always agree with what a request would actually use.
async function effectiveProviderOf(s: EffectiveAiSettings) {
  return platformAi.resolveChainFor({ companyId: s.companyId, tenant: { provider: s.provider, model: s.model } });
}

// The provider and model that serve this tenant now under the platform policy. Features
// stamp an AI-sourced row with who actually served its call (lib/ai.ts servedBy); this is
// the value used where a call left no such record.
export async function resolveRuntime(companyId: number): Promise<{ provider: string; model: string }> {
  return (await effectiveProviderOf(await resolveSettings(companyId))).display;
}

// Providers a tenant setting may name: the ones the Platform Owner has enabled, plus
// the test provider where it is registered. (Naming a real provider is accepted for
// compatibility and stored, but it does not select the vendor — the platform does.)
async function selectableProviders(): Promise<string[]> {
  const { policy } = await platformAi.getPolicyState();
  const real = (["gemini", "anthropic"] as const).filter((p) => policy.providers[p].enabled);
  return stubRegistered() ? [...real, "stub"] : [...real];
}

async function formatSettings(s: EffectiveAiSettings) {
  const chain = await effectiveProviderOf(s);
  return {
    companyId: s.companyId,
    provider: chain.display.provider,
    model: chain.display.model,
    enabled: s.enabled,
    featureFlags: effectiveFlags(s),
    monthlyTokenBudget: s.monthlyTokenBudget,
    monthlyCostBudgetUsd: s.monthlyCostBudgetMicroUsd == null ? null : microToUsd(s.monthlyCostBudgetMicroUsd),
    workflowRules: s.workflowRules,
    hasCustomSettings: s.hasCustomSettings,
    availableProviders: await selectableProviders(),
    updatedAt: s.updatedAt ? s.updatedAt.toISOString() : null,
    // Batch 41: provenance of the effective budgets (tenant override > plan allowance > none).
    budgetSource: s.budgetSource,
    planAllowance: {
      planVersionId: s.planAllowance.planVersionId,
      aiTokensPerMonth: s.planAllowance.aiTokensPerMonth,
      aiCostBudgetUsd: s.planAllowance.aiCostMicroUsdPerMonth == null ? null : microToUsd(s.planAllowance.aiCostMicroUsdPerMonth),
    },
  };
}

export function formatAgg(a: RawAgg) {
  return {
    requests: a.requests,
    success: a.success,
    errors: a.errors,
    failureRate: a.requests > 0 ? Number((a.errors / a.requests).toFixed(4)) : 0,
    cacheHits: a.cacheHits,
    dedupReused: a.dedupReused,
    budgetDenied: a.budgetDenied,
    rateLimited: a.rateLimited,
    estimatedRows: a.estimatedRows,
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
    totalTokens: a.totalTokens,
    costUsd: microToUsd(a.costMicroUsd),
    avgLatencyMs: a.avgLatencyMs,
  };
}

// ---- Public service API ---------------------------------------------------

function requireCompany(user: AuthUser): number {
  if (user.companyId == null) throw new AppError(400, "No company context");
  return user.companyId;
}

export async function getSettings(user: AuthUser) {
  const companyId = requireCompany(user);
  return formatSettings(await resolveSettings(companyId));
}

export async function updateSettings(user: AuthUser, body: Record<string, unknown>) {
  const companyId = requireCompany(user);
  const current = await resolveSettings(companyId);
  const values: Partial<import("@workspace/db").AiSettings> = {};

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw new AppError(400, "enabled must be a boolean");
    values.enabled = body.enabled;
  }
  if (body.provider !== undefined) {
    // Only a provider the Platform Owner has enabled (or the test provider) may be named.
    const allowed = await selectableProviders();
    if (typeof body.provider !== "string" || !allowed.includes(body.provider)) {
      throw new AppError(400, `provider must be one of: ${allowed.join(", ")}`);
    }
    values.provider = body.provider;
  }
  if (body.model !== undefined) {
    if (typeof body.model !== "string" || body.model.trim() === "") throw new AppError(400, "model must be a non-empty string");
    values.model = body.model.trim();
  }
  if (body.featureFlags !== undefined) {
    if (typeof body.featureFlags !== "object" || body.featureFlags === null || Array.isArray(body.featureFlags)) {
      throw new AppError(400, "featureFlags must be an object");
    }
    const incoming = body.featureFlags as Record<string, unknown>;
    const merged: Record<string, boolean> = { ...current.featureFlags };
    for (const [k, v] of Object.entries(incoming)) {
      if (!AI_FEATURES.includes(k as AiFeature)) throw new AppError(400, `Unknown AI feature: ${k}`);
      if (typeof v !== "boolean") throw new AppError(400, `featureFlags.${k} must be a boolean`);
      merged[k] = v;
    }
    values.featureFlags = merged;
  }
  if (body.monthlyTokenBudget !== undefined) {
    values.monthlyTokenBudget = normalizeBudgetInt(body.monthlyTokenBudget, "monthlyTokenBudget");
  }
  if (body.monthlyCostBudgetUsd !== undefined) {
    const usd = normalizeBudgetNumber(body.monthlyCostBudgetUsd, "monthlyCostBudgetUsd");
    values.monthlyCostBudgetMicroUsd = usd == null ? null : Math.round(usd * 1_000_000);
    if (values.monthlyCostBudgetMicroUsd != null && values.monthlyCostBudgetMicroUsd > MAX_BUDGET_INT) throw new AppError(400, `monthlyCostBudgetUsd must not exceed ${microToUsd(MAX_BUDGET_INT)}`);
  }
  if (body.workflowRules !== undefined) {
    if (body.workflowRules === null) {
      values.workflowRules = null; // reset to platform defaults
    } else {
      if (typeof body.workflowRules !== "object" || Array.isArray(body.workflowRules)) {
        throw new AppError(400, "workflowRules must be an object or null");
      }
      const incoming = body.workflowRules as Record<string, unknown>;
      // Merge over the currently-effective rules so a partial PATCH only changes the
      // provided fields. Strict validation (unknown key / non-integer / out of bounds
      // => 400) — silent normalization is reserved for stored data, not client input.
      const merged: Record<string, number> = { ...current.workflowRules };
      for (const [k, v] of Object.entries(incoming)) {
        const bounds = WORKFLOW_RULE_BOUNDS[k as keyof WorkflowRules];
        if (!bounds) throw new AppError(400, `Unknown workflow rule: ${k}`);
        if (typeof v !== "number" || !Number.isInteger(v) || v < bounds.min || v > bounds.max) {
          throw new AppError(400, `workflowRules.${k} must be an integer between ${bounds.min} and ${bounds.max}`);
        }
        merged[k] = v;
      }
      values.workflowRules = merged;
    }
  }

  // Release correction M1 (independent review): the ledger costs a model the
  // platform has no price for at 0, which would make every COST budget — a
  // plan's cost allowance included — unenforceable. A real provider therefore
  // only accepts a priced model. The deterministic stub provider (registered
  // outside production only) keeps its test models.
  // Only a model was sent — a client echoing what GET /ai/settings showed, which is the
  // pair that SERVES the tenant, not necessarily the stored one: store the model with
  // the enabled provider it belongs to, instead of refusing it against a stored
  // provider it never belonged to. (Neither selects the vendor; the platform does.)
  if (values.model !== undefined && values.provider === undefined && current.provider !== "stub") {
    const sent = values.model;
    const owner = (await selectableProviders()).find((p) => isRealProvider(p) && platformAi.catalog.modelsFor(p).includes(sent));
    const storedOk = isRealProvider(current.provider) && platformAi.catalog.modelsFor(current.provider).includes(sent);
    if (owner && !storedOk) values.provider = owner;
  }
  if (values.model !== undefined || values.provider !== undefined) {
    const provider = values.provider ?? current.provider;
    const model = values.model ?? current.model;
    // A real provider takes only its own selectable models (each has a price).
    const selectable = isRealProvider(provider) ? platformAi.catalog.modelsFor(provider) : null;
    if (provider !== "stub" && (!hasPricing(model) || (selectable !== null && !selectable.includes(model)))) {
      const list = selectable ? selectable.filter((m) => !m.startsWith("stub-")) : Object.keys(config.ai.pricing).filter((m) => !m.startsWith("stub-"));
      throw new AppError(400, `model must be one of: ${list.join(", ")}`, { code: AI_MODEL_NOT_SUPPORTED, details: { provider, model } });
    }
  }

  // Rollback safety: a tenant row must stay readable by the releases that predate the
  // platform policy. They resolve `ai_settings.provider` directly and fail every AI call
  // of a tenant whose row names a provider they do not know. Here the stored pair of a
  // real provider selects nothing (the platform policy does), so a pair other than the
  // one those releases know is validated above and then NOT stored: a row that already
  // holds the earlier pair keeps it; any other row (the test provider being left) gets it.
  let nothingToStore = false;
  if (values.provider !== undefined || values.model !== undefined) {
    const resulting = values.provider ?? current.provider;
    if (isRealProvider(resulting) && resulting !== ROLLBACK_SAFE_PROVIDER) {
      if (current.provider === ROLLBACK_SAFE_PROVIDER) {
        delete values.provider;
        delete values.model;
        nothingToStore = Object.keys(values).length === 0;
      } else {
        values.provider = ROLLBACK_SAFE_PROVIDER;
        values.model = config.ai.models[ROLLBACK_SAFE_PROVIDER][0];
      }
    }
  }

  // Release correction M1: a tenant budget above the plan allowance would be
  // capped at resolution time anyway — refuse it explicitly so the admin gets a
  // clear answer instead of a silently ignored value. null (no tenant budget)
  // and any value up to the allowance stay valid.
  const cap = current.planAllowance;
  if (values.monthlyTokenBudget != null && cap.aiTokensPerMonth != null && values.monthlyTokenBudget > cap.aiTokensPerMonth) {
    throw new AppError(400, `monthlyTokenBudget cannot exceed your plan's AI allowance of ${cap.aiTokensPerMonth} tokens per month`, {
      code: AI_BUDGET_EXCEEDS_PLAN_ALLOWANCE,
      details: { field: "monthlyTokenBudget", planAllowance: cap.aiTokensPerMonth, planVersionId: cap.planVersionId },
    });
  }
  if (values.monthlyCostBudgetMicroUsd != null && cap.aiCostMicroUsdPerMonth != null && values.monthlyCostBudgetMicroUsd > cap.aiCostMicroUsdPerMonth) {
    throw new AppError(400, `monthlyCostBudgetUsd cannot exceed your plan's AI allowance of ${microToUsd(cap.aiCostMicroUsdPerMonth)} USD per month`, {
      code: AI_BUDGET_EXCEEDS_PLAN_ALLOWANCE,
      details: { field: "monthlyCostBudgetUsd", planAllowance: microToUsd(cap.aiCostMicroUsdPerMonth), planVersionId: cap.planVersionId },
    });
  }

  if (Object.keys(values).length === 0 && !nothingToStore) throw new AppError(400, "No valid fields to update");

  // A request that named only a valid provider / model pair which is not stored is still a success.
  if (!nothingToStore) {
    await repo.upsertSettings(companyId, values);
    invalidateSettingsCache(companyId);
  }
  return formatSettings(await resolveSettings(companyId));
}

function normalizeBudgetInt(raw: unknown, field: string): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || !Number.isInteger(raw)) {
    throw new AppError(400, `${field} must be a non-negative integer or null`);
  }
  if (raw > MAX_BUDGET_INT) throw new AppError(400, `${field} must not exceed ${MAX_BUDGET_INT}`);
  return raw;
}

function normalizeBudgetNumber(raw: unknown, field: string): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new AppError(400, `${field} must be a non-negative number or null`);
  }
  return raw;
}

// Parses ?from & ?to ISO dates; defaults to the start of the current month → now.
function parseRange(query: Record<string, unknown>): { from: Date; to: Date } {
  const now = new Date();
  const to = parseDate(query.to) ?? now;
  const from = parseDate(query.from) ?? monthStart(now);
  if (from > to) throw new AppError(400, "from must be before to");
  return { from, to };
}

function parseDate(raw: unknown): Date | null {
  if (raw == null || raw === "") return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new AppError(400, "Invalid date");
  return d;
}

// Month budget snapshot for the tenant usage view: limits, month-to-date usage, the
// dominant percentage used, and when the (calendar-month) window resets.
async function budgetSnapshot(companyId: number) {
  const s = await resolveSettings(companyId);
  const used = await repo.monthUsage(companyId, monthStart());
  const pcts: number[] = [];
  if (s.monthlyTokenBudget != null && s.monthlyTokenBudget > 0) {
    pcts.push((used.totalTokens / s.monthlyTokenBudget) * 100);
  }
  if (s.monthlyCostBudgetMicroUsd != null && s.monthlyCostBudgetMicroUsd > 0) {
    pcts.push((used.costMicroUsd / s.monthlyCostBudgetMicroUsd) * 100);
  }
  return {
    tokenBudget: s.monthlyTokenBudget,
    costBudgetUsd: s.monthlyCostBudgetMicroUsd == null ? null : microToUsd(s.monthlyCostBudgetMicroUsd),
    usedTokens: used.totalTokens,
    usedCostUsd: microToUsd(used.costMicroUsd),
    pctUsed: pcts.length === 0 ? null : Number(Math.max(...pcts).toFixed(1)),
    periodStart: monthStart().toISOString(),
    resetAt: nextMonthStart().toISOString(),
  };
}

export async function getUsage(user: AuthUser, query: Record<string, unknown>) {
  const companyId = requireCompany(user);
  const { from, to } = parseRange(query);
  const [totals, byFeature, byDay, recent, budget] = await Promise.all([
    repo.usageTotals(user, from, to, false),
    repo.usageByFeature(user, from, to, false),
    repo.usageByDay(user, from, to, false),
    repo.recentInvocations(user, from, to, false, 25),
    budgetSnapshot(companyId),
  ]);
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    totals: formatAgg(totals),
    byFeature: byFeature.map((f) => ({ feature: f.feature, ...formatAgg(f) })),
    byDay: byDay.map((d) => ({ day: d.day, ...formatAgg(d) })),
    budget,
    recent: recent.map(formatRecent),
  };
}

function parsePlatformFilters(query: Record<string, unknown>): repo.UsageFilters {
  const filters: repo.UsageFilters = {};
  if (query.companyId != null && query.companyId !== "") {
    const cid = parseInt(String(query.companyId));
    if (Number.isNaN(cid) || cid < 1) throw new AppError(400, "Invalid companyId filter");
    filters.companyId = cid;
  }
  if (typeof query.feature === "string" && query.feature !== "") {
    if (!(AI_FEATURES as readonly string[]).includes(query.feature)) {
      throw new AppError(400, "Unknown feature filter");
    }
    filters.feature = query.feature;
  }
  if (typeof query.model === "string" && query.model !== "") {
    filters.model = query.model.slice(0, 100);
  }
  return filters;
}

// Tenants at/near their month budget (>= the approaching-alert percentage).
async function tenantsNearLimit() {
  const budgets = await repo.tenantsWithBudgets();
  if (budgets.length === 0) return [];
  const usage = await repo.monthUsageByCompany(budgets.map((b) => b.companyId), monthStart());
  const out: Array<{
    companyId: number;
    companyName: string | null;
    pctUsed: number;
    usedTokens: number;
    usedCostUsd: number;
    tokenBudget: number | null;
    costBudgetUsd: number | null;
  }> = [];
  for (const b of budgets) {
    const u = usage.get(b.companyId) ?? { totalTokens: 0, costMicroUsd: 0 };
    const pcts: number[] = [];
    if (b.tokenBudget != null && b.tokenBudget > 0) pcts.push((u.totalTokens / b.tokenBudget) * 100);
    if (b.costBudgetMicroUsd != null && b.costBudgetMicroUsd > 0) pcts.push((u.costMicroUsd / b.costBudgetMicroUsd) * 100);
    if (pcts.length === 0) continue;
    const pct = Math.max(...pcts);
    if (pct < config.ai.alerts.approachingBudgetPct) continue;
    out.push({
      companyId: b.companyId,
      companyName: b.companyName,
      pctUsed: Number(pct.toFixed(1)),
      usedTokens: u.totalTokens,
      usedCostUsd: microToUsd(u.costMicroUsd),
      tokenBudget: b.tokenBudget,
      costBudgetUsd: b.costBudgetMicroUsd == null ? null : microToUsd(b.costBudgetMicroUsd),
    });
  }
  return out.sort((a, b) => b.pctUsed - a.pctUsed).slice(0, 50);
}

export async function getPlatformUsage(query: Record<string, unknown>) {
  const { from, to } = parseRange(query);
  const filters = parsePlatformFilters(query);
  const pageRaw = query.page == null || query.page === "" ? 1 : parseInt(String(query.page));
  const sizeRaw = query.pageSize == null || query.pageSize === "" ? 25 : parseInt(String(query.pageSize));
  if (Number.isNaN(pageRaw) || pageRaw < 1) throw new AppError(400, "Invalid page");
  if (Number.isNaN(sizeRaw) || sizeRaw < 1 || sizeRaw > 100) throw new AppError(400, "Invalid pageSize (1-100)");

  const [totals, byFeature, byDay, byCompany, failures, nearLimit] = await Promise.all([
    repo.usageTotals(undefined, from, to, true, filters),
    repo.usageByFeature(undefined, from, to, true, filters),
    repo.usageByDay(undefined, from, to, true, filters),
    repo.usageByCompany(from, to, filters, sizeRaw, (pageRaw - 1) * sizeRaw),
    repo.failureCategories(undefined, from, to, true, filters),
    tenantsNearLimit(),
  ]);
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    filters: {
      companyId: filters.companyId ?? null,
      feature: filters.feature ?? null,
      model: filters.model ?? null,
    },
    totals: formatAgg(totals),
    byFeature: byFeature.map((f) => ({ feature: f.feature, ...formatAgg(f) })),
    byDay: byDay.map((d) => ({ day: d.day, ...formatAgg(d) })),
    byCompany: {
      items: byCompany.items.map((c) => ({ companyId: c.companyId, companyName: c.companyName, ...formatAgg(c) })),
      total: byCompany.total,
      page: pageRaw,
      pageSize: sizeRaw,
    },
    failureCategories: failures,
    tenantsNearLimit: nearLimit,
  };
}

export async function getHealth(user: AuthUser) {
  const companyId = requireCompany(user);
  const settings = await resolveSettings(companyId);
  const to = new Date();
  const from = new Date(to.getTime() - 24 * 60 * 60 * 1000);
  const last24h = await repo.usageTotals(user, from, to, false);
  // Ready when some enabled provider can serve this tenant now (a credential is
  // present) — the same resolution a request goes through, without calling a provider.
  // While restricted acceptance mode is on, a company that is not on the AI allow-list
  // is not served whatever the providers can do: "not_authorized" (it learns about
  // itself only — never the list).
  // Nothing about providers or models is shown to such a company.
  const chain = await effectiveProviderOf(settings);
  const authorized = await platformAi.tenantAuthorizedNow(companyId);
  const configured = authorized && chain.candidates.length > 0;
  return {
    provider: authorized ? chain.display.provider : null,
    model: authorized ? chain.display.model : null,
    configured,
    status: !authorized ? "not_authorized" : configured ? "ok" : "unconfigured",
    pricingAvailable: authorized && hasPricing(chain.display.model),
    last24h: {
      requests: last24h.requests,
      errors: last24h.errors,
      failureRate: last24h.requests > 0 ? Number((last24h.errors / last24h.requests).toFixed(4)) : 0,
      avgLatencyMs: last24h.avgLatencyMs,
    },
    checkedAt: to.toISOString(),
  };
}

function formatRecent(r: repo.RecentInvocation) {
  return {
    id: r.id,
    feature: r.feature,
    status: r.status,
    model: r.model,
    totalTokens: r.totalTokens,
    costUsd: microToUsd(r.estimatedCostMicroUsd),
    latencyMs: r.latencyMs,
    confidence: r.confidence,
    userId: r.userId,
    createdAt: r.createdAt.toISOString(),
  };
}
