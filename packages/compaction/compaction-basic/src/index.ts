/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type {
  CompactionPreparation,
  CompactionPreparationProgress,
  CompactionPreparationRequest,
  CompactionPolicyUpdateRequest,
  CompactionPromptSet,
  CompactionResult,
  CompactionSessionPolicy,
  CompactionTrigger,
} from '@deepseek-ai/dsh-compaction'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { Session } from '@deepseek-ai/dsh-session'
import { CONTEXT_WINDOW_EXCEEDED_CODE, assertNever } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/brand'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  commitPreparedSurfaceRegion,
  compactSurfaceRegion,
  selectCompactableRange,
} from './region.ts'
import { prepareSurfaceRegion } from './preparation.ts'
import { resolveSummarizationTarget, summarizeWithLlm } from './summarizer.ts'
import type {
  SummarizationInput,
  SummarizationTarget,
  SummaryConfig,
  SummaryResult,
} from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedConfig,
} from './types.ts'
import {
  latestPolicyEvent,
  normalizePolicyOverrides,
  policyOverridesEqual,
  resolveSessionPolicy,
} from './policy.ts'
import {
  preparationPrompts,
} from './prompts.ts'

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** The region transaction's view of this service's dynamically dispatched summarizer. */
type RegionSummarize = (
  input: SummarizationInput,
  agent: Agent,
  signal?: AbortSignal,
  maxTokens?: number,
) => Promise<SummaryResult>

/** Resolved summarization capacity used to plan reviewed range calls. */
interface PreparationTarget {
  readonly provider: string
  readonly model: string
  readonly contextWindow: number
  readonly maxOutputTokens?: number
}

interface CachedSessionPolicy {
  readonly eventSeq: number | null
  withoutManagement?: CompactionSessionPolicy
  withManagement?: CompactionSessionPolicy
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(
  session: Session,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) {
    return undefined
  }
  return { provider: config.provider, model: config.model }
}

/** Resolve the conversation target used to select an optional policy override. */
function conversationTarget(
  agent: Agent,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const routed = routedTarget(agent.session)
  if (routed !== undefined) return routed
  if (agent.options.provider === undefined || agent.options.provider.length === 0
    || agent.options.model === undefined || agent.options.model.length === 0) return undefined
  return { provider: agent.options.provider, model: agent.options.model }
}

const thresholdRatioSchema = z.number()
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)
const preparationOutputRatioSchema = z.number().min(Number.MIN_VALUE).max(1)
const preparationOutputTokensSchema = z.number().step(1).min(1)
const preparationConcurrencySchema = z.number().step(1).min(1)
const promptSchema = z.string()

const promptsSchema = z.object({
  automatic: promptSchema,
  rangeDirect: promptSchema,
  rangeMap: promptSchema,
  rangeReduce: promptSchema,
  checkpointPreamble: promptSchema,
  agentManagement: promptSchema,
})

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
  preparationOutputRatio: preparationOutputRatioSchema,
  preparationMinOutputTokens: preparationOutputTokensSchema,
  preparationMaxOutputTokens: preparationOutputTokensSchema,
  preparationConcurrency: preparationConcurrencySchema,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    preparationOutputRatio: preparationOutputRatioSchema,
    preparationMinOutputTokens: preparationOutputTokensSchema,
    preparationMaxOutputTokens: preparationOutputTokensSchema,
    preparationConcurrency: preparationConcurrencySchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    agentManagement: z.boolean(),
    prompts: promptsSchema,
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly managementNeeded = new WeakSet<Agent>()
  private readonly policyCache = new WeakMap<Session, CachedSessionPolicy>()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    if (this.config.auto || this.config.agentManagement) this._registerAutomaticCompaction()
  }

  /** Read one Session's effective switches and editable prompts through indexed policy events. */
  override readPolicy(agent: Agent): CompactionSessionPolicy {
    const event = latestPolicyEvent(agent.session)
    const eventSeq = event?.seq ?? null
    const needed = this.managementNeeded.has(agent)
    const cached = this.policyCache.get(agent.session)
    if (cached?.eventSeq === eventSeq) {
      const value = needed ? cached.withManagement : cached.withoutManagement
      if (value !== undefined) return value
    }
    const value = resolveSessionPolicy(this.config, event, needed)
    const next: CachedSessionPolicy = cached?.eventSeq === eventSeq ? cached : { eventSeq }
    if (needed) next.withManagement = value
    else next.withoutManagement = value
    this.policyCache.set(agent.session, next)
    return value
  }

  /** Durably replace one complete Session override snapshot after a revision check. */
  override async updatePolicy(
    agent: Agent,
    request: CompactionPolicyUpdateRequest,
    signal: AbortSignal,
  ): Promise<CompactionSessionPolicy> {
    signal.throwIfAborted()
    const event = latestPolicyEvent(agent.session)
    const currentSeq = event?.seq ?? null
    if (request.expectedEventSeq !== currentSeq) {
      throw new Error(
        `compaction policy changed before update (expected ${String(request.expectedEventSeq)}, `
        + `current ${String(currentSeq)})`,
      )
    }
    const overrides = normalizePolicyOverrides(request.overrides)
    if (!policyOverridesEqual(event?.data ?? {}, overrides)) {
      agent.session.append('compaction/policy', overrides)
      await this.ctx.sessions.flush(agent.session)
      signal.throwIfAborted()
    }
    return this.readPolicy(agent)
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      this.managementNeeded.delete(agent)
      if (!signal.aborted) {
        const sessionPolicy = this.readPolicy(agent)
        try {
          if (sessionPolicy.automatic.enabled) {
            const result = await this.compactIfNeeded(agent, 'pressure', signal)
            if (result !== null) logResult(result, 'step pressure')
          }
          if (sessionPolicy.agentManagement.enabled
            && await this.pressureRequiresManagement(agent, signal)) {
            this.managementNeeded.add(agent)
          }
        } catch (error: unknown) {
          if (sessionPolicy.agentManagement.enabled) this.managementNeeded.add(agent)
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        this.overflowRetries.delete(agent)
        this.managementNeeded.delete(agent)
      }
    })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      if (!this.readPolicy(agent).automatic.enabled) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.compactIfNeeded(agent, 'context-overflow', signal)
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @param maxTokens - optional operation-specific output cap.
   * @param targetOverride - optional stable provider/model route for a reviewed preparation.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
    maxTokens?: number,
    targetOverride?: SummarizationTarget,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent)
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    const effective = targetOverride === undefined
      ? config
      : {
        ...config,
        summarizationProvider: targetOverride.provider,
        summarizationModel: targetOverride.model,
      }
    return summarizeWithLlm(this.ctx, effective, input, agent, signal, maxTokens ?? config.maxTokens)
  }

  /**
   * Resolve the exact summarization model capacity used for reviewed ranges.
   * A subclass whose summarizer does not use `ctx.llm` overrides this together
   * with {@link BasicCompactionEngine.summarize}.
   * @param config - effective policy that selects the summarization route.
   * @param agent - owner supplying durable and fallback routes.
   * @param signal - cancellation for adapter-owned metadata lookup.
   * @returns the exact route, context capacity, and optional output capability.
   */
  protected async resolvePreparationTarget(
    config: SummaryConfig,
    agent: Agent,
    signal: AbortSignal,
  ): Promise<PreparationTarget> {
    const target = resolveSummarizationTarget(config, agent)
    const model = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const contextWindow = model.context?.contextWindow
    if (contextWindow === undefined) {
      throw new Error(
        `range compaction requires context capacity for ${target.provider}/${target.model}`,
      )
    }
    return {
      ...target,
      contextWindow,
      ...model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens },
    }
  }

  /** Whether the routed request has reached the same threshold automatic pressure uses. */
  private async pressureRequiresManagement(agent: Agent, signal: AbortSignal): Promise<boolean> {
    const target = routedTarget(agent.session)
    if (target === undefined) return false
    const context = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context
    const targetKey = `${target.provider}/${target.model}`
    if (context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const policy = resolveTargetPolicy(this.config, target)
    const spec = resolveCompactSpec(policy, context.contextWindow)
    return this.ctx.tokenMeter.measureTotals(agent.session).totalTokens >= spec.thresholdTokens
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const target = routedTarget(agent.session)
    if (target === undefined) return null
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session)
    switch (trigger) {
      case 'context-overflow':
        break
      case 'pressure':
        break
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }

    // Pruning is optional so compaction-basic remains independently composable.
    // Overflow always qualifies; pressure first resolves the routed model's
    // capacity and checks its target-specific threshold.
    const prune = this.ctx.get('toolResultPruner')

    if (trigger === 'context-overflow') {
      if (prune !== undefined) {
        prune.pruneSession(agent.session)
        measurement = meter.measure(agent.session)
      }
      const range = selectCompactableRange(agent.session, measurement, 0)
      if (range === null) return null
      return this.compactRegion(range.start, range.end, agent, signal)
    }

    const context = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const spec = resolveCompactSpec(policy, context.contextWindow)
    if (measurement.totalTokens < spec.thresholdTokens) return null

    // Once pressure qualifies, land the model-free pass before choosing a
    // summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session)
    }
    if (measurement.totalTokens < spec.thresholdTokens) return null

    let result: CompactionResult | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
      if (range === null) {
        /* v8 ignore else -- concrete replacement preserves a compactable checkpoint; subclass hooks cannot mutate it. */
        if (result === null) return null
        /* v8 ignore next -- paired with the defensive post-success branch above. */
        break
      }
      result = await this.compactRegion(range.start, range.end, agent, signal)
      measurement = meter.measure(agent.session)
      if (measurement.totalTokens < spec.thresholdTokens) return result
    }

    throw new Error(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: number,
    end: number,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return compactSurfaceRegion(
      this.regionDependencies(agent),
      agent.session,
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface' },
      signal,
    )
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
          )
          if (range === null) return null
          return await compactSurfaceRegion(
            this.regionDependencies(agent),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Prepare one reviewed range without changing its current surface membership. */
  override async prepareRegion(
    request: CompactionPreparationRequest,
    agent: Agent,
    signal: AbortSignal,
    onProgress: (progress: CompactionPreparationProgress) => Promise<void>,
  ): Promise<CompactionPreparation> {
    const sessionPolicy = this.readPolicy(agent)
    const target = conversationTarget(agent)
    const policy = target === undefined ? this.config : resolveTargetPolicy(this.config, target)
    const preparationTarget = await this.resolvePreparationTarget(policy, agent, signal)
    return prepareSurfaceRegion({
      meter: this.ctx.tokenMeter,
      target: preparationTarget,
      outputRatio: policy.preparationOutputRatio,
      minOutputTokens: policy.preparationMinOutputTokens,
      maxOutputTokens: policy.preparationMaxOutputTokens,
      concurrency: policy.preparationConcurrency,
      prompts: preparationPrompts(sessionPolicy.prompts.effective),
      promptPolicySeq: sessionPolicy.eventSeq,
      summarize: (input, maxTokens, owner, abort) => this.summarize(
        input,
        owner,
        abort,
        maxTokens,
        preparationTarget,
      ),
    }, request, agent, signal, onProgress)
  }

  /** Commit one reviewed preparation through short idle maintenance and flush it. */
  override commitPrepared(
    preparation: CompactionPreparation,
    summary: readonly import('@deepseek-ai/dsh-llm').ContentBlock[],
    source: 'generated' | 'human' | 'model',
    admission: 'idle' | 'current-turn',
    agent: Agent,
    signal: AbortSignal,
  ): Promise<CompactionResult> {
    signal.throwIfAborted()
    if (admission === 'current-turn') {
      return commitPreparedSurfaceRegion(
        this.regionDependencies(agent),
        preparation,
        summary,
        source,
        'current-turn',
        agent,
        signal,
      )
    }
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        operationSignal.throwIfAborted()
        return commitPreparedSurfaceRegion(
          this.regionDependencies(agent),
          preparation,
          summary,
          source,
          null,
          agent,
          operationSignal,
          async () => { await this.ctx.sessions.flush(agent.session) },
        )
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'prepared compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Bind the effective token meter, prompt snapshot, and dynamically dispatched summarizer hook. */
  private regionDependencies(agent: Agent): {
    meter: TokenMeter
    prompts: Pick<CompactionPromptSet, 'automatic' | 'checkpointPreamble'>
    summarize: RegionSummarize
  } {
    const prompts = this.readPolicy(agent).prompts.effective
    return {
      meter: this.ctx.tokenMeter,
      prompts: {
        automatic: prompts.automatic,
        checkpointPreamble: prompts.checkpointPreamble,
      },
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
    }
  }
}

export default BasicCompactionEngine
