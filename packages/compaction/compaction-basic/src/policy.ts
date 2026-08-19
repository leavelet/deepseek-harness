/** Durable Session compaction-policy folding and validation. */

import { isDeepStrictEqual } from 'node:util'
import { deepFreeze } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  CompactionPolicyOverrides,
  CompactionPromptKey,
  CompactionSessionPolicy,
} from '@deepseek-ai/dsh-compaction'
import type { ResolvedConfig } from './types.ts'
import {
  MAX_COMPACTION_PROMPT_CHARS,
  resolveCompactionPrompts,
  validateCompactionPromptOverrides,
} from './prompts.ts'

const POLICY_KEYS = new Set(['automaticEnabled', 'agentManagementEnabled', 'prompts'])

/**
 * Return the latest durable override event without expanding unrelated log rows.
 * @param session - Session whose selected-type index is searched in reverse.
 * @returns latest policy event, or `undefined` when the Session uses deployment defaults.
 */
export function latestPolicyEvent(session: Session): SessionEvent<'compaction/policy'> | undefined {
  const values = session.readLog().reverseValuesOf(['compaction/policy'])
  return values[Symbol.iterator]().next().value
}

/**
 * Resolve deployment defaults and one latest Session override into detached effective state.
 * @param config - validated deployment defaults and capability ceilings.
 * @param event - latest durable Session override, when one exists.
 * @param agentManagementNeeded - live pressure decision for the current request assembly.
 * @returns deeply immutable effective Session policy.
 */
export function resolveSessionPolicy(
  config: ResolvedConfig,
  event: SessionEvent<'compaction/policy'> | undefined,
  agentManagementNeeded: boolean,
): CompactionSessionPolicy {
  const overrides = event?.data ?? {}
  const automaticOverride = overrides.automaticEnabled
  const agentManagementOverride = overrides.agentManagementEnabled
  const promptOverrides = overrides.prompts ?? {}
  const automaticEnabled = config.auto && (automaticOverride ?? config.auto)
  const agentManagementEnabled = config.agentManagement
    && (agentManagementOverride ?? config.agentManagement)
  return deepFreeze({
    eventSeq: event?.seq ?? null,
    maxPromptChars: MAX_COMPACTION_PROMPT_CHARS,
    overrides: deepFreeze({
      ...automaticOverride === undefined ? {} : { automaticEnabled: automaticOverride },
      ...agentManagementOverride === undefined ? {} : { agentManagementEnabled: agentManagementOverride },
      ...Object.keys(promptOverrides).length === 0 ? {} : { prompts: { ...promptOverrides } },
    }),
    automatic: {
      available: config.auto,
      defaultEnabled: config.auto,
      enabled: automaticEnabled,
      overridden: automaticOverride !== undefined,
    },
    agentManagement: {
      available: config.agentManagement,
      defaultEnabled: config.agentManagement,
      enabled: agentManagementEnabled,
      overridden: agentManagementOverride !== undefined,
    },
    prompts: {
      defaults: config.prompts,
      effective: Object.keys(promptOverrides).length === 0
        ? config.prompts
        : resolveCompactionPrompts({ ...config.prompts, ...promptOverrides }),
      overridden: Object.keys(promptOverrides) as CompactionPromptKey[],
    },
    agentManagementNeeded: agentManagementEnabled && agentManagementNeeded,
  })
}

/**
 * Validate and detach a complete replacement override snapshot from a Remote request.
 * @param value - untrusted wire value typed as the public override vocabulary.
 * @returns normalized immutable override snapshot with empty prompt maps omitted.
 */
export function normalizePolicyOverrides(value: CompactionPolicyOverrides): CompactionPolicyOverrides {
  for (const key of Object.keys(value)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`compaction policy: unknown key "${key}"`)
  }
  if (value.automaticEnabled !== undefined && typeof value.automaticEnabled !== 'boolean') {
    throw new Error('compaction policy automaticEnabled must be a boolean')
  }
  if (value.agentManagementEnabled !== undefined && typeof value.agentManagementEnabled !== 'boolean') {
    throw new Error('compaction policy agentManagementEnabled must be a boolean')
  }
  if (value.prompts !== undefined) validateCompactionPromptOverrides(value.prompts)
  const prompts = value.prompts === undefined || Object.keys(value.prompts).length === 0
    ? undefined
    : deepFreeze({ ...value.prompts })
  return deepFreeze({
    ...value.automaticEnabled === undefined ? {} : { automaticEnabled: value.automaticEnabled },
    ...value.agentManagementEnabled === undefined
      ? {}
      : { agentManagementEnabled: value.agentManagementEnabled },
    ...prompts === undefined ? {} : { prompts },
  })
}

/**
 * Whether a new normalized override snapshot would be a durable no-op.
 * @param left - current normalized override snapshot.
 * @param right - proposed normalized override snapshot.
 * @returns whether every explicit switch and prompt override is deeply equal.
 */
export function policyOverridesEqual(
  left: CompactionPolicyOverrides,
  right: CompactionPolicyOverrides,
): boolean {
  return isDeepStrictEqual(left, right)
}
