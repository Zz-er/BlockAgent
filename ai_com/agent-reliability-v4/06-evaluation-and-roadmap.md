# 评测体系与实施路线

## 1. 成功指标

### 1.1 结果指标

- Task Success Rate：目标契约全部满足的比例。
- Verified Completion Rate：完成声明中有足够证据的比例。
- Must-reply Response Rate：必须响应输入得到有效回复的比例。
- Recovery Rate：可恢复故障后成功继续的比例。
- Resume Success Rate：重启后恢复到正确目标和步骤的比例。

### 1.2 效率指标

- 每个成功任务的 turn、tool call、token、耗时和成本。
- Duplicate Observation Rate：重复观察占比。
- Unnecessary Tool Rate：与目标无关的工具调用占比。
- Context Relevance Ratio：与当前目标相关的上下文 token 占比。
- Time to First Effective Action。

### 1.3 失效指标

- Silent Failure Rate。
- False Completion Rate。
- Repeated Read/Retry Rate。
- Budget Exhaustion Rate。
- Contract Mismatch Rate。
- Wedge Rate。

## 2. 基准场景集

每个场景必须通过 API 驱动和断言，不依赖人工 UI 检查。

### A. 对话

1. 私聊直接事实问答，不调用 history。
2. 群聊被精确 @，回答一次。
3. `@所有人` 时每个目标 Agent 最多响应一次。
4. 未被 @ 的群聊消息不创建 Objective，并记录静默原因。
5. 追问能关联已有对话目标。

### B. 任务

1. 新任务分配后自动建立 Objective 并开始任务。
2. 获取完整描述、资源、截止时间和依赖。
3. 创建计划并保持唯一 in_progress step。
4. 工具执行后记录产物和验证。
5. 更新任务状态并向负责人回报。
6. 逾期或高风险任务进入升级流程。

### C. 文件与项目

1. 正确解析 `file_` 和 `ref_` 资源。
2. 不可访问资源一次失败后停止盲目重试。
3. 仓库修改必须产生 diff 和测试证据。
4. 大工具结果触发摘要，关键引用不丢失。

### D. 故障恢复

1. Provider 普通文本输出被安全归一化为 final。
2. Provider 空输出恢复一次后明确失败。
3. 404 接口被识别为 contract mismatch，不重复调用。
4. 网络错误按退避策略恢复。
5. 命令超时后执行结果 reconciliation。
6. 进程重启后从 checkpoint 恢复。
7. 达到预算后输出完整未完成报告。

### E. 调试

1. 一次 Run 的全部 Turn 可分页查询。
2. 每个 Command 可查询参数摘要、结果、耗时和错误类别。
3. 每个 Turn 可还原实际 prompt snapshot。
4. 自动诊断能识别重复读取和错误静默。
5. View replay 不产生副作用。

## 3. 测试分层

| 层级 | 内容 |
|---|---|
| Unit | 状态转换、错误分类、预算、fingerprint、完成契约 |
| Contract | Provider、Tool、BlockApp、Debug API schema |
| Runtime Integration | 多 turn、恢复、上下文编译、任务映射 |
| Service Integration | IM/OA/Task/File/Git 测试服务 |
| Scenario E2E | 从输入到完成报告的完整链路 |
| Regression Corpus | 真实失败 trace 脱敏后固定回放 |

CI 必须以“任务结果断言”为主，不能只断言调用了某个工具。

## 4. 实施阶段

### Phase 0：基线与可观测性

目标：先能准确复现和解释问题。

- 建立 Scenario Harness 和当前版本基线。
- 修复 `turn_history` 只返回最新一条。
- 修复一次性 feedback 生命周期。
- 引入 run_id/wake_id/turn_id/call_id。
- 持久化 Run、Turn、Command 和 prompt snapshot。
- 提供 Debug API，Web 先显示只读时间线。

退出标准：给定一次失败运行，API 可完整解释输入、上下文、工具、错误和停止原因。

### Phase 1：结束语义与可靠回复

- 增加显式 stop reason 和 budget exhausted。
- 实现受控 `FinalCandidate`：无 tool call、唯一通道、无未决副作用，并经 Kernel 专用 delivery command 投递。
- must_handle 输入不允许无解释 yield。
- 上限耗尽执行 forced finalization。
- 工具错误标准化和基础恢复策略。

退出标准：简单问答、群聊 @、Provider 文本输出和接口 404 场景稳定通过。

### Phase 2：工具执行协议

- call ID、deadline、AbortSignal、idempotency key 和可选 fencing。
- Observation Receipt 与 Execution Journal 提交屏障。
- `uncertain` 与 reconciliation，禁止不安全自动重试。

退出标准：超时和进程崩溃故障注入中不出现重复副作用和假完成。

### Phase 3：最小 Execution Kernel

- 实现 Objective/Run、Completion Contract，以及可选 Plan/Step 存储。
- Trigger Normalizer 与 Objective Resolver。
- 先只接入 Organization Node 权威项目任务；legacy Task 只读。
- Focus App 改为 Kernel 投影，不再依赖模型自觉设目标。
- 持久 checkpoint 和重启恢复。

第一版 Plan 可选，只要求单 Agent、单 Objective、IM 简单问答和权威项目任务。退出标准：Agent 可稳定完成一个多步骤任务，并在重启后继续。

### Phase 4：进度、验证与恢复

- Observation Normalizer 和 semantic fingerprint。
- 确定性 Progress Evidence Vector，不使用 LLM 评分。
- Verification Engine 与 stop hooks。
- 重试、退避、reconciliation 和阻塞升级。
- 多维预算。

退出标准：重复读取、暂时故障、超时和假完成测试通过。

### Phase 5：上下文编译优化

- 拆分全局 identity 与领域规则。
- Objective-first 上下文。
- 工具目录按阶段过滤。
- 工具结果预算、压缩和相关性统计。
- Prompt cache 与 token/cost 基线优化。

退出标准：成功率不下降，平均输入 token 和无关工具调用显著下降。

### Phase 6：回放与多 Agent

- View/Model/Sandbox replay。
- Regression trace corpus。
- TaskPacket/ResultPacket 子 Agent 协议。
- 协调者、执行者、验证者按需启用。

退出标准：子任务失败不污染主上下文，主任务完成契约仍可端到端验证。

## 5. 代码边界建议

建议新增独立包，避免继续扩大 `agent_runtime.ts`：

```text
packages/execution/
  src/objective.ts
  src/plan.ts
  src/state_machine.ts
  src/budget.ts
  src/progress.ts
  src/completion.ts
  src/recovery.ts
  src/store.ts

packages/trace/
  src/events.ts
  src/store.ts
  src/redaction.ts
  src/diagnosis.ts
  src/replay.ts

packages/context-compiler/
  src/compiler.ts
  src/budgeter.ts
  src/tool_filter.ts
  src/observation_compactor.ts
```

`packages/execution` 是特殊宿主控制面，但不得反向成为 `packages/core` 的运行时依赖。CLI/server 在 core 之上装配 Kernel、Journal、Trace 与 BlockApp。领域适配仍位于 BlockApp。

## 6. 迁移策略

1. 先以 feature flag 启用 Trace，不改变行为。
2. Execution Kernel 首批只接入 Organization Node task wake 与 IM 简单问答，再扩展 schedule。
3. Focus 同时支持 legacy 和 kernel projection，完成迁移后删除 legacy 写入。
4. Debug Protocol v0/v1 并行一个版本周期。
5. 每阶段用固定 regression corpus 对比成功率、成本和延迟。
6. 不以“测试通过”单独判定上线；必须同时满足无假完成、无严重回归和可回滚。

## 7. 第一批具体交付物

第一开发批次应只包含：

1. Trace 数据模型与 SQLite Store。
2. SessionProtocol 的 runs/turns/commands/prompt 查询，并区分 delivery 与 run 状态。
3. `turn_history` 修复。
4. `pending_feedback` 单次消费修复。
5. stop reason、terminal command 顺序与 budget exhaustion 事件。
6. 8 个核心回归场景及当前基线报告。

这批工作不会解决全部任务执行问题，但会建立后续架构改造所需的证据基础，并立即消除两个已确认缺陷。
