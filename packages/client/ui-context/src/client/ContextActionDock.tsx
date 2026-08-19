/** Persistent Context actions for the selected range and active compaction preparation. */

import { Button, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ContextPreparation } from '@deepseek-ai/dsh-session-context/types'
import type { SessionContextKey } from './locales.ts'
import css from './ContextActionDock.module.css'

type Translate = (key: SessionContextKey, params?: Record<string, string | number>) => string
type ActivePreparationStatus = Extract<ContextPreparation['status'], 'preparing' | 'ready' | 'failed' | 'committing'>

/** Preparation states that still require user attention or background settlement. */
export type ActiveContextPreparation = ContextPreparation & { readonly status: ActivePreparationStatus }

/* v8 ignore next 3 -- closed-union backstop; only reached if a preparation status is forged */
function assertNever(value: never): never {
  throw new Error(`unexpected Context preparation status ${String(value)}`)
}

/** Current contiguous selection rendered by the fixed Context action dock. */
export interface ContextDockSelection {
  readonly count: number
  readonly tokens: number
  readonly balanced: boolean
  readonly canSelectToEnd: boolean
  readonly editable: boolean
}

/** Inputs that can prevent a new reviewed range compaction. */
export interface ContextCompactionBlockers {
  readonly running: boolean
  readonly removed: boolean
  readonly preparationBusy: boolean
  readonly activePreparation: ActiveContextPreparation | undefined
  readonly balanced: boolean
}

/** Return the most actionable reason a new range compaction cannot start. */
export function compactionBlockReason(
  blockers: ContextCompactionBlockers,
  t: Translate,
): string | null {
  if (blockers.removed) return t('selection.compactBlocked.removed')
  if (blockers.running) return t('selection.compactBlocked.running')
  const activeStatus = blockers.activePreparation?.status
  if (activeStatus !== undefined) {
    switch (activeStatus) {
      case 'preparing': return t('selection.compactBlocked.preparing')
      case 'ready': return t('selection.compactBlocked.ready')
      case 'failed': return t('selection.compactBlocked.failed')
      case 'committing': return t('selection.compactBlocked.committing')
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default: return assertNever(activeStatus)
    }
  }
  if (blockers.preparationBusy) return t('selection.compactBlocked.busy')
  if (!blockers.balanced) return t('selection.compactBlocked.openTool')
  return null
}

/** Map one active preparation to its compact dock presentation. */
function preparationPresentation(
  preparation: ActiveContextPreparation,
  t: Translate,
): { readonly label: string; readonly action: string; readonly state: 'ongoing' | 'warning' | 'error' } {
  switch (preparation.status) {
    case 'preparing':
      return { label: t('review.preparingTitle'), action: t('review.openPreparing'), state: 'ongoing' }
    case 'ready':
      return { label: t('review.readyTitle'), action: t('review.open'), state: 'warning' }
    case 'failed':
      return { label: t('review.failed'), action: t('review.openFailed'), state: 'error' }
    case 'committing':
      return { label: t('review.committingTitle'), action: t('review.openCommitting'), state: 'ongoing' }
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default:
      return assertNever(preparation.status)
  }
}

/** Persistent bottom dock for preparation recovery and range actions. */
export function ContextActionDock({
  preparation,
  selection,
  running,
  removed,
  preparationBusy,
  rewriteBusy,
  t,
  onOpenPreparation,
  onOpenReview,
  onClearSelection,
  onSelectToEnd,
  onEdit,
}: {
  preparation: ActiveContextPreparation | undefined
  selection: ContextDockSelection | null
  running: boolean
  removed: boolean
  preparationBusy: boolean
  rewriteBusy: boolean
  t: Translate
  onOpenPreparation: () => void
  onOpenReview: () => void
  onClearSelection: () => void
  onSelectToEnd: (() => void) | undefined
  onEdit: (() => void) | undefined
}) {
  if (preparation === undefined && selection === null) return null
  const presentation = preparation === undefined ? undefined : preparationPresentation(preparation, t)
  const blockReason = selection === null
    ? null
    : compactionBlockReason({
      running,
      removed,
      preparationBusy,
      activePreparation: preparation,
      balanced: selection.balanced,
    }, t)

  return (
    <div className={css.dock} data-context-action-dock>
      {preparation !== undefined && presentation !== undefined && (
        <div
          className={css.preparationBar}
          data-context-preparation-status={preparation.status}
          role={preparation.status === 'failed' ? 'alert' : 'status'}
        >
          <div className={css.preparationLead}>
            <span className={css.preparationState}>
              <StateDot state={presentation.state} />
              <strong>{presentation.label}</strong>
            </span>
            <span className={css.preparationRange}>{t('review.range', {
              start: preparation.startSeq,
              end: preparation.endSeq,
              units: preparation.unitCount,
              tokens: formatTokens(preparation.shadowedTokenCount),
            })}</span>
            {preparation.status === 'failed' && preparation.error !== undefined && (
              <span className={css.preparationError} title={preparation.error}>{preparation.error}</span>
            )}
          </div>
          <Button size="sm" variant="outline" onClick={onOpenReview}>
            {presentation.action}
          </Button>
        </div>
      )}

      {selection !== null && (
        <footer className={css.selectionBar}>
          <span className={css.selectionSummary}>
            {t('selection.summary', { count: selection.count, tokens: formatTokens(selection.tokens) })}
            {!selection.balanced && ` · ${t('selection.openTool')}`}
          </span>
          <div className={css.selectionActions}>
            <Button size="sm" variant="ghost" onClick={onClearSelection}>{t('selection.clear')}</Button>
            {selection.canSelectToEnd && onSelectToEnd !== undefined && (
              <Button size="sm" variant="ghost" onClick={onSelectToEnd}>{t('selection.toEnd')}</Button>
            )}
            <Tooltip
              label={blockReason ?? ''}
              side="top"
              delayMs={250}
              disabled={blockReason === null}
              maxWidth={360}
            >
              <span
                className={css.compactAction}
                {...blockReason === null ? {} : { tabIndex: 0, 'aria-label': blockReason }}
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blockReason !== null}
                  onClick={onOpenPreparation}
                >
                  {t('selection.compact')}
                </Button>
              </span>
            </Tooltip>
            {selection.editable && onEdit !== undefined && (
              <Button
                size="sm"
                variant="primary"
                disabled={running || removed || rewriteBusy}
                onClick={onEdit}
              >
                {t('selection.edit')}
              </Button>
            )}
          </div>
        </footer>
      )}
    </div>
  )
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}m`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k`
  return String(tokens)
}
