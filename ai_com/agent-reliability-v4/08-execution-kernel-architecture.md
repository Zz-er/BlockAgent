# Execution Kernel V1 架构设计

版本：4.2
日期：2026-07-13
状态：多角色评审通过，可实施

## 1. 目标与范围

V1 把 BlockAgent 从“有上限的 wake/tool 循环”升级为“可解释、可恢复、不会重复副作用的单 Agent 执行器”。它只覆盖单 Agent、单 Objective、单进程执行者，支持 IM 简单问答与 Organization Node 权威任务。

V1 不实现自由多 Agent 编排、跨进程抢占、完整事件重放、LLM 进度评分、旧 Task Service 双写或通用上下文智能选择。

## 2. 不变量

1. 所有模型产生的副作用只能经 `Operations -> PolicyEngine -> BlockApp command`。
2. Kernel 是唯一特殊宿主结构，但不解释 IM、Task、File、Git 等领域字段。
3. 下一模型轮次只能读取已经提交 `ObservationReceipt` 的命令结果。
4. `completed` 必须由 Completion Contract 和所需投递回执共同证明。
5. 超时不等于失败；无法证明未生效的调用进入 `uncertain`，在协调前不得重试。
6. Journal 决定恢复，Trace 只用于诊断；关闭 Trace 不改变执行结果。
7. 同一 canonical subject 只能创建一个 Objective；同一 Objective 同时至多一个活动 Run。
8. 领域对象和 Run 不双写权威状态。Organization Node 管业务任务，Kernel 管 Objective/Run。

## 3. 包与依赖

```text
packages/core
  Block tree, Renderer, Operations, PolicyEngine, AgentRuntime/TurnEngine
       ^
       | runtime dependency
packages/execution
  ExecutionKernel, Journal, CompletionGate, progress evidence, recovery
       ^
       | composition
packages/cli + packages/server
  assemble AgentRuntime + ExecutionKernel + BlockApps
```

依赖方向固定为 `execution -> core`。`core` 在 `runtime/execution_contract.ts` 中仅声明宿主端口，不能导入 `@block-agent/execution`。CLI/Server 是组合根。

## 4. 模块职责

### 4.1 Core TurnEngine 与副作用边界

现有 `AgentRuntime` 在迁移期保留公开 API。内部必须把“生成候选动作”和“执行动作”拆开；若 `run_turn` 返回的是已执行命令，Kernel 无法实现 write-ahead Journal。正式端口为：

```ts
export interface ExecutionPort {
  generate_turn(input: GenerateTurnInput): Promise<ProposedTurn>;
  authorize_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<AuthorizationOutcome>;
  execute_command(call: ProposedCall, envelope: InvocationEnvelopeV1, grant: AuthorizationGrant): Promise<InvocationOutcome>;
  reconcile_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<ReconciliationOutcome>;
  commit_observation(receipt: CommandReceipt): Promise<ObservationCommitReceipt>;
}

export type ProposedTurn =
  | { kind: 'idle'; turn_id: string; telemetry: TurnTelemetry }
  | { kind: 'calls'; turn_id: string; calls: readonly ProposedCall[]; telemetry: TurnTelemetry }
  | { kind: 'final_candidate'; turn_id: string; text: string; telemetry: TurnTelemetry }
  | { kind: 'send_failed'; turn_id: string; error: string; telemetry: TurnTelemetry };

export interface ExecutionDriver {
  execute_admission(admission_id: string, port: ExecutionPort): Promise<ExecutionResult>;
}
```

Kernel 在执行任何 call 前先提交包含完整有序 calls 的 `turn.outcome_committed`，保证恢复时不会丢失同一 Provider 响应中尚未执行的后续调用。`AgentRuntime.on_wake` 在配置 `execution_driver` 时只转交 admission ID，由 driver 决定循环与 durable 终态；Core 的 `running/idle` 仅表示瞬时生成忙碌状态，不再是 Run 权威状态。未配置时使用兼容路径。

### 4.2 ExecutionKernel

Kernel 负责：Trigger 去重、Objective/Run 生命周期、轮次预算、deadline、命令 receipt 屏障、确定性进度、Completion Gate、停止原因和恢复。

Kernel 不直接调用 BlockApp。它先通过 Core 的 `authorize_command` 执行 Policy preflight；allow grant 或 approval requested/resolved durable 后才写 dispatched 并调用 `execute_command`。`AuthorizationGrant` 绑定 call ID、policy epoch 和 deadline，Operations 消费时再次校验，不能跨调用复用。FinalCandidate 使用组合根创建的 opaque `BoundDeliveryHandle`，仅暴露 `deliver(text, envelope)` 与 `reconcile(envelope)`；调用时不能传 sender、recipient 或 channel。

### 4.3 Managed Command Contract

Kernel 托管命令使用版本化信封，普通 legacy 调用不携带该信封：

```ts
interface InvocationEnvelopeV1 {
  version: 1;
  objective_id: string;
  run_id: string;
  turn_id: string;
  call_id: string;
  attempt: number;
  idempotency_key: string;
  deadline_at: string;
  fence_token: string;
}

interface ManagedCommandDeclaration {
  effect: 'read' | 'external';
  idempotency: 'intrinsic' | 'keyed' | 'none';
  reconciliation: 'status_lookup' | 'none';
  sensitive_paths?: string[];
}
```

V1 不提供“可回滚本地 handler”抽象：普通 Node.js 函数无法被可靠证明没有文件、store、outbox 或闭包 IO。Managed command 因而只有两类：受信任且经审计的 built-in readonly query，或实现完整幂等服务协议的 external adapter。所有 state、BlockOps、文件、Git、数据库、outbox 和事件写入都按 external effect 处理；未声明兼容能力的写命令在 Kernel 模式下 fail closed。未来若需要本地事务命令，必须采用隔离 host 或 Core 解释的声明式操作，不能依赖自报 `staged`。

Managed adapter 使用单独入口，不复用 legacy `invoke`，也不提供可变 `invoke_command`；V1 对 nested write 一律拒绝，只允许显式 readonly query。需要多个写动作时，adapter 返回后由 Kernel 将每个动作作为独立 proposed call 调度。

外部服务幂等协议还必须满足：key 原子占位、key 与 immutable request SHA-256 digest 绑定、同 key 不同 digest 拒绝、状态查询线性化、terminal 状态不可逆。V1 的幂等记录不自动过期；未来只有在 Journal/Objective 已经可证明不可恢复后才能统一 GC。`not_found` 不是“未执行”的证明，dispatched 后查不到记录仍保持 `uncertain`，不得自动重试。

IM 和 Organization Assistant 的适配器必须把 `idempotency_key` 传给服务端，并实现按 key 查询结果。Final delivery 也是 external managed command，不能绕过该协议。

### 4.4 Observation Commit

命令成功返回不等于下一轮可见。`commit_observation` 同步把经过脱敏、大小受限的 observation 写入权威 Journal，并更新可恢复 Context Projection；其 receipt durable 后 Kernel 才可开始下一轮。旧的异步 `base.record` 只保留为 UI trace，不能充当正确性屏障。

### 4.5 Journal

V1 使用单目录、追加式 JSONL Journal 和原子 snapshot：

```text
<runtime>/execution/
  journal.jsonl
  snapshot.json
  snapshot.json.tmp
```

- 每条记录使用 envelope `{format_version, journal_id, seq, event_id, aggregate_id, causation_id, payload, previous_hash, hash}`；`hash` 为 canonical JSON 的 SHA-256。
- `journal.jsonl`：权威事件；循环写到完整 buffer 后执行 `datasync`，再发布 reducer 新状态。非末尾损坏、hash chain 断裂或未知主版本均 fail start。
- `snapshot.json`：包含 format version、journal ID、cursor 和 cursor hash。临时文件完整写、sync、rename 后同步父目录；验证失败时丢弃 snapshot 并全量回放 Journal。
- V1 snapshot 只作为经过 reducer 语义验证的一致性检查点，不作为跳过事件回放的 authority；启动时仍从完整、已验证的事件序列推导状态。Windows 默认 authority 必须等待 Task 11 的原生严格目录持久化适配器，Task 12 的 Windows crash matrix 通过前不得迁移默认路径。
- 末尾无完整换行或 checksum 的记录视为崩溃残片并截断；已校验的完整行不得静默丢弃。
- Journal 自身通过 exclusive writer lock 防止双写；V1 不支持两个活进程共享目录。
- V1 只读取 format version 1；兼容小版本由纯 upcaster 完成，未知主版本拒绝启动。

`DiagnosticTraceSink` 是可选异步接口，写入失败只产生本地告警。

## 5. 权威模型

```ts
type ObjectiveState = 'accepted' | 'running' | 'completed' | 'failed' | 'blocked' | 'cancelled';
type RunState = 'running' | 'paused' | 'uncertain' | 'awaiting_delivery' | 'completed' | 'failed' | 'blocked' | 'cancelled';

interface ObjectiveRecord {
  objective_id: string;
  canonical_key: string;
  subject: { authority: string; organization_id?: string; object_type: string; object_id: string };
  admitted_source_revision: number;
  completion: CompletionContractV1;
  state: ObjectiveState;
  active_run_id?: string;
}

interface RunRecord {
  run_id: string;
  objective_id: string;
  trigger_id: string;
  delivery_binding_ref?: string;
  state: RunState;
  authorization_epoch: number;
  turn_count: number;
  command_count: number;
  started_at: string;
  deadline_at: string;
  stop_reason?: StopReason;
  recovery_cursor: number;
}
```

Objective 的 canonical key 是 `authority + organization_id + object_type + object_id`，不含易变版本。领域适配器必须把自己的版本语义转换为非负安全整数 `source_revision`；Kernel 只做整数比较。ETag/UUID 可另作为 opaque fingerprint，但不参与排序。传输消息 ID 仅做 delivery dedupe，与 canonical key 分离。旧 `task_proxy` 只读兼容，新的写入与状态查询只以 Organization Node 为准。

## 5.1 Objective Admission

Kernel 不解析领域 Trigger。纯数据类型 `ObjectiveAdmissionV1` 和 `ObjectiveAdmissionPort` 声明在 Core 的 `runtime/execution_contract.ts`，BlockApp 不依赖 execution 实现包。组合根只向获准的领域 adapter 注入该 port；adapter 在发出 wake 前提交：

```ts
interface ObjectiveAdmissionV1 {
  version: 1;
  delivery_dedupe_key: string;
  canonical_subject: ObjectiveRecord['subject'];
  source_revision: number;
  completion_contract: CompletionContractV1;
  delivery_binding_ref?: string;
}
```

每次 admission 都生成 durable `TriggerRecord {trigger_id, delivery_dedupe_key, objective_id, source_revision, delivery_binding_ref?}`。首个 trigger 在单写队列中原子追加 `objective.admitted`，同时创建 Objective 与 Trigger；后续 trigger 追加 `trigger.accepted` 并链接既有 Objective，因此 API 可独立展示 Trigger 接收状态，而不存在“已接收但 Objective 未创建”的窗口。

同 canonical key 的 admission 只能合并 requirement ID 不冲突的 Completion Contract；同 ID 内容不同则拒绝 admission。`run.started` 必须复制 initiating trigger ID 和当时唯一的 delivery binding，后续 Trigger 不得重定向活动 Run。扫描类 Trigger 通常无 delivery；若同 Objective 的后续 Trigger 要求不同 delivery，则 admission 拒绝并要求领域 adapter 使用独立 canonical subject。新 revision 更新 Objective 的可接受输入版本，旧 revision 只记录为 duplicate/stale，不唤醒 Run。wake 仅携带 durable trigger ID，因此运行中 wake 合并不会丢失 Objective。

## 6. Journal 事件与提交顺序

最小事件集合：

```text
objective.admitted
trigger.accepted
run.started
turn.started
turn.context_committed
turn.outcome_committed
command.prepared
command.authorized
command.dispatched
command.receipt_committed
observation.receipt_committed
command.uncertain
approval.requested
approval.resolved
turn.finished
run.paused
delivery.prepared
delivery.dispatched
delivery.receipt_committed | delivery.uncertain
run.terminal
objective.terminal
```

命令顺序：

```text
prepared(call_id, idempotency_key, deadline)
  -> authorize (pending 时先 approval.requested/resolved)
  -> authorized(policy_epoch)
  -> dispatched(attempt, fence_token?)
  -> BlockApp command
  -> command.receipt_committed(result/error/external_version/evidence)
  -> observation.receipt_committed
  -> 下一 turn
```

外部命令必须支持上述 idempotency/status lookup；结果未知时写入 `command.uncertain`，Run 停在 `uncertain`。协调器按同一 `idempotency_key` 查询真实结果，提交 command 与 observation receipts 后才恢复。无法提供该能力的外部命令不进入 V1 托管执行。

取消、deadline 或授权撤销首先 durable 增加 `authorization_epoch`，使所有旧 grant/fence 失效，再停止新派发。Operations 在真正发出 external request 前再次比较 epoch；竞态跨过发送点则按在途 external call 处理。若存在 dispatched 但未协调完成的外部调用，Run 保持 `uncertain`，不能 terminal；全部在途调用得到 durable receipt 后，才分别进入 `cancelled`、`deadline_exceeded` 或 `blocked/authorization_revoked`。

Provider 的完整有序输出先写 `turn.outcome_committed`。命令 A 完成、命令 B 尚未 prepared 时崩溃，恢复仍从该 outcome 的 B 继续。Approval 也绑定 call ID 并持久化 requested/resolved，不通过重新生成模型输出来恢复。

## 7. 终态与终止顺序

`StopReason` 是封闭联合：

```ts
type StopReason =
  | 'completed'
  | 'yielded'
  | 'max_turns'
  | 'max_commands'
  | 'deadline_exceeded'
  | 'no_progress'
  | 'approval_required'
  | 'command_uncertain'
  | 'delivery_failed'
  | 'provider_failed'
  | 'permission_denied'
  | 'authorization_revoked'
  | 'recovery_failed'
  | 'internal_error'
  | 'cancelled';
```

同一 provider 响应有多个工具调用时，严格按顺序执行。一旦某命令产生 terminal、yield、park 或 uncertain，其后的工具调用标记为 `skipped_after_terminal`，绝不执行。

达到预算必须写 `run.terminal`，不能只是跳出循环。除 Journal 自身失败外，所有异常出口在 `finally` 前完成终态或暂停事件提交。若 append/datasync 失败，Kernel 立即 poison 并 fail-stop：停止生成和派发、不发布新的权威状态、保留 writer lock 且拒绝本对象继续使用，只发不具权威性的 supervisor emergency signal；必须关闭进程或显式销毁后重新 open，从最后 durable cursor 恢复，不能声称已持久化 `journal_failed` 终态。

## 8. 进度与完成门禁

V1 的进度是确定性证据集合，不使用分数：

```ts
progressed = any(
  objective_transition,
  step_transition,
  novel_external_version,
  new_artifact_ref,
  new_verification_receipt,
  required_delivery_receipt
)
```

重复调用、重复读取相同版本、仅产生 trace 或自然语言自述都不算进度。两轮无新证据时以 `no_progress` 停止。

Completion Contract 和 Evidence 必须绑定 Objective，不能只按类型匹配：

```ts
interface CompletionRequirementV1 {
  requirement_id: string;
  kind: 'delivery_receipt' | 'task_terminal' | 'verification_receipt';
  subject: ObjectiveRecord['subject'];
  minimum_source_revision: number;
  trusted_issuers: string[];
  expected_state?: string;
}

interface CompletionContractV1 {
  version: 1;
  mode: 'reply' | 'task';
  requirements: CompletionRequirementV1[];
  delivery_binding_ref?: string;
}

interface AttestedEvidenceV1 {
  evidence_id: string;
  objective_id: string;
  run_id: string;
  call_id: string;
  requirement_id: string;
  subject: ObjectiveRecord['subject'];
  source_revision: number;
  issuer: string;
  fingerprint: string;
  journal_seq: number;
}
```

`CompletionGate.evaluate` 只接受由宿主注册的 trusted verifier 签发、且全部绑定字段匹配的 evidence。revision 必须是非负安全整数，并由领域 adapter/verifier 在边界归一化；Kernel 不解释 ETag、UUID 或业务版本。任意 `CommandResult.data` 不是证据。领域 verifier 负责解释业务状态并生成 attestation，Kernel 只做机械匹配。

## 9. FinalCandidate 投递

模型纯文本只可成为无权限 `FinalCandidate`，不得解析为命令。以下条件全部满足才可尝试投递：

1. 本轮没有工具调用。
2. 仅有一个预绑定回复通道。
3. 无 pending、uncertain 或 approval side effect。
4. Completion Contract 允许回复。
5. 之前所有副作用都有 receipt。

Core 增加 `invoker: 'kernel'`，且采用特殊 fail-closed 规则：manifest 未显式包含 `allowed_invokers: ['kernel']` 时一律拒绝，即使命令没有 capability。投递命令还必须声明窄 capability `reply:current_trigger`。组合根通过 tenant/subject 约束的 `DeliveryBindingResolver.resolve(binding_ref)` 重建不暴露目标参数的 `BoundDeliveryHandle`；模型文本只作为不变 payload。handle 同时提供 `deliver` 和 `reconcile`，进程重启后仍可按持久化 binding ref 协调。

Delivery 使用与 external command 完全相同的 prepared/dispatched/receipt/uncertain 和 reconciliation 协议。成功顺序固定为：delivery receipt durable -> Completion Gate satisfied -> `run.terminal(completed)` -> `objective.terminal(completed)`。投递中 Run 为 `awaiting_delivery`；确定失败为 `failed/delivery_failed`，结果未知为 `uncertain`，均不得 completed。

## 10. 恢复

启动恢复按以下规则：

1. 已 terminal 的 Run 不重开。
2. `prepared` 未 `dispatched` 的命令可安全继续派发。
3. `dispatched` 无 receipt 的 external 命令或 delivery 进入 reconciliation，不直接重试；经 manifest 固定为 readonly 的 query 可使用同一 call ID、递增 attempt 重新执行。
4. 已有 receipt 的命令不重复执行。
5. `turn.started` 无 `turn.outcome_committed` 时废弃半生成文本并重新生成；已有 outcome 时按其有序 call 游标继续，不能重新生成。
6. Observation Receipt 从 Journal 重建 Context Projection；没有 durable observation 的 command receipt 不授权下一 turn。
7. Admission 再投递命中 canonical subject 时返回原 Objective，delivery dedupe key 只去重传输重投。

## 11. 调试 API

Server 暴露只读接口，并与 UI 使用同一 application service：

```text
GET /v1/execution/objectives/:id
GET /v1/execution/runs/:id
GET /v1/execution/runs/:id/turns?cursor=&limit=
GET /v1/execution/runs/:id/commands?cursor=&limit=
GET /v1/execution/runs/:id/context?turn_id=
```

`turn.context_committed` 保存脱敏后的模型实际输入到按 SHA-256 寻址的 blob store，Journal 只存 blob ref、hash 和长度；保留策略与 Journal 一致。manifest 的 `sensitive_paths` 负责 args/result/observation 脱敏，宿主还执行凭据字段 denylist。API 返回 `request_id`，分页游标来自 Journal 序号，不依赖内存 ring。Server 只依赖由 CLI 组合根暴露的 `ExecutionQueryPort`，HTTP 路由位于 `ws_transport.ts`。V1 不提供写入、重放或任意命令执行接口。

## 12. 迁移与验收

迁移顺序：先修复旧 loop 的确定性出口，再增加 contract、managed invocation 和 Journal；迁移 IM/Organization Assistant 外部命令；把旧 `task_proxy` 写命令改为只读迁移错误；然后由 Kernel 接管一个 opt-in 运行实例。只有 crash matrix 和真实适配器测试通过后才改默认。兼容路径保留一个发布周期，并输出弃用告警。

发布门槛：单元测试覆盖终止顺序、预算终态、receipt 屏障、重复 Trigger、崩溃点恢复、uncertain 协调和 FinalCandidate 门禁；CLI/Server 各有一条真实组合测试；全量 typecheck 和现有 core 测试不得回归。
