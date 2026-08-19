/** Session context-policy switches and editable compaction prompt templates. */

import { useEffect, useMemo, useState } from 'react'
import { Button, Modal, Pill } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ContextCompactionPolicy,
  ContextCompactionPolicyOverrides,
} from '@deepseek-ai/dsh-session-context/types'
import type { SessionContextKey } from './locales.ts'
import css from './ContextPolicyPanel.module.css'

type Translate = (key: SessionContextKey, params?: Record<string, string | number>) => string
type PromptKey = keyof ContextCompactionPolicy['prompts']['effective']

const PROMPT_KEYS: readonly PromptKey[] = [
  'automatic',
  'rangeDirect',
  'rangeMap',
  'rangeReduce',
  'checkpointPreamble',
  'agentManagement',
]

export interface ContextPolicyPanelProps {
  open: boolean
  policy: ContextCompactionPolicy
  busy: boolean
  error: string | null
  t: Translate
  onClose: () => void
  onSave: (overrides: ContextCompactionPolicyOverrides) => void
}

/** Context-policy editor preserving explicit overrides separately from effective defaults. */
export function ContextPolicyPanel({
  open,
  policy,
  busy,
  error,
  t,
  onClose,
  onSave,
}: ContextPolicyPanelProps) {
  const [selected, setSelected] = useState<PromptKey>('automatic')
  const [overrides, setOverrides] = useState<ContextCompactionPolicyOverrides>(() => cloneOverrides(policy.overrides))

  useEffect(() => {
    if (open) setOverrides(cloneOverrides(policy.overrides))
  }, [open, policy.eventSeq])

  const effectivePrompts = useMemo(() => ({
    ...policy.prompts.defaults,
    ...overrides.prompts,
  }), [overrides.prompts, policy.prompts.defaults])
  const normalized = useMemo(() => normalizeOverrides(overrides), [overrides])
  const dirty = !overridesEqual(normalized, policy.overrides)
  const automaticEnabled = policy.automatic.available
    && (overrides.automaticEnabled ?? policy.automatic.defaultEnabled)
  const agentManagementEnabled = policy.agentManagement.available
    && (overrides.agentManagementEnabled ?? policy.agentManagement.defaultEnabled)
  const selectedOverridden = overrides.prompts?.[selected] !== undefined

  const setFeature = (key: 'automaticEnabled' | 'agentManagementEnabled', enabled: boolean): void => {
    setOverrides(current => ({ ...current, [key]: enabled }))
  }
  const resetFeature = (key: 'automaticEnabled' | 'agentManagementEnabled'): void => {
    setOverrides((current) => {
      if (key === 'automaticEnabled') {
        const { automaticEnabled: _removed, ...next } = current
        return next
      }
      const { agentManagementEnabled: _removed, ...next } = current
      return next
    })
  }
  const setPrompt = (key: PromptKey, value: string): void => {
    setOverrides(current => ({
      ...current,
      prompts: { ...current.prompts, [key]: value },
    }))
  }
  const resetPrompt = (key: PromptKey): void => {
    setOverrides((current) => {
      const prompts = Object.fromEntries(Object.entries(
        current.prompts as NonNullable<ContextCompactionPolicyOverrides['prompts']>,
      )
        .filter(([promptKey]) => promptKey !== key)) as NonNullable<ContextCompactionPolicyOverrides['prompts']>
      if (Object.keys(prompts).length > 0) return { ...current, prompts }
      const { prompts: _removed, ...next } = current
      return next
    })
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeLabel={t('policy.close')}
      title={t('policy.title')}
      description={t('policy.description')}
      className={css.dialog as string}
      contentClassName={css.content as string}
      footer={(
        <>
          <Button variant="ghost" disabled={busy} onClick={() => { setOverrides({}) }}>
            {t('policy.resetAll')}
          </Button>
          <Button variant="outline" onClick={onClose}>{t('editor.cancel')}</Button>
          <Button
            variant="primary"
            disabled={busy || !dirty}
            data-context-policy-save
            onClick={() => { onSave(normalized) }}
          >
            {busy ? t('policy.saving') : t('policy.save')}
          </Button>
        </>
      )}
    >
      <div className={css.body}>
        <section className={css.switches}>
          <PolicySwitch
            label={t('policy.automatic')}
            description={t('policy.automaticDescription')}
            enabled={automaticEnabled}
            available={policy.automatic.available}
            overridden={overrides.automaticEnabled !== undefined}
            t={t}
            onToggle={() => { setFeature('automaticEnabled', !automaticEnabled) }}
            onReset={() => { resetFeature('automaticEnabled') }}
          />
          <PolicySwitch
            label={t('policy.agentManagement')}
            description={t('policy.agentManagementDescription')}
            enabled={agentManagementEnabled}
            available={policy.agentManagement.available}
            overridden={overrides.agentManagementEnabled !== undefined}
            t={t}
            onToggle={() => { setFeature('agentManagementEnabled', !agentManagementEnabled) }}
            onReset={() => { resetFeature('agentManagementEnabled') }}
          />
        </section>

        <div className={css.promptEditor}>
          <nav className={css.promptNav} aria-label={t('policy.prompts')}>
            {PROMPT_KEYS.map(key => (
              <button
                key={key}
                type="button"
                className={key === selected ? css.promptNavActive : css.promptNavItem}
                aria-pressed={key === selected}
                onClick={() => { setSelected(key) }}
              >
                <span>{t(`policy.prompt.${key}`)}</span>
                {overrides.prompts?.[key] !== undefined && <span className={css.overrideDot} />}
              </button>
            ))}
          </nav>
          <section className={css.promptPane}>
            <div className={css.promptHeading}>
              <div>
                <h3>{t(`policy.prompt.${selected}`)}</h3>
                <p>{t(`policy.promptDescription.${selected}`)}</p>
              </div>
              <Pill>{t(selectedOverridden ? 'policy.sessionOverride' : 'policy.deploymentDefault')}</Pill>
            </div>
            <textarea
              value={effectivePrompts[selected]}
              maxLength={policy.maxPromptChars}
              data-context-policy-prompt={selected}
              onChange={(event) => { setPrompt(selected, event.currentTarget.value) }}
            />
            <div className={css.promptFooter}>
              <span>{t('policy.promptChars', {
                current: effectivePrompts[selected].length,
                maximum: policy.maxPromptChars,
              })}</span>
              <Button variant="ghost" size="sm" disabled={!selectedOverridden} onClick={() => { resetPrompt(selected) }}>
                {t('policy.resetPrompt')}
              </Button>
            </div>
          </section>
        </div>

        <p className={css.note}>{t('policy.activeNote')}</p>
        {error !== null && <div className={css.error} role="alert">{error}</div>}
      </div>
    </Modal>
  )
}

function PolicySwitch({
  label,
  description,
  enabled,
  available,
  overridden,
  t,
  onToggle,
  onReset,
}: {
  label: string
  description: string
  enabled: boolean
  available: boolean
  overridden: boolean
  t: Translate
  onToggle: () => void
  onReset: () => void
}) {
  return (
    <div className={css.switchRow}>
      <div>
        <div className={css.switchTitle}>
          <strong>{label}</strong>
          <Pill>{available ? t(overridden ? 'policy.sessionOverride' : 'policy.deploymentDefault') : t('policy.unavailable')}</Pill>
        </div>
        <p>{description}</p>
      </div>
      <div className={css.switchActions}>
        {overridden && (
          <Button variant="ghost" size="sm" onClick={onReset}>{t('policy.useDefault')}</Button>
        )}
        <button
          type="button"
          className={enabled ? css.toggleOn : css.toggleOff}
          aria-pressed={enabled}
          aria-label={label}
          disabled={!available}
          onClick={onToggle}
        >
          <span />
        </button>
      </div>
    </div>
  )
}

function cloneOverrides(overrides: ContextCompactionPolicyOverrides): ContextCompactionPolicyOverrides {
  return {
    ...overrides.automaticEnabled === undefined ? {} : { automaticEnabled: overrides.automaticEnabled },
    ...overrides.agentManagementEnabled === undefined
      ? {}
      : { agentManagementEnabled: overrides.agentManagementEnabled },
    ...overrides.prompts === undefined ? {} : { prompts: { ...overrides.prompts } },
  }
}

function normalizeOverrides(overrides: ContextCompactionPolicyOverrides): ContextCompactionPolicyOverrides {
  const prompts = overrides.prompts === undefined
    ? undefined
    : Object.fromEntries(PROMPT_KEYS.flatMap(key => (
      overrides.prompts?.[key] === undefined ? [] : [[key, overrides.prompts[key]]]
    ))) as ContextCompactionPolicyOverrides['prompts']
  return {
    ...overrides.automaticEnabled === undefined ? {} : { automaticEnabled: overrides.automaticEnabled },
    ...overrides.agentManagementEnabled === undefined
      ? {}
      : { agentManagementEnabled: overrides.agentManagementEnabled },
    ...prompts === undefined || Object.keys(prompts).length === 0 ? {} : { prompts },
  }
}

function overridesEqual(
  left: ContextCompactionPolicyOverrides,
  right: ContextCompactionPolicyOverrides,
): boolean {
  return JSON.stringify(normalizeOverrides(left)) === JSON.stringify(normalizeOverrides(right))
}
