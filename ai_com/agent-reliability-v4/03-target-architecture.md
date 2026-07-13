# 目标产品模型与总体架构

## 1. Agent 产品定义

BlockAgent Agent 是一个可被消息、任务、定时器、人工操作和子任务结果唤醒的执行主体。它必须对每次唤醒作出以下之一：

- 完成一个可验证目标。
- 推进目标并持久化下一步。
- 明确进入等待状态，并声明等待对象与恢复条件。
- 明确阻塞或失败，并向责任人报告。
- 判定输入无需处理，并记录可解释的静默原因。

“调用了一些工具”不属于有效结果。

## 2. 分层架构

```text
Channels / Task / Scheduler / Human / Sub-agent
                     |
             Trigger Normalizer
                     |
              Objective Resolver
                     |
     +--------- Execution Kernel ----------+
     | Run | Objective | Budget | Deadline |
     | Receipt | Recovery | Completion     |
     +----------------+---------------------+
                      |
               Context Compiler
                      |
          Provider + Tool Selection
                      |
             Command Chokepoint
                      |
 PolicyEngine -> BlockApp / External Service
                      |
             Observation Normalizer
                      |
       Execution Journal + Block Projection
                       |
            Diagnostic Trace (旁路)
```

Execution Kernel 是 v4.1 唯一允许的特殊宿主控制面。它属于小型可信计算基，不作为第三方扩展点，也不承载领域能力。该决定正式取代 v3.1 “没有特殊内核模块”的绝对表述，但不改变 Block Tree、结构化命令和 PolicyEngine 的安全边界。

## 3. 新增核心组件

### 3.1 Trigger Normalizer

把异构输入转换为统一 `TriggerEnvelope`，但保留领域语义：

```ts
interface TriggerEnvelope {
  trigger_id: string;
  kind: 'message' | 'task' | 'schedule' | 'manual' | 'subtask_result' | 'system';
  authority: string;
  organization_id: string;
  source_ref: string;
  source_version?: string;
  idempotency_key: string;
  actor_principal?: string;
  role_assignment_version?: string;
  policy_version?: string;
  resource_scope?: string;
  occurred_at: string;
  payload_ref: string;
  delivery_policy: 'must_handle' | 'mention_only' | 'best_effort';
}
```

群聊 mention、权限和重复消息过滤在这里或 Channel Adapter 完成，不依赖模型从提示词猜测。

### 3.2 Objective Resolver

决定本次触发对应哪个目标：

- Kernel 负责去重、关联、恢复和执行状态；领域 BlockApp/Adapter 提议 intent、优先级与完成模板。
- 新任务创建持久目标。
- 已有任务更新恢复对应目标。
- 私聊问题创建短生命周期对话目标。
- 同一会话中的补充消息可合并到活动目标。
- 定时器恢复指定目标或创建巡检目标。
- 重复事件只追加触发记录，不重复执行。

### 3.3 Execution Kernel

宿主持有并持久化以下记录：

```ts
interface ObjectiveRecord {
  objective_id: string;
  source: { kind: string; ref: string };
  title: string;
  intent: string;
  status: ObjectiveStatus;
  priority: number;
  completion_contract: CompletionContract;
  active_plan_id?: string;
  assignee: string;
  organization_id: string;
  authority: string;
  source_version?: string;
  authorization_snapshot_ref: string;
  created_at: string;
  updated_at: string;
}

interface PlanRecord {
  plan_id: string;
  objective_id: string;
  revision: number;
  steps: PlanStep[];
}

interface PlanStep {
  step_id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
  expected_outputs: string[];
  verification: VerificationRule[];
  depends_on: string[];
}
```

Objective 与 Run 状态是 Kernel 权威事实；业务任务、会话和项目状态仍由对应企业服务权威持有。模型通过结构化命令提议变更，Kernel 校验转换是否合法；每次真实副作用仍按当前权限重新鉴权，授权快照只用于审计和恢复判断。

PlanRecord 不是每个 Objective 的必需项。简单问答使用隐式单步；出现多步骤、外部副作用、等待或领域验证时才建立显式 Plan。

### 3.4 Context Compiler

Context Compiler 是确定性编排器，不拥有领域投影权。领域 BlockApp 通过 Builder/Registry 声明 `relevance`、`freshness`、`required_for_phase`，这些属性不写入 Block 数据结构；Compiler 只做执行协议固定区、预算、排序、去重和裁剪：

1. Kernel Policy：短且稳定，只定义安全与执行协议。
2. Identity：姓名、职位、职责和组织边界。
3. Active Objective：目标、来源、完成条件、预算。
4. Current Step：唯一进行中步骤、预期输出、阻塞。
5. Relevant Domain Context：IM、Task、Project、File 等按需投影。
6. Recent Observations：结构化的近期动作和结果。
7. Tool Catalog：经过目标、权限和阶段过滤后的工具。

全部模型可见字节仍来自冻结的 Block Tree/Block 投影。Kernel 执行协议也必须投影为受信任的 `execution:protocol` Block，不允许隐藏提示词。相同 `BlockSnapshot + CompilePolicySnapshot` 必须 byte-identical。

### 3.5 Observation Normalizer

将工具结果统一为：

```ts
interface Observation {
  call_id: string;
  tool: string;
  outcome: 'success' | 'failure' | 'uncertain';
  classification?: ErrorClass;
  retryable: boolean;
  state_delta: string[];
  artifact_refs: string[];
  summary: string;
  fingerprint: string;
  duration_ms: number;
}
```

模型不再面对不可预测的错误字符串，而是面对稳定错误类别与原始摘要。

### 3.6 Execution Journal 与 Diagnostic Trace

Execution Journal 是正确性关键的提交日志，持久化 Objective/Run 转换、Command Receipt、Observation Receipt、checkpoint、终止和恢复游标。下一模型回合必须等待对应 Observation Receipt 提交完成。

Diagnostic Trace 是可降级、可重建的调试投影；其写入失败不能阻断正常执行。两者均采用 append-only 事件，首选 SQLite，支持 JSONL 导出，并关联：

```text
agent_id / run_id / objective_id / wake_id / turn_id / call_id
```

## 4. 与现有组件的关系

| 现有组件 | 调整后职责 |
|---|---|
| AgentRuntime | 模型回合执行器，不再独自决定整个任务生命周期 |
| Execution Kernel | 特殊宿主控制面，拥有执行状态，不拥有领域状态与副作用 |
| Focus App | 投影 Active Objective、Current Step 和近期进度 |
| Base actions | 保留短期 action-observation 视图，权威 receipt 进入 Execution Journal |
| Task Proxy | 外部任务服务适配器；任务是 Objective 的来源之一 |
| IM Proxy | 消息通道与回复工具；mention 决策前移到通道层 |
| Renderer | 保持确定性渲染；Context Compiler 只编排声明式候选投影 |
| SessionHost | 承载 Debug Protocol v1 和运行控制 |
| Web UI | 从上下文查看扩展为 Run Debugger |

## 5. 三种备选路线

### A. 继续强化提示词

成本低，但状态仍由模型记忆，无法解决重启恢复、完成验证和调试归因。不采用。

### B. 用 Task App 替代执行内核

能覆盖企业任务，但无法自然覆盖私聊问答、定时巡检、文件处理和内部子步骤。Task 是输入域，不应成为运行时内核。不采用。

### C. 特殊薄 Execution Kernel

新增封闭的宿主控制面，同时复用 Block Tree、Command 和 BlockApp。开发量较大，但能可靠持有执行事实、恢复和完成门禁。采用；领域逻辑进入 Kernel 一律视为架构越界。

## 6. 权限与安全

- 文本永远不解析为命令。普通文本最多成为无权限 `FinalCandidate`。
- Kernel 使用独立 `invoker:'kernel'` 和窄能力（例如 `reply:current_trigger`），不得伪造 `agent` 或复用宽泛 `app` 权限。
- `FinalCandidate` 只能原样作为专用 delivery command 的 payload，经 Operations 和 PolicyEngine 投递。
- 模型只能通过 Kernel/Command 暴露的结构化动作改变状态。
- Debug API 默认脱敏 `api_key`、Authorization、Cookie、文件敏感内容和工具参数。
- 完整 Trace 需要 `debug:trace:read`；包含敏感字段的导出需要二次授权。
- Replay 默认使用录制结果和隔离工作区，禁止重放副作用。
- Objective 来源、操作者和每次状态转换都记录审计主体。
