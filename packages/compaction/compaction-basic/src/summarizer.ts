/**
 * Default one-shot summarization and durable checkpoint framing.
 *
 * @module @deepseek-ai/dsh-compaction-basic/summarizer
 */

import type { Context } from '@deepseek-ai/cordis'
import { contentHasImage, createUserMessage, BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, FinishReason, GenerateOptions, Message, TokenUsage, ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { renderRangePrompt } from './prompts.ts'

/** Resolved policy fields needed to choose and cap one summarization call. */
export interface SummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
}

/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * The replayed conversation surface the summarizer condenses. Reproducing the
 * last routed request's system prompt, tools, and leading messages verbatim
 * lets the auxiliary call reuse the provider's warm prefix cache; the trailing
 * compaction instruction is then the only novel input.
 */
export interface PrefixSummarizationInput {
  readonly kind?: 'prefix'
  /** The conversation's own system prompt, reused for prefix-cache alignment; absent for a system-less request. */
  readonly system?: string
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /** The shadowed region, in surface order, that precedes the compaction instruction. */
  readonly messages: readonly Message[]
  /** Exact final user instruction captured for this operation. */
  readonly prompt: string
  /** Exact checkpoint preamble captured for the eventual replacement. */
  readonly checkpointPreamble: string
}

/** Position-local canonical document used by reviewed range compaction. */
export interface RangeSummarizationInput {
  readonly kind: 'range'
  readonly stage: 'direct' | 'map' | 'reduce'
  readonly document: string
  readonly preservationBrief?: string
  readonly promptTemplate: string
  readonly checkpointPreamble: string
}

/** One prefix-cache or position-local summarization input. */
export type SummarizationInput = PrefixSummarizationInput | RangeSummarizationInput

/**
 * Build the exact position-local user message used for a reviewed range call.
 * @param input - direct, map, or reduce document and preservation brief.
 * @returns one detached model message suitable for pricing or dispatch.
 */
export function rangeSummarizationMessage(input: RangeSummarizationInput): Message {
  return createUserMessage({
    content: [{ type: 'text', text: renderRangePrompt(
      input.promptTemplate,
      input.document,
      input.preservationBrief,
    ) }],
    source: { kind: 'plugin', plugin: 'dsh-compaction-basic' },
  })
}

/** Safe summary content plus the exact auxiliary call envelope recorded with it. */
export type SummaryResult = {
  summary: ContentBlock[]
  provider: string
  model: string
  maxTokens?: number
  /** Provider-reported usage for this summarization request. */
  usage?: TokenUsage
} & (
  | {
    /** Complete provider output before the text-only summary projection. */
    rawOutput: ContentBlock[]
    /** Identifies exactly one call through this context's `ctx.llm.stream()`. */
    llmStreamCall: true
  }
  | {
    /** Optional complete output from an unmarked template, remote, or other summarizer. */
    rawOutput?: ContentBlock[]
    /** An unmarked result does not identify a call through this context's LLM seam. */
    llmStreamCall?: never
  }
)

/** Exact provider/model route used by one summarization call. */
export interface SummarizationTarget {
  readonly provider: string
  readonly model: string
}

/**
 * Resolve the configured, latest routed, or Agent fallback summarization target.
 * @param config - resolved compaction policy.
 * @param agent - supplies the latest durable route and fallback options.
 * @returns the exact provider/model route.
 * @throws when no complete route is available.
 */
export function resolveSummarizationTarget(
  config: SummaryConfig,
  agent: Agent,
): SummarizationTarget {
  const latest = agent.session.requestHeader()?.config
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const agentTarget = agent.options.provider !== undefined
    && agent.options.provider.length > 0
    && agent.options.model !== undefined
    && agent.options.model.length > 0
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const target = configured ?? latest ?? agentTarget
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields',
    )
  }
  return { provider: target.provider, model: target.model }
}

/**
 * Run the default cache-reusing `ctx.llm.stream()` summarization call: replay
 * the conversation prefix, then append the compaction instruction as the final
 * user message so the provider's warm prefix cache is reused.
 * @param ctx - context providing the LLM service.
 * @param config - resolved backend configuration.
 * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
 * @param agent - supplies routed-model history, fallback model, and session id.
 * @param signal - optional cancellation forwarded to the adapter.
 * @param maxTokens - operation-specific output cap; the policy cap is the default.
 * @returns safe text-only summary blocks and the exact call envelope and output.
 */
export async function summarizeWithLlm(
  ctx: Context,
  config: SummaryConfig,
  input: SummarizationInput,
  agent: Agent,
  signal?: AbortSignal,
  maxTokens: number = config.maxTokens,
): Promise<SummaryResult> {
  const target = resolveSummarizationTarget(config, agent)

  const assembler = new BlockAssembler()
  const range = input.kind === 'range'
  const prompt = range
    ? renderRangePrompt(input.promptTemplate, input.document, input.preservationBrief)
    : input.prompt
  const messages: Message[] = range
    ? [createUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'plugin', plugin: 'dsh-compaction-basic' },
    })]
    : [
      ...input.messages,
      createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'plugin', plugin: 'dsh-compaction-basic' },
      }),
    ]
  const options: GenerateOptions = {
    provider: target.provider,
    model: target.model,
    messages,
    ...range || input.system === undefined ? {} : { system: input.system },
    ...range || input.tools === undefined ? {} : { tools: [...input.tools] },
    maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error

  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/**
 * Wrap raw summary blocks in the durable checkpoint framing.
 * @param summary - safe text-only model output.
 * @param checkpointPreamble - exact model-visible checkpoint guidance.
 * @returns content for the synthesized replacement user message.
 */
export function frameSummary(
  summary: readonly ContentBlock[],
  checkpointPreamble: string,
): ContentBlock[] {
  return [
    { type: 'text', text: `${checkpointPreamble}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & { code?: string }
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)') as Error & { code?: string }
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/** Reject visual output and keep only text before synthesizing a user message. */
function summaryText(
  blocks: readonly ContentBlock[],
): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
}
