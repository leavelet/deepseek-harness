/** Prepare dialog and durable summary review card for range compaction. */

import { Button, Modal, Pill } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ContextPreparation } from '@deepseek-ai/dsh-session-context/types'
import type { SessionContextKey } from './locales.ts'
import css from './ContextPreparationPanel.module.css'

type Translate = (key: SessionContextKey, params?: Record<string, string | number>) => string

/** Props shared by preparation admission and review. */
export interface ContextPreparationPanelProps {
  prepareOpen: boolean
  brief: string
  selectedCount: number
  selectedTokens: number
  preparation: ContextPreparation | undefined
  summaryDraft: string
  busy: boolean
  t: Translate
  onBrief: (brief: string) => void
  onClosePrepare: () => void
  onPrepare: () => void
  onSummary: (summary: string) => void
  onSave: () => void
  onCommit: () => void
  onDiscard: () => void
  onRegenerate: () => void
}

/** Label one preparation summary origin. */
function sourceLabel(preparation: ContextPreparation, t: Translate): string {
  if (preparation.summarySource === 'human') return t('review.human')
  if (preparation.summarySource === 'model') return t('review.model')
  return t('review.generated')
}

/** Render range preparation and the latest active review card. */
export function ContextPreparationPanel({
  prepareOpen,
  brief,
  selectedCount,
  selectedTokens,
  preparation,
  summaryDraft,
  busy,
  t,
  onBrief,
  onClosePrepare,
  onPrepare,
  onSummary,
  onSave,
  onCommit,
  onDiscard,
  onRegenerate,
}: ContextPreparationPanelProps) {
  const ready = preparation?.status === 'ready'
  const failed = preparation?.status === 'failed'
  const preparing = preparation?.status === 'preparing'
  const committing = preparation?.status === 'committing'
  const changed = ready && summaryDraft !== preparation.summary
  return (
    <>
      <Modal
        open={prepareOpen}
        onClose={onClosePrepare}
        title={t('prepare.title')}
        description={t('prepare.description')}
        footer={(
          <>
            <Button variant="outline" onClick={onClosePrepare} disabled={busy}>{t('editor.cancel')}</Button>
            <Button variant="primary" onClick={onPrepare} disabled={busy || selectedCount === 0}>
              {busy ? t('prepare.running') : t('prepare.start')}
            </Button>
          </>
        )}
      >
        <div className={css.selectionSummary}>
          {t('selection.summary', { count: selectedCount, tokens: formatTokens(selectedTokens) })}
        </div>
        <label className={css.briefLabel}>
          <span>{t('prepare.brief')}</span>
          <textarea
            value={brief}
            placeholder={t('prepare.briefPlaceholder')}
            disabled={busy}
            onChange={(event) => { onBrief(event.currentTarget.value) }}
          />
        </label>
      </Modal>

      {preparation !== undefined && (ready || failed || preparing || committing) && (
        <section className={css.review} aria-label={t('review.title')}>
          <header className={css.reviewHeader}>
            <div>
              <div className={css.reviewTitle}>
                <h2>{failed ? t('review.failed') : t('review.title')}</h2>
                <Pill>{sourceLabel(preparation, t)}</Pill>
              </div>
              <p>{t('review.progress', {
                calls: preparation.completedCalls,
                chunks: preparation.chunkCount,
                tokens: formatTokens(preparation.shadowedTokenCount),
              })}</p>
            </div>
            <div className={css.reviewActions}>
              <Button size="sm" variant="ghost" disabled={busy || preparing || committing} onClick={onDiscard}>
                {t('review.discard')}
              </Button>
              <Button size="sm" variant="outline" disabled={busy || preparing || committing} onClick={onRegenerate}>
                {t('review.regenerate')}
              </Button>
            </div>
          </header>
          {failed && <div className={css.failure}>{preparation.error}</div>}
          {(preparing || committing) && (
            <div className={css.pending}>{committing ? t('review.committing') : t('prepare.running')}</div>
          )}
          {ready && (
            <>
              <textarea
                className={css.summary}
                value={summaryDraft}
                disabled={busy}
                onChange={(event) => { onSummary(event.currentTarget.value) }}
              />
              <footer className={css.commitRow}>
                <Button size="sm" variant="outline" disabled={busy || !changed || summaryDraft.trim() === ''} onClick={onSave}>
                  {t('review.save')}
                </Button>
                <Button size="sm" variant="primary" disabled={busy || summaryDraft.trim() === ''} onClick={onCommit}>
                  {t('review.commit')}
                </Button>
              </footer>
            </>
          )}
        </section>
      )}
    </>
  )
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}m`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k`
  return String(tokens)
}
