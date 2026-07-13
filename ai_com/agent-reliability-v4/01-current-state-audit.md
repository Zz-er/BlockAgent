# 现状审计与故障证据

## 1. 当前执行链路

当前主链路位于 `packages/core/src/runtime/agent_runtime.ts`：

```text
WakeEvent
  -> AgentRuntime.on_wake
  -> consumeRefresh
  -> Renderer.render(Block Tree snapshot)
  -> Provider.send(prompt + tool catalog)
  -> ThinkingAdapter.extract
  -> handleToolCalls
  -> Operations.invoke_command
  -> BlockApp state/tree 更新
  -> 下一回合重新渲染
  -> reply / base.end_turn / 无输出 / 上限退出
```

这条链路擅长保证命令安全和上下文确定性，但没有“任务执行”语义。运行时知道 Wake、Turn、Tool Call，却不知道 Objective、Plan、Step、Artifact、Verification 和 Completion。

## 2. 已确认的问题

### 2.1 工具调用被误认为进展

`runTurn()` 在存在工具调用时直接令 `progressed = true`。现有 stall guard 只比较同一次 wake 内的精确签名：

```text
command name + stableStringify(args)
```

因此下面的行为都会被当作新进展：

- `history({limit:20})` 后调用 `history({limit:50})`。
- 同一资源 ID 反复 resolve，只改变无关参数。
- 同一失败接口换一个占位 title 重试。
- 读取结果完全相同，但命令参数略有变化。

这解释了实际日志中连续调用 `im_proxy.history`、`resolve_file` 和无效任务接口的现象。

### 2.2 没有宿主拥有的目标

`apps/focus` 的目标依赖 Agent 主动调用 `focus.set_goal`。任务到达只会形成 `app_event` wake 和任务投影，不会由宿主建立执行目标。

实测中：

- `task_proxy:mine` 已存在分配给 Agent 的逾期任务。
- Agent 调用了 `task_proxy.detail`。
- `focus:goal` 仍为空。
- Agent 没有开始、完成或回报任务。

结论：当前 Focus 是一个“模型自觉使用的便签”，不是可靠的执行控制面。

### 2.3 没有完成条件

现有 `TurnEndReason` 只描述回合如何结束：`reply`、`yield`、`tool_calls`、`idle`、`disallowed_text`、`send_error` 等。它不表示任务是否完成。

`focus` 仅通过“以 reply 结束”猜测目标可能完成。这会产生两类错误：

- 说了一句话但工作没做，被误判为完成迹象。
- 工作已经完成但没有发 reply，无法确认完成。

### 2.4 纯文本纠错形成额外循环

当前策略拒绝所有模型普通文本，只接受结构化 tool call。模型输出文本后，运行时写入 `runtime:commands_only_feedback`，要求下一轮改用工具。

代码审计确认 `pending_feedback` 有设置路径，但没有清除路径。一次违规后，该反馈会持续进入后续提示词。实际 turn history 出现连续多次 `disallowed_text` 后才 reply/yield，证明该机制既消耗 token，也可能诱发错误的自我纠正循环。

安全目标本身正确：文本绝不能被解析为副作用命令。问题在于把“普通最终答复”也当作非法操作。

### 2.5 达到回合上限时静默退出

`max_turns_per_wake` 默认 16。达到上限后直接 break，没有：

- 明确的 `budget_exhausted` 结束原因。
- 强制最终总结。
- 阻塞原因和恢复建议。
- 对发起人的失败通知。

用户看到的结果就是 Agent 没有回复。

### 2.6 工具错误没有恢复策略

CommandEvent 会记录成功或失败，但运行时不区分：

- 参数错误。
- 权限拒绝。
- 404 接口契约漂移。
- 暂时网络错误。
- 永久资源不存在。
- Provider 或工具超时。

模型只能从文本错误中自行猜测，容易形成盲目重试。

### 2.7 上下文大而职责混杂

`agent_identity` 的稳定提示词混入大量 IM 行为、工具使用、静默规则和流程约束。实测一个简单 IM 请求的渲染上下文约 8 KB，而 Provider 报告输入约 7k token，说明工具 schema 和协议包装还带来显著额外开销。

问题不是单纯“太长”，而是：

- 通用身份层耦合 IM 场景。
- 当前目标没有获得最高显著性。
- 历史、动作账本和规则之间存在重复。
- 失败反馈可能永久残留。

### 2.8 调试接口只能看局部结果

SessionProtocol v0 已支持 context、blocks、attribution、app preview、turn 和 context diff，这是良好基础。但当前存在明显缺口：

- `turnRing` 容量为 64，`turn_history` 查询却只返回最新一条。
- Web `tool_call` 只包含 name 和 ok，不含参数摘要、结果摘要、耗时和错误分类。
- 没有 run/wake 级记录，无法把多个 turn 聚合为一次执行。
- 没有 Provider 请求、响应和停止原因的规范化记录。
- 没有目标、计划、预算、进度判定和完成验证视图。
- 没有可重放输入或确定性诊断。

所以现有 Web 界面是“上下文检查器”，还不是“Agent 调试器”。

### 2.9 Focus 首回合存在目标写错槽位的时序风险

`FocusState.active_focus` 初始为空，实际 focus 要等 turn 结束后的 `focus.record -> foldTurn()` 才根据 WakeEvent 切换。但 Agent 在本回合调用 `focus.set_goal` 时直接使用旧 `active_focus`。

这意味着首次 wake 可能把目标写入 `foci['']`，从 IM 切换到 Task wake 时也可能写入上一个 focus。随后 post-turn 才切换 active focus，新目标立即变得不可见。现有单元测试通过“先 record、再 set_goal”的顺序绕开了真实运行时序。

### 2.10 工具执行与观察记录缺少完成顺序保证

Provider send 有超时，但 `Operations.invoke_command()` 和部分 HTTP BlockApp 没有统一 deadline，半开连接可让 runtime 长时间停在 running。

同时，完整 CommandEvent 通过不可等待的 listener 异步写入 `base.record`，写入失败被忽略。下一回合 render 可能早于 observation ledger 落盘；对“不改变 App 状态的失败”尤其危险，模型可能看不到失败结果并继续换参数重试。

### 2.11 End-turn 与后续副作用顺序不安全

同一模型响应包含多个工具调用时，当前 `handleToolCalls()` 遇到 reply/end_turn 只设置布尔值，仍继续执行数组中的后续工具。如果模型把回复放在工具数组中间，用户已经收到完成信号后仍可能发生副作用。

### 2.12 调试查询缺少身份授权

`SessionHost.handle()` 虽接收传输层认证后的 `invoker`，但 query 分支没有把身份传给 `onQuery()`。一旦 WebSocket 不再局限于可信 loopback，远程 app 身份也可能查询完整 Block 内容。Debug v1 必须把摘要、内容、完整追踪拆成不同权限，并在宿主侧授权和脱敏。

### 2.13 Submit 缺少请求级结果

当前 submit 调用 `messages.ingest` 后忽略 `CommandResult`，再等待运行时稳定。客户端无法区分输入未接收、命令被拒绝、Agent 主动静默和执行失败。错误 frame 也缺少 request ID、错误分类和 retryable。

## 3. 根因树

```text
无法完成任务
├─ 不知道要完成什么
│  ├─ Wake 没有归一化为 Objective
│  └─ goal 依赖模型主动设置
├─ 不知道做到哪
│  ├─ 无 Plan/Step 状态
│  └─ Tool Call 被当作 Progress
├─ 不知道何时完成
│  ├─ 无 Completion Contract
│  └─ reply/yield 与任务完成混淆
├─ 失败后不会恢复
│  ├─ 错误无分类
│  ├─ 重试无预算和退避
│  └─ 上限耗尽静默退出
└─ 人无法调试
   ├─ Trace 不完整
   ├─ 缺少 why 字段
   └─ 无 replay/evaluation
```

## 4. 可保留的基础

以下能力应保留并强化，而不是重写：

- Block Tree 的确定性快照和分层渲染。
- BlockApp 的领域隔离和状态投影。
- Command Chokepoint 与 PolicyEngine。
- Wake 合并、超时和进程健康监测。
- action-observation ledger。
- Provider adapter 与结构化工具目录。
- SessionHost、WebSocket 和 Web 调试入口。
