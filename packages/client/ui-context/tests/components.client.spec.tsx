// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ContextUnit, ContextUnitDetail } from '@deepseek-ai/dsh-session-context/types'
import { ContextActionDock, compactionBlockReason } from '../src/client/ContextActionDock.tsx'
import { ContextEditor } from '../src/client/ContextEditor.tsx'
import { ContextMeterAction } from '../src/client/ContextMeterAction.tsx'
import { ContextPreparationPanel } from '../src/client/ContextPreparationPanel.tsx'
import { ContextPolicyPanel } from '../src/client/ContextPolicyPanel.tsx'
import { ContextUnitDetail as UnitDetail } from '../src/client/ContextUnitDetail.tsx'
import { ContextUnitRow } from '../src/client/ContextView.tsx'
import { ContextRewriteNode } from '../src/client/context-rewrite-node.tsx'
import { zh } from '../src/client/locales.ts'
import type { ContextMeterActionProps } from '../src/client/slots.ts'

afterEach(cleanup)

const t = makeTranslate(zh)

describe('Session Context components', () => {
  it('exposes an explicit selection check and direct edit action on each editable user prompt', () => {
    const unit: ContextUnit = {
      id: 'user-unit' as never,
      startSeq: 1,
      endSeq: 1,
      kind: 'message',
      role: 'user',
      tokenCount: 12,
      preview: 'original prompt',
      time: 1,
      balanced: true,
      editable: true,
    }
    const select = vi.fn()
    const clear = vi.fn()
    const edit = vi.fn()
    const detail = vi.fn()
    const view = render(<ContextUnitRow
      unit={unit}
      selected={false}
      editDisabled={false}
      t={t}
      onSelect={select}
      onClearSelection={clear}
      onEdit={edit}
      onDetail={detail}
    />)

    const check = screen.getByRole('button', { name: '选择用户 #1' })
    fireEvent.click(check)
    fireEvent.click(check, { shiftKey: true })
    expect(select.mock.calls).toEqual([[false], [true]])
    fireEvent.click(screen.getByRole('button', { name: '编辑这条用户提示词' }))
    expect(edit).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '查看完整内容' }))
    expect(detail).toHaveBeenCalledOnce()

    view.rerender(<ContextUnitRow
      unit={unit}
      selected
      editDisabled={false}
      t={t}
      onSelect={select}
      onClearSelection={clear}
      onEdit={edit}
      onDetail={detail}
    />)
    fireEvent.click(screen.getByRole('button', { name: '清除选择' }))
    expect(clear).toHaveBeenCalledOnce()
  })

  it('opens the Context view from the occupancy action and closes the popover', () => {
    const openContext = vi.fn()
    const close = vi.fn()
    render(<ContextMeterAction {...({ openContext, close, t } as unknown as ContextMeterActionProps)} />)
    fireEvent.click(screen.getByRole('button', { name: '管理上下文' }))
    expect(openContext).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('gates patch submission behind its explicit causal-risk acknowledgement', () => {
    const submit = vi.fn()
    const onMode = vi.fn()
    const view = render(<ContextEditor
      open
      text="corrected"
      mode="patch"
      patchConfirmed={false}
      allowEmpty={false}
      busy={false}
      error={null}
      t={t}
      onText={vi.fn()}
      onMode={onMode}
      onPatchConfirmed={vi.fn()}
      onClose={vi.fn()}
      onSubmit={submit}
    />)
    const commit = screen.getByRole('button', { name: '确认保留后续回复' })
    expect(commit.hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '编辑并继续' }))
    expect(onMode).toHaveBeenCalledWith('edit-and-continue')
    view.rerender(<ContextEditor
      open
      text="corrected"
      mode="patch"
      patchConfirmed
      allowEmpty={false}
      busy={false}
      error={null}
      t={t}
      onText={vi.fn()}
      onMode={onMode}
      onPatchConfirmed={vi.fn()}
      onClose={vi.fn()}
      onSubmit={submit}
    />)
    fireEvent.click(screen.getByRole('button', { name: '确认保留后续回复' }))
    expect(submit).toHaveBeenCalledWith(false)
  })

  it('allows clearing prose when an authorized image remains and shows rewrite failure in the dialog', () => {
    render(<ContextEditor
      open
      text=""
      mode="patch"
      patchConfirmed
      allowEmpty
      busy={false}
      error="context tail changed"
      t={t}
      onText={vi.fn()}
      onMode={vi.fn()}
      onPatchConfirmed={vi.fn()}
      onClose={vi.fn()}
      onSubmit={vi.fn()}
    />)
    expect(screen.getByRole('button', { name: '确认保留后续回复' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('alert').textContent).toBe('context tail changed')
  })

  it('renders preparation admission and a ready editable review', () => {
    const prepare = vi.fn()
    const commit = vi.fn()
    const closeReview = vi.fn()
    const view = render(<ContextPreparationPanel
      prepareOpen
      reviewOpen={false}
      brief="keep literals"
      selectedCount={2}
      selectedTokens={120}
      preparation={undefined}
      summaryDraft=""
      busy={false}
      canRegenerate
      operationError={null}
      t={t}
      onBrief={vi.fn()}
      onClosePrepare={vi.fn()}
      onCloseReview={closeReview}
      onPrepare={prepare}
      onSummary={vi.fn()}
      onSave={vi.fn()}
      onCommit={commit}
      onDiscard={vi.fn()}
      onRegenerate={vi.fn()}
    />)
    expect(screen.getByText('已选 2 个单元，约 120 tokens')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '生成摘要' }))
    expect(prepare).toHaveBeenCalledOnce()

    view.rerender(<ContextPreparationPanel
      prepareOpen={false}
      reviewOpen
      brief="keep literals"
      selectedCount={2}
      selectedTokens={120}
      preparation={{
        preparationId: 'prep' as never,
        status: 'ready',
        startSeq: 1,
        endSeq: 2,
        unitCount: 2,
        shadowedTokenCount: 120,
        summary: 'generated summary',
        summarySource: 'generated',
        plan: {
          strategy: 'direct',
          provider: 'mock',
          model: 'model',
          contextWindow: 1_000_000,
          modelMaxOutputTokens: 256_000,
          desiredOutputTokens: 16_000,
          outputTokenCap: 16_000,
          directInputTokens: 400,
          inputTokenBudget: 984_000,
          prompts: {
            rangeDirect: 'captured direct',
            rangeMap: 'captured map',
            rangeReduce: 'captured reduce',
            checkpointPreamble: 'captured preamble',
          },
        },
        attemptedCalls: 2,
        completedCalls: 2,
        chunkCount: 2,
        createdAt: 1,
      }}
      summaryDraft="edited summary"
      busy={false}
      canRegenerate
      operationError={null}
      t={t}
      onBrief={vi.fn()}
      onClosePrepare={vi.fn()}
      onCloseReview={closeReview}
      onPrepare={prepare}
      onSummary={vi.fn()}
      onSave={vi.fn()}
      onCommit={commit}
      onDiscard={vi.fn()}
      onRegenerate={vi.fn()}
    />)
    expect(screen.getByDisplayValue('edited summary')).toBeTruthy()
    expect(screen.getByText('直接压缩')).toBeTruthy()
    expect(screen.getByText('完整请求约 400 / 可用 984k')).toBeTruthy()
    fireEvent.click(screen.getByText('查看本次 preparation 使用的提示词'))
    expect(screen.getByDisplayValue('captured direct')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '提交压缩' }))
    expect(commit).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '稍后继续' }))
    expect(closeReview).toHaveBeenCalledOnce()
  })

  it('shows failed attempts and model budgets inside the recoverable review dialog', () => {
    render(<ContextPreparationPanel
      prepareOpen={false}
      reviewOpen
      brief=""
      selectedCount={0}
      selectedTokens={0}
      preparation={{
        preparationId: 'failed-prep' as never,
        status: 'failed',
        startSeq: 10,
        endSeq: 20,
        unitCount: 4,
        shadowedTokenCount: 155_000,
        summary: '',
        summarySource: 'generated',
        plan: {
          strategy: 'direct',
          provider: 'deepseek-official',
          model: 'deepseek-v4-pro',
          contextWindow: 1_000_000,
          modelMaxOutputTokens: 256_000,
          desiredOutputTokens: 38_750,
          outputTokenCap: 38_750,
          directInputTokens: 160_000,
          inputTokenBudget: 961_250,
        },
        attemptedCalls: 1,
        completedCalls: 0,
        chunkCount: 1,
        createdAt: 1,
        error: 'summarization truncated at the token cap',
      }}
      summaryDraft=""
      busy={false}
      canRegenerate
      operationError={null}
      t={t}
      onBrief={vi.fn()}
      onClosePrepare={vi.fn()}
      onCloseReview={vi.fn()}
      onPrepare={vi.fn()}
      onSummary={vi.fn()}
      onSave={vi.fn()}
      onCommit={vi.fn()}
      onDiscard={vi.fn()}
      onRegenerate={vi.fn()}
    />)

    expect(screen.getByText('尝试 1 次 · 完成 0 次 · 计划分片 1 个')).toBeTruthy()
    expect(screen.getByText('deepseek-official / deepseek-v4-pro')).toBeTruthy()
    expect(screen.getByText('summarization truncated at the token cap')).toBeTruthy()
  })

  it('keeps a failed preparation in the bottom action dock and explains why new compaction is blocked', () => {
    const openReview = vi.fn()
    render(<ContextActionDock
      preparation={{
        preparationId: 'failed-prep' as never,
        status: 'failed',
        startSeq: 10,
        endSeq: 20,
        unitCount: 4,
        shadowedTokenCount: 155_000,
        summary: '',
        summarySource: 'generated',
        attemptedCalls: 1,
        completedCalls: 0,
        chunkCount: 1,
        createdAt: 1,
        error: 'summarization truncated at the token cap',
      }}
      selection={{ count: 3, tokens: 120_000, balanced: true, canSelectToEnd: true, editable: false }}
      running={false}
      removed={false}
      preparationBusy={false}
      rewriteBusy={false}
      t={t}
      onOpenPreparation={vi.fn()}
      onOpenReview={openReview}
      onClearSelection={vi.fn()}
      onSelectToEnd={vi.fn()}
      onEdit={undefined}
    />)

    const failure = screen.getByRole('alert')
    expect(failure.textContent).toContain('摘要准备失败')
    expect(failure.textContent).toContain('summarization truncated at the token cap')
    fireEvent.click(screen.getByRole('button', { name: '查看压缩失败' }))
    expect(openReview).toHaveBeenCalledOnce()

    const reason = '已有摘要准备失败；请先重新生成或丢弃它。'
    const blocker = screen.getByLabelText(reason)
    fireEvent.focus(blocker)
    expect(screen.getByRole('tooltip').textContent).toBe(reason)
    expect(screen.getByRole('button', { name: '压缩所选' }).hasAttribute('disabled')).toBe(true)
  })

  it('reports each range-compaction blocker in actionable priority order', () => {
    const preparation = (status: 'preparing' | 'ready' | 'failed' | 'committing') => ({
      preparationId: `${status}-prep` as never,
      status,
      startSeq: 1,
      endSeq: 2,
      unitCount: 2,
      shadowedTokenCount: 10,
      summary: '',
      summarySource: 'generated' as const,
      completedCalls: 0,
      chunkCount: 1,
      createdAt: 1,
    })
    const base = { running: false, removed: false, preparationBusy: false, activePreparation: undefined, balanced: true }

    expect(compactionBlockReason({ ...base, removed: true, running: true }, t)).toContain('会话已被移除')
    expect(compactionBlockReason({ ...base, running: true }, t)).toContain('对话正在运行')
    expect(compactionBlockReason({ ...base, activePreparation: preparation('preparing') }, t)).toContain('正在生成')
    expect(compactionBlockReason({ ...base, activePreparation: preparation('ready') }, t)).toContain('等待审阅')
    expect(compactionBlockReason({ ...base, activePreparation: preparation('failed') }, t)).toContain('准备失败')
    expect(compactionBlockReason({ ...base, activePreparation: preparation('committing') }, t)).toContain('正在提交')
    expect(compactionBlockReason({ ...base, preparationBusy: true }, t)).toContain('另一项压缩操作')
    expect(compactionBlockReason({ ...base, balanced: false }, t)).toContain('未结束的工具调用')
    expect(compactionBlockReason(base, t)).toBeNull()
  })

  it('renders active preparation states and selection actions in one persistent dock', () => {
    const selectToEnd = vi.fn()
    const edit = vi.fn()
    const openPreparation = vi.fn()
    const basePreparation = {
      preparationId: 'prep' as never,
      startSeq: 1,
      endSeq: 2,
      unitCount: 2,
      shadowedTokenCount: 2_000,
      summary: 'summary',
      summarySource: 'generated' as const,
      completedCalls: 1,
      chunkCount: 1,
      createdAt: 1,
    }
    const props = {
      selection: { count: 1, tokens: 600, balanced: true, canSelectToEnd: true, editable: true },
      running: false,
      removed: false,
      preparationBusy: false,
      rewriteBusy: false,
      t,
      onOpenPreparation: openPreparation,
      onOpenReview: vi.fn(),
      onClearSelection: vi.fn(),
      onSelectToEnd: selectToEnd,
      onEdit: edit,
    }
    const view = render(<ContextActionDock preparation={{ ...basePreparation, status: 'preparing' }} {...props} />)
    expect(screen.getByText('正在准备压缩摘要')).toBeTruthy()

    view.rerender(<ContextActionDock preparation={{ ...basePreparation, status: 'ready' }} {...props} />)
    expect(screen.getByText('压缩摘要等待审阅')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '从这里选到末尾' }))
    fireEvent.click(screen.getByRole('button', { name: '编辑并继续' }))
    expect(selectToEnd).toHaveBeenCalledOnce()
    expect(edit).toHaveBeenCalledOnce()

    view.rerender(<ContextActionDock preparation={{ ...basePreparation, status: 'committing' }} {...props} />)
    expect(screen.getByRole('button', { name: '查看提交进度' })).toBeTruthy()

    view.rerender(<ContextActionDock
      {...props}
      preparation={{ ...basePreparation, status: 'ready', shadowedTokenCount: 1_200_000 }}
      selection={null}
    />)
    expect(screen.getByText(/约 1.2m tokens/u)).toBeTruthy()

    view.rerender(<ContextActionDock
      {...props}
      preparation={undefined}
      selection={{ ...props.selection, canSelectToEnd: false, editable: false }}
      onSelectToEnd={undefined}
      onEdit={undefined}
    />)
    fireEvent.click(screen.getByRole('button', { name: '压缩所选' }))
    expect(openPreparation).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: '从这里选到末尾' })).toBeNull()
    expect(screen.queryByRole('button', { name: '编辑并继续' })).toBeNull()

    view.rerender(<ContextActionDock
      {...props}
      preparation={undefined}
      selection={{ ...props.selection, balanced: false, editable: false }}
      onEdit={undefined}
    />)
    expect(screen.getByText(/包含未结束的工具调用/u)).toBeTruthy()

    view.rerender(<ContextActionDock {...props} preparation={undefined} selection={null} />)
    expect(view.container.textContent).toBe('')
  })

  it('edits independent Session switches and prompt overrides from one policy dialog', () => {
    const save = vi.fn()
    const defaults = {
      automatic: 'default automatic',
      rangeDirect: 'default direct {{document}} {{preservation_brief}}',
      rangeMap: 'default map {{document}} {{preservation_brief}}',
      rangeReduce: 'default reduce {{document}} {{preservation_brief}}',
      checkpointPreamble: 'default preamble',
      agentManagement: 'default agent guidance',
    }
    render(<ContextPolicyPanel
      open
      policy={{
        eventSeq: null,
        maxPromptChars: 32_768,
        overrides: {},
        automatic: { available: true, defaultEnabled: true, enabled: true, overridden: false },
        agentManagement: { available: true, defaultEnabled: true, enabled: true, overridden: false },
        prompts: { defaults, effective: defaults, overridden: [] },
        agentManagementNeeded: false,
      }}
      busy={false}
      error={null}
      t={t}
      onClose={vi.fn()}
      onSave={save}
    />)

    const automaticToggle = screen.getAllByRole('button', { name: '自动压缩' })
      .find(button => button.getAttribute('aria-label') === '自动压缩')
    expect(automaticToggle).toBeDefined()
    fireEvent.click(automaticToggle!)
    fireEvent.click(screen.getByRole('button', { name: 'Agent 管理上下文' }))
    fireEvent.click(screen.getByRole('button', { name: '范围分片' }))
    fireEvent.change(screen.getByDisplayValue(defaults.rangeMap), {
      target: { value: 'custom map {{document}} {{preservation_brief}}' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存策略' }))
    expect(save).toHaveBeenCalledWith({
      automaticEnabled: false,
      agentManagementEnabled: false,
      prompts: { rangeMap: 'custom map {{document}} {{preservation_brief}}' },
    })
  })

  it('resets individual and complete policy overrides while deployment-disabled controls stay inert', () => {
    const save = vi.fn()
    const defaults = {
      automatic: 'default automatic',
      rangeDirect: 'default direct {{document}} {{preservation_brief}}',
      rangeMap: 'default map {{document}} {{preservation_brief}}',
      rangeReduce: 'default reduce {{document}} {{preservation_brief}}',
      checkpointPreamble: 'default preamble',
      agentManagement: 'default agent guidance',
    }
    render(<ContextPolicyPanel
      open
      policy={{
        eventSeq: 4,
        maxPromptChars: 32_768,
        overrides: {
          automaticEnabled: false,
          agentManagementEnabled: false,
          prompts: {
            rangeMap: 'custom map {{document}} {{preservation_brief}}',
            rangeReduce: 'custom reduce {{document}} {{preservation_brief}}',
          },
        },
        automatic: { available: true, defaultEnabled: true, enabled: false, overridden: true },
        agentManagement: { available: true, defaultEnabled: true, enabled: false, overridden: true },
        prompts: {
          defaults,
          effective: {
            ...defaults,
            rangeMap: 'custom map {{document}} {{preservation_brief}}',
            rangeReduce: 'custom reduce {{document}} {{preservation_brief}}',
          },
          overridden: ['rangeMap', 'rangeReduce'],
        },
        agentManagementNeeded: false,
      }}
      busy={false}
      error={null}
      t={t}
      onClose={vi.fn()}
      onSave={save}
    />)

    for (const reset of screen.getAllByRole('button', { name: '使用默认值' })) fireEvent.click(reset)
    fireEvent.click(screen.getByRole('button', { name: '范围分片' }))
    fireEvent.click(screen.getByRole('button', { name: '恢复此提示词' }))
    fireEvent.click(screen.getByRole('button', { name: '保存策略' }))
    expect(save).toHaveBeenLastCalledWith({
      prompts: { rangeReduce: 'custom reduce {{document}} {{preservation_brief}}' },
    })

    fireEvent.click(screen.getByRole('button', { name: '分片归并' }))
    fireEvent.click(screen.getByRole('button', { name: '恢复此提示词' }))
    fireEvent.click(screen.getByRole('button', { name: '保存策略' }))
    expect(save).toHaveBeenLastCalledWith({})

    fireEvent.change(screen.getByDisplayValue(defaults.rangeReduce), {
      target: { value: 'another map {{document}} {{preservation_brief}}' },
    })
    fireEvent.click(screen.getByRole('button', { name: '全部恢复默认' }))
    fireEvent.click(screen.getByRole('button', { name: '保存策略' }))
    expect(save).toHaveBeenLastCalledWith({})
  })

  it('keeps a closed policy dialog inert and reports busy save failures when reopened', () => {
    const defaults = {
      automatic: 'default automatic',
      rangeDirect: 'default direct {{document}} {{preservation_brief}}',
      rangeMap: 'default map {{document}} {{preservation_brief}}',
      rangeReduce: 'default reduce {{document}} {{preservation_brief}}',
      checkpointPreamble: 'default preamble',
      agentManagement: 'default agent guidance',
    }
    const policy = {
      eventSeq: null,
      maxPromptChars: 32_768,
      overrides: {},
      automatic: { available: true, defaultEnabled: true, enabled: true, overridden: false },
      agentManagement: { available: false, defaultEnabled: false, enabled: false, overridden: false },
      prompts: { defaults, effective: defaults, overridden: [] },
      agentManagementNeeded: false,
    }
    const view = render(<ContextPolicyPanel
      open={false}
      policy={policy}
      busy={false}
      error={null}
      t={t}
      onClose={vi.fn()}
      onSave={vi.fn()}
    />)
    expect(view.container.textContent).toBe('')

    view.rerender(<ContextPolicyPanel
      open
      policy={policy}
      busy
      error="policy conflict"
      t={t}
      onClose={vi.fn()}
      onSave={vi.fn()}
    />)
    expect(screen.getByText('policy conflict')).toBeTruthy()
    expect(screen.getByRole('button', { name: '正在保存…' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Agent 管理上下文' }).hasAttribute('disabled')).toBe(true)
  })

  it('renders complete unit blocks and checkpoint recall controls', () => {
    const detail: ContextUnitDetail = {
      unit: {
        id: 'unit' as never,
        startSeq: 1,
        endSeq: 1,
        kind: 'checkpoint',
        role: 'context',
        tokenCount: 10,
        preview: 'checkpoint',
        time: 1,
        balanced: true,
        editable: false,
        checkpointId: 'compact' as never,
      },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'summary body' }] }],
    }
    const read = vi.fn()
    const search = vi.fn()
    render(<UnitDetail
      detail={detail}
      loading={false}
      t={t}
      onClose={vi.fn()}
      history={{
        entries: [{ checkpointId: 'compact' as never, seq: 0, role: 'user', offset: 0, text: 'original body', complete: true }],
        nextCursor: 'next' as never,
        complete: false,
        returnedBytes: 100,
      }}
      historyLoading={false}
      search={{
        matches: [{ checkpointId: 'compact' as never, seq: 0, offset: 0, snippet: 'original match' }],
        nextCursor: 'search-next' as never,
        complete: false,
        scannedBytes: 20,
      }}
      searchLoading={false}
      onReadHistory={read}
      onSearchHistory={search}
    />)
    expect(screen.getByText('summary body')).toBeTruthy()
    expect(screen.getByText('original body')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '继续加载' }))
    expect(read).toHaveBeenCalledWith(true)
    fireEvent.change(screen.getByPlaceholderText('在原文中搜索'), { target: { value: 'original' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    expect(search).toHaveBeenCalledWith('original', false)
    fireEvent.click(screen.getByRole('button', { name: '继续搜索' }))
    expect(search).toHaveBeenLastCalledWith('original', true)
  })

  it('renders the durable rewrite marker and opens Context', () => {
    const openContext = vi.fn()
    const props = {
      node: {
        key: 'rewrite',
        kind: 'context-rewrite',
        id: 'rewrite',
        target: 'chat',
        anchorSeq: 2,
        location: { kind: 'session' },
        visibility: 'visible',
        data: { mode: 'edit-and-continue', shadowedItemCount: 3, shadowedTokenCount: 40 },
      },
      openContext,
      t,
    } as unknown as Parameters<typeof ContextRewriteNode>[0]
    render(<ContextRewriteNode {...props} />)
    expect(screen.getByText(/已移出后续 3 个上下文项/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看当前上下文' }))
    expect(openContext).toHaveBeenCalledOnce()
  })
})
