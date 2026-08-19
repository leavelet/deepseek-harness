# `@deepseek-ai/dsh-tool-session-context`

English | [中文](README.zh.md)

Model-facing Consumer for current Context inspection, reviewed range compaction, and checkpoint recall. It delegates authority, durability, stale-state checks, and bounds to [`ctx.sessionContext`](../session-context/README.md).

## Configuration

| Field | Default | Meaning |
|---|---:|---|
| `maxUnits` | `100` | Maximum units one `context_inspect` call may request. |
| `historyBytes` | `32768` | Complete response-byte request passed to `history_read`. |
| `searchBytes` | `524288` | Maximum original bytes one `history_search` call may scan. |
| `searchResults` | `20` | Maximum literal matches one `history_search` call may return. |

## Tools

The generated [tool schema catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-context) owns exact descriptions and JSON Schemas.

| Tool | Operation |
|---|---|
| `context_inspect` | Read a bounded tail-first page of current balanced units, token prices, generations, checkpoints, and preparations. |
| `context_read` | Read complete content for one current unit id. |
| `context_prepare` | Generate and durably record a reviewable summary without changing current Context. |
| `context_edit_preparation` | Replace the complete summary of one ready preparation with model-authored Markdown. |
| `context_commit` | Revalidate and commit a reviewed preparation inside the current turn. |
| `context_discard_preparation` | Discard a ready or failed preparation without changing Context. |
| `history_read` | Read one bounded page of exact checkpoint originals, optionally expanding nested checkpoints. |
| `history_search` | Perform bounded literal search over the same reachable originals. |

Every operation requires `exec.agent`; a non-Agent invocation fails. Read-only operations are concurrency-safe. Mutation operations serialize through the owning Agent or the durable preparation lifecycle. Opaque unit, preparation, checkpoint, and cursor values must come from preceding tool results rather than being inferred.

## System-prompt guidance

The plugin registers one stable prompt section:

```markdown
Use context_inspect to see the exact durable conversation context used by the next request; Chat history may include shadowed messages that are absent here.
For range compaction, call context_prepare first. It records and returns a reviewable summary without changing context. Inspect or edit that summary, then call context_commit only when it preserves the needed facts.
Compaction and rewrite never delete the append-only log or roll back files, processes, network effects, approvals, goals, or other external state.
Use history_read or history_search with a checkpoint_id to recover exact shadowed originals. Returned tool results become ordinary new context, so recall only what the task needs.
```

It also registers a dynamic runtime-context entry. The entry is empty unless the resolved Session policy enables Agent management and compaction-basic marks pressure as needing action; while present, it uses the exact editable `agentManagement` prompt from that policy. Runtime-context logging preserves the model-visible reminder and its later clearing snapshot.

## Model Experience

### Tool schemas and guidance

#### What the model sees

The model receives the eight schemas in the generated [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-context) plus the stable guidance quoted above while this plugin is in its Agent composition. The pressure reminder appears only while the resolved policy reports Agent management is needed.

#### Token effect

The schemas and stable guidance add a fixed request-prefix cost. The dynamic reminder adds tokens only while pressure needs Agent action. `maxUnits`, history bytes, search bytes, and result count bound data-dependent tool results.

#### KV Cache effect

The schema and stable guidance prefix is stable while the plugin configuration and tool set are unchanged. The runtime-context entry is byte-stable while its prompt and needed state are unchanged; entering or leaving that state invalidates reuse from the changed context snapshot.

### Inspection and recall results

#### What the model sees

Successful reads return JSON metadata, current messages, canonical checkpoint originals, or literal-match snippets. Recall returns only the requested bounded page; it does not inject the complete checkpoint automatically.

#### Token effect

Each result appends as an ordinary tool result and is resent on later steps until replaced or compacted. The configured byte and item limits cap one call, not the cumulative cost of repeated calls.

#### KV Cache effect

Tool results append after the reusable request prefix. Later context replacement may invalidate reuse from the selected replacement position.

### Reviewed compaction mutations

#### What the model sees

Preparation changes no conversation message. `context_commit` replaces the selected range with the standard framed checkpoint; subsequent steps in the same turn derive from that committed Context.

#### Token effect

Preparation pays for one or more auxiliary summarizer calls. Commit requires the framed checkpoint to be smaller than the selected range, reducing future history input.

#### KV Cache effect

Auxiliary calls are independent. A committed replacement preserves the prefix before the range and invalidates the conversation request from the range start.

## Known Limitations and Deferred Work

- **No model-facing message rewrite tool** — same-Session edit-and-continue is currently a human Web action; the model can inspect, compact, and recall but cannot directly rewrite an arbitrary current user message.
- **Literal recall only** — the Consumer exposes no regex, semantic, or cross-session search.
- **Repeated reads accumulate** — returned originals become normal tool results; the model must request only needed pages or compact them later.
