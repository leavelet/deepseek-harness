/** Position-local map/reduce preparation over one stable current-surface range. */

import { createHash } from 'node:crypto'
import {
  compactionPreparationDigest,
  toolPairingCutBalances,
} from '@deepseek-ai/dsh-compaction'
import type {
  CompactionPreparation,
  CompactionPreparationCall,
  CompactionPreparationChunk,
  CompactionPreparationProgress,
  CompactionPreparationRequest,
} from '@deepseek-ai/dsh-compaction'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'

interface PreparationDependencies {
  readonly meter: TokenMeter
  readonly chunkTokens: number
  readonly concurrency: number
  summarize(input: SummarizationInput, agent: Agent, signal?: AbortSignal): Promise<SummaryResult>
}

interface DocumentChunk {
  readonly descriptor: CompactionPreparationChunk
  readonly document: string
}

interface ReductionValue {
  readonly summary: ContentBlock[]
  readonly chunkIndexes: number[]
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Produce a reviewable summary without mutating the Session surface.
 * @param dependencies - meter, bounded call policy, and provider hook.
 * @param request - durable selected-span facts recorded by the caller.
 * @param agent - Agent whose scoped summarizer runs the calls.
 * @param signal - cancellation forwarded to every call.
 * @param onProgress - durable recorder for completed calls.
 * @returns deterministic chunks, call facts, and one final summary.
 */
export async function prepareSurfaceRegion(
  dependencies: PreparationDependencies,
  request: CompactionPreparationRequest,
  agent: Agent,
  signal: AbortSignal,
  onProgress: (progress: CompactionPreparationProgress) => Promise<void>,
): Promise<CompactionPreparation> {
  signal.throwIfAborted()
  const chunks = mapChunks(dependencies, request, agent)
  const calls: CompactionPreparationCall[] = []
  let nextCallIndex = chunks.length
  const mapCalls = await mapConcurrent(chunks, dependencies.concurrency, async (chunk) => {
    signal.throwIfAborted()
    const result = await dependencies.summarize({
      kind: 'range',
      stage: 'map',
      document: chunk.document,
      ...request.preservationBrief === undefined ? {} : { preservationBrief: request.preservationBrief },
    }, agent, signal)
    return callFrom(result, chunk.descriptor.index, 'map', [chunk.descriptor.index])
  })
  for (const call of mapCalls.sort((left, right) => left.index - right.index)) {
    calls.push(call)
    await onProgress({ kind: 'call', call })
  }

  let values: ReductionValue[] = mapCalls.map(call => ({
    summary: call.summary,
    chunkIndexes: [...call.chunkIndexes],
  }))
  const allChunks = [...chunks.map(chunk => chunk.descriptor)]
  let reductionRound = 0
  while (values.length > 1) {
    signal.throwIfAborted()
    reductionRound += 1
    if (reductionRound > 16) throw new Error('range compaction exceeded the reduction-round limit')
    const reductionChunks = reduceChunks(
      values,
      dependencies.chunkTokens,
      request,
      allChunks.length,
    )
    allChunks.push(...reductionChunks.map(chunk => chunk.descriptor))
    const callBase = nextCallIndex
    const reducedCalls = await mapConcurrent(reductionChunks, dependencies.concurrency, async (chunk, position) => {
      signal.throwIfAborted()
      const result = await dependencies.summarize({
        kind: 'range',
        stage: 'reduce',
        document: chunk.document,
        ...request.preservationBrief === undefined ? {} : { preservationBrief: request.preservationBrief },
      }, agent, signal)
      return callFrom(result, callBase + position, 'reduce', chunkSources(chunk.document))
    })
    nextCallIndex += reductionChunks.length
    for (const call of reducedCalls.sort((left, right) => left.index - right.index)) {
      calls.push(call)
      await onProgress({ kind: 'call', call })
    }
    values = reducedCalls.map(call => ({ summary: call.summary, chunkIndexes: [...call.chunkIndexes] }))
  }
  const final = values[0]
  if (final === undefined) throw new Error('range compaction produced no summary calls')
  return {
    request: structuredClone(request),
    chunks: allChunks.map(chunk => structuredClone(chunk)),
    calls: calls.map(call => structuredClone(call)),
    summary: structuredClone(final.summary),
  }
}

/** Capture, validate, balance, and chunk the selected stable surface. */
function mapChunks(
  dependencies: PreparationDependencies,
  request: CompactionPreparationRequest,
  agent: Agent,
): DocumentChunk[] {
  const session = agent.session
  const surface = session.readSurface()
  const nodes = surface.nodes
  const startIndex = nodes.indexOf(request.start)
  const endIndex = nodes.indexOf(request.end)
  if (startIndex < 0 || endIndex < startIndex) throw new Error('range preparation target is not current')
  const selected = nodes.slice(startIndex, endIndex + 1)
  if (compactionPreparationDigest(selected) !== request.shadowedDigest
    || selected.length !== request.shadowedSeqs.length
    || selected.some((seq, index) => seq !== request.shadowedSeqs[index])) {
    throw new Error('range preparation membership changed before summarization')
  }
  const selectedStart = selected[0]
  const selectedEnd = selected.at(-1)
  if (selectedStart === undefined || selectedEnd === undefined) throw new Error('range preparation target is empty')
  const balances = toolPairingCutBalances(session)
  if (balances.length !== nodes.length + 1) {
    throw new Error('range preparation tool balance does not match the captured surface')
  }
  if (balances[startIndex] !== true) {
    throw new Error('range preparation start is not tool-pairing balanced')
  }
  if (balances[endIndex + 1] !== true) {
    throw new Error('range preparation end is not tool-pairing balanced')
  }
  const measurement = dependencies.meter.measureRange(session, startIndex, endIndex + 1)
  const priced = measurement.nodes
  if (priced.length !== selected.length || priced.some((node, index) => node.seq !== selected[index])) {
    throw new Error('range preparation pricing does not match selected membership')
  }
  const pricedTotal = priced.reduce((sum, node) => sum + node.tokens, 0)
  if (pricedTotal !== request.shadowedTokenCount) {
    throw new Error('range preparation token price changed before summarization')
  }

  const log = surface.log
  const units: Array<{ startSeq: number; endSeq: number; tokens: number; document: string }> = []
  let unitStart = 0
  for (let index = 0; index < selected.length; index += 1) {
    const seq = selected[index]
    if (seq === undefined) throw new Error('range preparation selected membership has a hole')
    if (balances[startIndex + index + 1] !== true && index + 1 < selected.length) continue
    const unitSeqs = selected.slice(unitStart, index + 1)
    const events = unitSeqs.map((unitSeq) => {
      const event = log.at(unitSeq)
      if (event === undefined) throw new Error(`range preparation surface seq ${unitSeq} is missing`)
      return event
    })
    const unitStartSeq = unitSeqs[0]
    const unitEndSeq = unitSeqs.at(-1)
    if (unitStartSeq === undefined || unitEndSeq === undefined) {
      throw new Error('range preparation constructed an empty balanced unit')
    }
    units.push({
      startSeq: unitStartSeq,
      endSeq: unitEndSeq,
      tokens: priced.slice(unitStart, index + 1).reduce((sum, node) => sum + node.tokens, 0),
      document: renderUnit(unitSeqs, events),
    })
    unitStart = index + 1
  }
  return chunkUnits(units, dependencies.chunkTokens)
}

/** Group balanced units and split one oversized canonical unit document by text part. */
function chunkUnits(
  units: readonly { startSeq: number; endSeq: number; tokens: number; document: string }[],
  limit: number,
): DocumentChunk[] {
  const chunks: DocumentChunk[] = []
  let pending: typeof units[number][] = []
  let pendingTokens = 0
  const flush = (): void => {
    if (pending.length === 0) return
    const first = pending[0]
    const last = pending.at(-1)
    if (first === undefined || last === undefined) throw new Error('range preparation lost a pending chunk boundary')
    const document = pending.map(unit => unit.document).join('\n\n')
    chunks.push(documentChunk(
      chunks.length,
      'map',
      first.startSeq,
      last.endSeq,
      1,
      1,
      pendingTokens,
      document,
    ))
    pending = []
    pendingTokens = 0
  }
  for (const unit of units) {
    if (unit.tokens <= limit) {
      if (pending.length > 0 && pendingTokens + unit.tokens > limit) flush()
      pending.push(unit)
      pendingTokens += unit.tokens
      continue
    }
    flush()
    const chars = Math.max(1, limit * 4)
    const documents = splitByGraphemes(unit.document, chars)
    const parts = documents.length
    for (const [part, document] of documents.entries()) {
      chunks.push(documentChunk(
        chunks.length,
        'map',
        unit.startSeq,
        unit.endSeq,
        part + 1,
        parts,
        Math.ceil(unit.tokens / parts),
        document,
      ))
    }
  }
  flush()
  return chunks
}

/** Build reducer documents under the same estimated input limit. */
function reduceChunks(
  values: readonly ReductionValue[],
  limit: number,
  request: CompactionPreparationRequest,
  firstIndex: number,
): DocumentChunk[] {
  const documents = values.map((value, index) => {
    const body = summaryText(value.summary)
    return {
      body: `<partial-summary index="${index}" source-chunks="${value.chunkIndexes.join(',')}">\n${body}\n</partial-summary>`,
      source: value.chunkIndexes,
    }
  })
  const chunks: DocumentChunk[] = []
  const maxChars = Math.max(1, limit * 4)
  let pending: typeof documents = []
  let length = 0
  const flush = (): void => {
    if (pending.length === 0) return
    const document = pending.map(item => item.body).join('\n\n')
    const source = [...new Set(pending.flatMap(item => item.source))].sort((a, b) => a - b)
    const tagged = `${document}\n<source-chunks>${source.join(',')}</source-chunks>`
    chunks.push(documentChunk(
      firstIndex + chunks.length,
      'reduce',
      request.start,
      request.end,
      1,
      1,
      Math.ceil(tagged.length / 4),
      tagged,
    ))
    pending = []
    length = 0
  }
  for (const document of documents) {
    if (pending.length > 0 && length + document.body.length > maxChars) flush()
    pending.push(document)
    length += document.body.length
  }
  flush()
  return chunks
}

/** Canonical text representation of one tool-balanced current-surface unit. */
function renderUnit(seqs: readonly number[], events: readonly SessionEvent[]): string {
  const messages = events.map(event => deriveEventMessage(event)).filter((message): message is Message => message !== null)
  return [
    `<context-unit start-seq="${seqs[0]}" end-seq="${seqs.at(-1)}">`,
    ...messages.map(renderMessage),
    '</context-unit>',
  ].join('\n')
}

/** Render one message and every content block without dropping literal values. */
function renderMessage(message: Message): string {
  return [
    `<message role="${message.role}">`,
    ...message.content.map(renderBlock),
    '</message>',
  ].join('\n')
}

function renderBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'text': return `<text>\n${block.text}\n</text>`
    case 'reasoning': return `<reasoning>\n${block.text}\n</reasoning>`
    case 'image': return `<image>${JSON.stringify(block.attachment)}</image>`
    case 'tool-call': return `<tool-call name=${JSON.stringify(block.name)} id=${JSON.stringify(block.id)}>\n${block.arguments}\n</tool-call>`
    case 'tool-result': return [
      `<tool-result call-id=${JSON.stringify(block.toolCallId)} error="${block.isError === true}">`,
      ...block.content.map(renderBlock),
      '</tool-result>',
    ].join('\n')
  }
}

/** Extract text-only summary output into one reducer document. */
function summaryText(summary: readonly ContentBlock[]): string {
  return summary.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

/** Build one immutable chunk descriptor and retain its document privately. */
function documentChunk(
  index: number,
  stage: 'map' | 'reduce',
  startSeq: number,
  endSeq: number,
  part: number,
  parts: number,
  estimatedTokens: number,
  document: string,
): DocumentChunk {
  return {
    descriptor: {
      index,
      stage,
      startSeq,
      endSeq,
      part,
      parts,
      estimatedTokens,
      inputDigest: createHash('sha256').update(document).digest('base64url'),
    },
    document,
  }
}

/** Convert one provider result into the durable call vocabulary. */
function callFrom(
  result: SummaryResult,
  index: number,
  stage: 'map' | 'reduce',
  chunkIndexes: number[],
): CompactionPreparationCall {
  const provenance = result.llmStreamCall === true
    ? { rawOutput: structuredClone(result.rawOutput), llmStreamCall: true as const }
    : result.rawOutput === undefined ? {} : { rawOutput: structuredClone(result.rawOutput) }
  return {
    index,
    stage,
    chunkIndexes: [...chunkIndexes],
    summary: structuredClone(result.summary),
    provider: result.provider,
    model: result.model,
    ...result.maxTokens === undefined ? {} : { maxTokens: result.maxTokens },
    ...result.usage === undefined ? {} : { usage: structuredClone(result.usage) },
    ...provenance,
  }
}

/** Read reducer source chunk ids from the private tag appended by {@link reduceChunks}. */
function chunkSources(document: string): number[] {
  const match = /<source-chunks>([\d,]*)<\/source-chunks>$/.exec(document)
  if (match?.[1] === undefined || match[1] === '') return []
  return match[1].split(',').map(Number)
}

/** Ordered result map with a fixed number of concurrently active workers. */
async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length)
  const entries = values.entries()
  const failures: unknown[] = []
  const run = async (): Promise<void> => {
    while (failures.length === 0) {
      const next = entries.next()
      if (next.done) return
      const [index, value] = next.value
      try {
        results[index] = await worker(value, index)
      } catch (error: unknown) {
        failures.push(error)
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, run))
  if (failures.length > 0) throw failures[0]
  return results
}

/** Split one document without cutting a user-perceived character. */
function splitByGraphemes(value: string, maximum: number): string[] {
  const parts: string[] = []
  let start = 0
  let count = 0
  for (const segment of GRAPHEME_SEGMENTER.segment(value)) {
    count += 1
    if (count < maximum) continue
    const end = segment.index + segment.segment.length
    parts.push(value.slice(start, end))
    start = end
    count = 0
  }
  if (start < value.length) parts.push(value.slice(start))
  return parts
}
