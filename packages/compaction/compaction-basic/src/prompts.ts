/** Editable compaction prompt defaults, validation, and strict range-template rendering. */

import { assertNever, deepFreeze } from '@deepseek-ai/dsh-llm'
import type {
  CompactionPreparationPrompts,
  CompactionPreparationStage,
  CompactionPromptKey,
  CompactionPromptSet,
} from '@deepseek-ai/dsh-compaction'

/** Required range-template placeholder for the exact canonical selected document. */
export const DOCUMENT_PLACEHOLDER = '{{document}}'
/** Required range-template placeholder for the optional preservation brief. */
export const PRESERVATION_BRIEF_PLACEHOLDER = '{{preservation_brief}}'

/** Fixed validation bound for one user-editable prompt value. */
export const MAX_COMPACTION_PROMPT_CHARS = 32_768

/** Stable order used by config validation and the Context policy editor. */
export const COMPACTION_PROMPT_KEYS: readonly CompactionPromptKey[] = [
  'automatic',
  'rangeDirect',
  'rangeMap',
  'rangeReduce',
  'checkpointPreamble',
  'agentManagement',
]

const RANGE_STRUCTURE = [
  'The result replaces only this position in a larger conversation. Do not infer the global current task or next action.',
  'Output exactly these Markdown sections in order. Use concise bullets and write "(none)" for an empty section.',
  '',
  '## Outcomes',
  '## Decisions and Constraints',
  '## Artifacts and State Changes',
  '## Commands, Errors, and Results',
  '## Background Facts Still in Force',
  '## Open Threads Originating Here',
  '## Literal Anchors',
  '',
  'Preserve exact paths, commands, identifiers, error strings, numeric values, signatures, and syntax fragments when they may be needed later.',
  'Do not mention this summarization request or the compaction mechanism. Output only the checkpoint Markdown.',
  `Additional preservation brief: ${PRESERVATION_BRIEF_PLACEHOLDER}`,
  '',
  '<selected-context>',
  DOCUMENT_PLACEHOLDER,
  '</selected-context>',
]

function rangeTemplate(task: string): string {
  return [
    'You are a context compaction engine for an AI coding assistant.',
    task,
    ...RANGE_STRUCTURE,
  ].join('\n')
}

/** Deployment defaults preserving the shipped automatic and reviewed-range behavior. */
export const DEFAULT_COMPACTION_PROMPTS: CompactionPromptSet = deepFreeze({
  automatic: [
    'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
    '',
    'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
    '',
    '## Primary Request and Intent',
    "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
    '',
    '## Key Technical Concepts',
    '- [technologies, frameworks, patterns, and conventions in play]',
    '',
    '## Files and Code',
    '- [exact path: why it matters, key changes or snippets]',
    '',
    '## Errors and Fixes',
    '- [error: how it was resolved, plus any related user feedback]',
    '',
    '## Pending Jobs',
    '- [explicitly requested work not yet completed]',
    '',
    '## Current Work',
    '- [precisely what was in progress at this checkpoint]',
    '',
    '## Next Step',
    '- [the single next action, directly in line with the most recent request, or "(none)"]',
    '',
    '## Critical Context',
    '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
    '',
    'Rules:',
    '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
    '- Capture user feedback and explicit instructions faithfully, especially corrections.',
    '- Do NOT mention this summarization request or that the context was compacted.',
    '- Output only the checkpoint text: do not call any tool or take any other action.',
    '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
  ].join('\n'),
  rangeDirect: rangeTemplate('Summarize the complete selected context below into one checkpoint.'),
  rangeMap: rangeTemplate('Summarize the selected context fragment below.'),
  rangeReduce: rangeTemplate('Merge the partial summaries below into one checkpoint.'),
  checkpointPreamble: 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Later context wins if it conflicts with this checkpoint. Continue the task directly from the messages that follow, without acknowledging this checkpoint.',
  agentManagement: 'Automatic context compaction has not restored safe request pressure. Manage this Session context before continuing substantial work: inspect the current Context, compact older process-heavy ranges with the available context preparation and commit tools, preserve durable decisions, artifacts, constraints, and open work, and keep recent user instructions verbatim. Manual context changes do not roll back files, processes, or other external effects.',
})

/**
 * Validate one complete prompt set after deployment or Session overrides are merged.
 * @param prompts - complete effective prompt set.
 */
export function validateCompactionPrompts(prompts: CompactionPromptSet): void {
  for (const key of COMPACTION_PROMPT_KEYS) validatePrompt(key, prompts[key])
}

/**
 * Resolve partial deployment or Session prompt overrides over the shipped defaults.
 * @param overrides - prompt values replacing individual shipped defaults.
 * @returns validated immutable complete prompt set.
 */
export function resolveCompactionPrompts(overrides: Partial<CompactionPromptSet> = {}): CompactionPromptSet {
  const prompts = deepFreeze({ ...DEFAULT_COMPACTION_PROMPTS, ...overrides })
  validateCompactionPrompts(prompts)
  return prompts
}

/**
 * Validate only supplied prompt overrides while rejecting unknown runtime keys.
 * @param overrides - partial config or wire prompt map.
 */
export function validateCompactionPromptOverrides(overrides: Partial<CompactionPromptSet>): void {
  for (const key of Object.keys(overrides)) {
    if (!COMPACTION_PROMPT_KEYS.includes(key as CompactionPromptKey)) {
      throw new Error(`compaction prompts: unknown key "${key}"`)
    }
    validatePrompt(key as CompactionPromptKey, overrides[key as CompactionPromptKey] as string)
  }
}

/**
 * Render one exact direct/map/reduce request from its strict Session template.
 * @param template - validated template containing both required placeholders once.
 * @param document - canonical selected context or partial summaries.
 * @param preservationBrief - optional user preservation requirements.
 * @returns rendered position-local summarization instruction.
 */
export function renderRangePrompt(
  template: string,
  document: string,
  preservationBrief?: string,
): string {
  return template
    .replace(DOCUMENT_PLACEHOLDER, document)
    .replace(PRESERVATION_BRIEF_PLACEHOLDER, preservationBrief?.trim() || '(none)')
}

/**
 * Select the exact range template for one preparation call stage.
 * @param prompts - captured reviewed-range prompt snapshot.
 * @param stage - direct, map, or reduce call stage.
 * @returns template assigned to that stage.
 */
export function rangePromptForStage(
  prompts: CompactionPreparationPrompts,
  stage: CompactionPreparationStage,
): string {
  switch (stage) {
    case 'direct': return prompts.rangeDirect
    case 'map': return prompts.rangeMap
    case 'reduce': return prompts.rangeReduce
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default: return assertNever(stage, 'compaction preparation stage')
  }
}

/**
 * Capture the range templates and checkpoint framing used by one preparation.
 * @param prompts - complete effective Session prompt set.
 * @returns immutable reviewed-range subset stored in the durable plan.
 */
export function preparationPrompts(prompts: CompactionPromptSet): CompactionPreparationPrompts {
  return deepFreeze({
    rangeDirect: prompts.rangeDirect,
    rangeMap: prompts.rangeMap,
    rangeReduce: prompts.rangeReduce,
    checkpointPreamble: prompts.checkpointPreamble,
  })
}

function validatePrompt(key: CompactionPromptKey, value: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`compaction prompt "${key}" must contain visible text`)
  }
  if (value.length > MAX_COMPACTION_PROMPT_CHARS) {
    throw new Error(`compaction prompt "${key}" exceeds ${MAX_COMPACTION_PROMPT_CHARS} characters`)
  }
  if (key === 'agentManagement' && (value.includes('{{') || value.includes('}}'))) {
    throw new Error('compaction prompt "agentManagement" cannot contain system-prompt variable delimiters')
  }
  if (key !== 'rangeDirect' && key !== 'rangeMap' && key !== 'rangeReduce') return
  const placeholders = [...value.matchAll(/\{\{([^{}]+)\}\}/g)].map(match => match[0])
  for (const placeholder of placeholders) {
    if (placeholder !== DOCUMENT_PLACEHOLDER && placeholder !== PRESERVATION_BRIEF_PLACEHOLDER) {
      throw new Error(`compaction prompt "${key}" contains unknown placeholder ${placeholder}`)
    }
  }
  for (const placeholder of [DOCUMENT_PLACEHOLDER, PRESERVATION_BRIEF_PLACEHOLDER]) {
    if (value.split(placeholder).length !== 2) {
      throw new Error(`compaction prompt "${key}" must contain ${placeholder} exactly once`)
    }
  }
  const remainder = value
    .replace(DOCUMENT_PLACEHOLDER, '')
    .replace(PRESERVATION_BRIEF_PLACEHOLDER, '')
  if (remainder.includes('{{') || remainder.includes('}}')) {
    throw new Error(`compaction prompt "${key}" contains an unmatched placeholder delimiter`)
  }
}
