# 调试协议、Web 工作台与回放

## 1. 调试目标

调试系统必须能回答：

1. 什么事件唤醒了 Agent？
2. 该事件被解析成什么目标？
3. 本回合模型实际看到了哪些上下文？
4. 为什么选择这个工具？工具实际返回了什么？
5. 运行时为什么认为有进展或没有进展？
6. 为什么回复、静默、等待、阻塞、失败或停止？
7. 同样输入能否在隔离环境中复现？

调试系统不是执行事实库。Execution Journal 负责恢复与正确性；本文件的 Trace/API 是 Journal 和运行事件的只读诊断投影。

## 2. Debug Protocol v1

在 SessionProtocol v0 上兼容扩展，不立即删除现有 frame。采用 **HTTP 只读分页查询 + WS/SSE 可续传事件流**：HTTP 负责稳定读取与接口测试，事件流负责实时 UI。调试控制面不直接在生产会话中执行 replay。

### 2.1 查询目标

```text
runs                 最近运行列表
run                  单次运行摘要
turns                运行内全部回合
turn                  单回合详情
commands              命令调用列表
prompt_snapshot       实际发送上下文及来源
objective             目标、计划和完成契约
budgets               预算消耗
diagnosis             自动诊断结果
artifacts             产物与验证证据
```

现有 `turn_history` 应真正返回分页数组，不再只返回最新一条。分页响应统一包含 `next_cursor`、`has_more` 和 `truncated`；空结果也返回对应资源类型，不能用无关的 context frame 替代。

### 2.2 事件

```text
run_started
trigger_received
objective_resolved
plan_changed
turn_started
prompt_compiled
model_completed
command_started
command_completed
progress_evaluated
verification_recorded
run_waiting
run_finished
run_recovered
final_candidate_received
delivery_attempted
delivery_receipted
```

统一事件 envelope 使用单会话单调递增 `seq`，并带 `event_id`、`parent_event_id`、`provenance`。客户端重连时提交 `resume_after_seq`，服务端补发缺失事件，避免 Web 依赖偶然到达顺序拼装一次运行。

### 2.3 Run 记录

```ts
interface RunTrace {
  run_id: string;
  agent_id: string;
  objective_id: string;
  trigger: TriggerEnvelope;
  status: 'running' | 'waiting' | 'completed' | 'blocked' | 'failed' | 'cancelled';
  started_at: string;
  finished_at?: string;
  stop_reason?: string;
  final_summary?: string;
  budget: BudgetSnapshot;
  diagnosis_codes: string[];
  delivery_status: 'not_required' | 'pending' | 'delivered' | 'failed';
}
```

`accepted`、`run completed` 和 `delivered` 是三个不同事实：Trigger 接受只表示持久化；Run terminal 表示执行终态；Delivery Receipt 表示结果送达。工作已完成但通知暂未送达必须可表达，不能回滚业务结果，也不能谎报已通知。

### 2.4 Command 记录

```ts
interface CommandTrace {
  call_id: string;
  run_id: string;
  turn_id: string;
  name: string;
  args_redacted: unknown;
  args_fingerprint: string;
  started_at: string;
  duration_ms: number;
  ok: boolean;
  result_summary?: string;
  observation_fingerprint?: string;
  error_class?: string;
  retryable?: boolean;
  state_delta: string[];
}
```

`tool_call` 实时 frame 仍可保持轻量，但详情必须能通过 `call_id` 查询。

### 2.5 Submit 接受与完成

`submit` 立即返回请求级 ack：

```ts
interface SubmitAck {
  request_id: string;
  accepted: boolean;
  trigger_id?: string;
  run_id?: string;
  error?: { code: string; message: string; retryable: boolean };
}
```

`accepted` 只代表输入已持久化。最终结果通过 run terminal event 返回，不能把消息接收和任务完成混成一次无返回值调用。

### 2.6 调试授权

宿主按认证主体检查：

- `debug:summary`：运行元数据和脱敏错误。
- `debug:content`：Block、消息和工具结果摘要。
- `debug:trace_full`：完整脱敏 Trace 和 prompt snapshot。
- `debug:export`：导出 replay bundle，需额外审计。

query 不再默认继承 loopback 的 user 权限；每条查询都携带宿主认证的主体，禁止从 wire 自报身份。

## 3. 自动诊断规则

首批诊断码：

| Code | 条件 |
|---|---|
| `NO_OBJECTIVE` | 进入模型回合但没有活动目标 |
| `FALSE_PROGRESS` | 工具签名不同但 observation fingerprint 相同 |
| `REPEATED_READ` | 同一数据源连续读取且无状态变化 |
| `STALE_FEEDBACK` | 一次性反馈跨越预期生命周期仍存在 |
| `TASK_NOT_ADOPTED` | Agent 收到分配任务但未建立 Objective |
| `UNVERIFIED_COMPLETE` | 提交完成但验证契约未满足 |
| `SILENT_MUST_REPLY` | must_handle 输入以 yield/idle 结束 |
| `BUDGET_EXHAUSTED` | 任一预算耗尽 |
| `CONTRACT_MISMATCH` | 工具接口 404/schema 不兼容 |
| `RETRY_POLICY_VIOLATION` | 不可重试错误被重复调用 |
| `CONTEXT_BLOAT` | 无关上下文超过阈值 |
| `WEDGE` | running 状态无心跳/进度超阈值 |

## 4. Web 调试工作台

### 4.1 运行列表

显示 Agent、来源、目标、状态、耗时、turn 数、工具数、token、停止原因和诊断标识。支持按 Agent、状态、时间、任务和会话筛选。

### 4.2 运行详情

采用纵向时间线：

```text
Trigger -> Objective -> Plan -> Turn 1 -> Commands -> Progress
        -> Turn 2 -> Verification -> Completion/Blocked
```

右侧检查器按选择项显示：上下文、工具参数/结果、状态差异、错误、预算、证据。

### 4.3 上下文比较

- 按 stable/slow/volatile 分层。
- 显示每个 Block 来源、字节、token 估算和是否命中缓存。
- 两个 Turn 间做语义与文本 diff。
- 标出未被当前 Objective 使用的高成本 Block。
- 明确显示一次性反馈的创建和失效。

### 4.4 “为什么”面板

不展示或依赖私有思维链。展示可审计的结构化理由：

- 当前目标和步骤。
- 选择动作时使用的事实引用。
- Policy/Kernel 的允许或拒绝结果。
- Progress Evidence Vector 的确定性判定。
- Stop reason 和 Completion Contract 检查结果。

## 5. Replay

提供三种模式：

1. **View replay**：仅播放录制事件，零副作用。
2. **Model replay**：固定上下文和工具结果，重新请求模型，比较动作差异。
3. **Sandbox replay**：在隔离工作区和模拟外部服务中重新执行命令。

生产服务只提供 View replay 和只读 replay bundle 导出。Model/Sandbox replay 在独立离线进程或隔离环境运行，需要调试权限，并对敏感信息使用替代值，禁止写回生产 session。

## 6. 调试接口实施顺序

1. 修复 `turn_history` 分页和反馈生命周期，这是确定缺陷。
2. 增加 run/wake 聚合标识和 append-only Trace Store。
3. 把 CommandEvent 完整写入 Trace Store，实时 frame 仅传 `call_id` 和摘要。
4. 增加 prompt snapshot、objective、budget 查询。
5. 增加自动诊断规则。
6. 最后实现 replay，避免在记录格式未稳定前固化回放协议。

## 7. API 与 UI 对应原则

每个 Web 页面能力都必须有对应 API，UI 不直接拼接内部状态：

| UI | API |
|---|---|
| 运行列表 | `GET /debug/runs` |
| 运行详情 | `GET /debug/runs/:runId` |
| 回合列表 | `GET /debug/runs/:runId/turns` |
| 命令详情 | `GET /debug/commands/:callId` |
| 上下文 | `GET /debug/turns/:turnId/context` |
| 诊断 | `GET /debug/runs/:runId/diagnosis` |
| 导出 | `POST /debug/runs/:runId/export` |
| 回放 | `POST /debug/runs/:runId/replay` |

所有接口先做契约和接口测试，再接 Web 页面。
