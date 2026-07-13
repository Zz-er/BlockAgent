# 任务执行状态机与上下文策略

## 1. Objective 状态机

```text
received
  -> triaged
  -> planning
  -> executing <-> waiting
  -> verifying
  -> completed

任意非终态 -> blocked | failed | cancelled
blocked -> planning | executing | cancelled
failed  -> planning（人工或策略允许重试）
```

状态定义：

| 状态 | 含义 | 必需数据 |
|---|---|---|
| received | 已持久化输入 | source、payload_ref |
| triaged | 已判断是否处理及优先级 | intent、delivery decision |
| planning | 正在创建或修订计划 | completion contract |
| executing | 有且仅有一个 active step | current step、budget |
| waiting | 等待外部事件 | wait_for、resume condition、deadline |
| verifying | 工作完成，正在验证 | evidence requirements |
| completed | 契约满足并已交付 | completion report、evidence |
| blocked | 需要外部决策或权限 | blocker、owner、next action |
| failed | 在策略内无法继续 | error class、attempt summary |

## 2. Completion Contract

每个目标在执行前必须有完成契约，但简单问答使用 Resolver 生成的隐式模板，不创建 Plan。复杂任务由领域 BlockApp 提供模板，模型只能提议增加要求，不能降低外部系统或用户给定的要求。

```ts
interface CompletionContract {
  deliverables: Array<{
    kind: 'reply' | 'task_update' | 'file' | 'code_change' | 'decision' | 'notification';
    description: string;
    required: boolean;
  }>;
  checks: Array<{
    kind: 'command_succeeded' | 'artifact_exists' | 'test_passed' | 'recipient_notified' | 'human_approval';
    rule: string;
  }>;
  final_recipient?: string;
}
```

示例：

- “你的职位是什么”：直接答复包含身份/职位，不需调用历史工具。
- “修复测试”：代码变更存在、指定测试通过、向请求者总结变更。
- “处理任务”：任务状态开始、产物完成、验证通过、任务关闭、结果回报。

## 3. 每回合决策协议

模型每回合优先选择一种结构化意图：

```text
ACT       执行一个或一组允许并行的工具
ADVANCE   更新步骤/计划/目标状态
WAIT      声明等待条件
COMPLETE  提交完成报告和证据
BLOCK     提交阻塞原因和所需帮助
FINAL     输出最终答复
```

副作用动作仍是 tool calls。普通文本只可被 Provider Adapter 标记为无权限 `FinalCandidate`，满足以下全部条件时才由 Kernel 通过专用领域 delivery command 投递：

- 当前 Objective 只有一个明确回复通道。
- 本响应没有 tool call。
- 本回合没有未确认副作用。
- 所有既往副作用都有 Observation Receipt，且没有 `uncertain`、待审批或执行中调用。
- 文本不被解释为命令。
- Completion Contract 允许 reply 作为交付物。
- Kernel 只能使用宿主绑定的当前组织、AgentPrincipal、会话和收件人，模型不能指定发送主体或任意目标。

投递命令仍经过 Operations 和 PolicyEngine；Kernel 使用独立、窄权限 `invoker:'kernel'`，候选文本原样作为 payload。投递失败不得把 Objective 标为 completed。不满足条件时只允许一次结构化纠正，不能无限反馈。

当一个工具返回 end-turn 后，运行时必须停止执行同一响应中的后续工具；若模型需要“先执行再回复”，回复工具必须位于最后。Kernel 对违反顺序的响应记录 `INVALID_TERMINAL_ORDER`。

## 4. Progress Evaluator

每回合结束后由宿主计算进展，不让模型自报：

第一版不使用权重不明的 `progress_score`，只计算确定性证据向量：

```text
progressed = any(
  objective_transition,
  step_transition,
  novel_external_version,
  new_artifact_ref,
  new_verification_receipt,
  required_delivery_receipt
)
```

领域 BlockApp 提供版本、产物和验证 receipt；Kernel 只做去重和机械判定，不调用 LLM 评价“是否有效进展”。

以下不算进展：

- 读取相同 observation fingerprint。
- 仅改变分页或 limit 后得到相同结果。
- 可重试错误上没有退避的重复调用。
- 生成计划文字但没有更新 PlanRecord。
- “我正在检查”类过程消息。

连续无进展时：

1. 第一次：把重复事实和可选替代动作写入诊断上下文。
2. 第二次：要求重规划，禁止最近的无效动作族。
3. 第三次：进入 blocked/failed 或强制 finalization，绝不继续自由循环。

## 5. 多维预算

```ts
interface RunBudget {
  max_turns: number;
  max_tool_calls: number;
  max_tokens: number;
  max_wall_ms: number;
  max_cost?: number;
  max_failures: number;
  max_same_observation: number;
  max_plan_revisions: number;
}
```

建议默认档位：

| 类型 | Turns | Tool Calls | Wall Time |
|---|---:|---:|---:|
| 简单对话 | 3 | 3 | 60 秒 |
| 标准任务 | 20 | 40 | 30 分钟 |
| 长任务 | 分段 checkpoint | 每段 60 | 由 deadline 控制 |

预算耗尽必须生成 `budget_exhausted` 事件和面向用户的结果：已完成什么、未完成什么、为什么停止、如何恢复。

## 6. 错误分类与恢复

| 分类 | 默认策略 |
|---|---|
| invalid_arguments | 基于 schema 修正一次，仍失败则重规划 |
| permission_denied | 立即 blocked，指出所需权限 |
| not_found | 刷新一次数据源；仍不存在则终止该路径 |
| conflict | 重新读取最新状态并进行一次 reconciliation |
| transient_network | 指数退避，受次数和 wall time 预算约束 |
| rate_limited | 使用 Retry-After 或 Provider 策略等待 |
| timeout | 查询幂等状态，判定 success/failure/uncertain |
| provider_empty | 同请求恢复一次；再失败则切换/失败 |
| contract_mismatch | 立即标记平台缺陷，不让模型猜接口 |
| unsafe_or_denied | 不绕过，报告拒绝原因 |

所有工具必须有宿主 deadline，但外层 `Promise.race` 不足以保证安全。Command 调用协议需携带 `call_id`、deadline、idempotency key 和可选 fencing token；超时后 Kernel 拒绝迟到的本地提交。无法 fencing 的外部副作用标为 `uncertain`，先 reconciliation，禁止自动重试。

工具完成与 Observation Receipt 持久化之间建立 happens-before：只有正确性关键的 Execution Journal 已接受 receipt，运行时才允许开始下一模型回合。Diagnostic Trace 写入可以降级，不得成为执行提交屏障。

## 7. 上下文组织

### 7.1 全局内核提示词

只保留：执行协议、安全边界、状态转换规则、完成门禁。IM 的 @、群聊静默和文件解析规则移入对应 BlockApp。

### 7.2 目标上下文

目标始终置于动态上下文首部，包含：

- 目标和来源。
- 当前状态和唯一 active step。
- 完成契约。
- 剩余预算。
- 最近一次真实进展。
- 当前阻塞或等待。

### 7.3 观察窗口

保留结构化近期窗口；旧结果压缩时保留：

- 已确认事实。
- 已作决定及理由。
- 产物引用。
- 验证证据。
- 未解决风险。

不保留冗余过程话术和重复工具结果全文。

### 7.4 工具目录

工具增加元数据：

```ts
interface ToolExecutionMetadata {
  readonly: boolean;
  idempotent: boolean;
  destructive: boolean;
  parallel_group?: string;
  default_timeout_ms: number;
  max_result_bytes: number;
  error_contract: string;
  required_scopes: string[];
}
```

Context Compiler 只暴露当前阶段可能使用的工具。例如简单身份问答不应默认鼓励读取 IM history；验证阶段优先暴露测试和检查工具。

## 8. 任务与 IM 的协调

- Organization Node 项目任务是新业务权威；旧 Task Service/task_proxy 进入 legacy 只读迁移，不得与 project_proxy 双写。
- Task 更新按 `authority + organization_id + object_type + object_id + source_version` 创建或恢复唯一 Objective。
- Task 的 `open -> in_progress -> closed` 不等同 Objective 状态，但由协调器映射。
- “接受任务后设置 in_progress”由 Task 协调 BlockApp 执行，不写死在 Kernel；若无权限则 Objective blocked。
- 完成 Objective 前必须更新 Task，并向来源会话或负责人发送完成报告。
- IM 中的临时问答是短 Objective，不污染长期任务计划。
- 群聊只有通道层判定被 @ 或系统策略要求响应时才创建 Objective。

## 9. 多 Agent 扩展

子 Agent 接收 `TaskPacket`：目标、输入引用、允许工具、预算、完成契约。返回 `ResultPacket`：状态、产物、证据、风险、摘要。主 Agent 不接收子 Agent 的完整上下文和思考过程。

第一阶段不做自由互聊和自组织；先保证每个 TaskPacket 都有可验证闭环。

## 10. 定时与离线

Cron 不直接唤醒模型，只向 durable trigger inbox 写入带计划时间、业务时区、过期时间和幂等键的 Trigger。组织宿主在线后领取 lease，再创建或恢复 Run。

每个计划必须显式选择漏执行策略：`skip`、`coalesce` 或 `catch_up`，并设置最大迟到时间。离线恢复不得形成无界唤醒风暴。
