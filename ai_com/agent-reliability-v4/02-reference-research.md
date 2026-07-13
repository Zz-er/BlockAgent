# 参考项目调研与可借鉴机制

调研对象来自 `ai_com/reference`。目标不是复制产品形态，而是提取能提高“任务完成率”的机制。

## 1. Claude Code Sourcemap

### 值得借鉴

- 复杂工作通过结构化 Todo/Task 提高可恢复性。
- “同时只允许一个 `in_progress`”主要由提示协议约束，不应误写成所有实现都由 schema 强制。
- 验证提醒和任务状态同步值得借鉴，但不能等同于通用 Completion Contract。
- 最大回合、最大预算和压缩边界是显式事件。
- 工具包含并发性、破坏性、权限、结果体积等元数据。
- 子 Agent 上下文隔离；协调者只接收任务结果，不接收全部过程噪声。
- Stop、TaskCompleted 等 hook 可以拒绝不合格完成。

### 不应照搬

- 其核心场景是单用户代码工作区，不直接覆盖企业 IM、OA、跨 Agent 协作。
- 大型通用提示词不能替代 BlockAgent 的宿主状态机。

## 2. Hermes Agent

### 值得借鉴

- 统一 `IterationBudget`；Hermes 的父子预算并非严格共享总额，BlockAgent 需要自行定义预算继承和总额约束。
- 重复工具调用去重，委派次数单独限额。
- 会话恢复时从持久记录恢复 Todo 状态。
- 达到最大迭代后，禁用工具并生成总结，但运行仍可判定为未完成；BlockAgent 不得把该总结误当作成功完成。
- 对空输出、畸形工具参数、Provider 差异、压缩和故障转移有专门恢复路径。

### 不应照搬

- 90 回合默认预算对企业 Agent 成本过高；BlockAgent 应按任务类型配置多维预算。
- 不能把所有恢复逻辑塞进一个超大 conversation loop。

## 3. NanoClaw

### 值得借鉴

- 输入采用 durable inbox/outbox，状态包含 pending、processing、completed、failed。
- 处理记录带尝试次数，可恢复 stale processing，并使用退避重试。
- Provider 输出是结构化事件：init、progress、result、error；错误明确标注 retryable 和 classification。
- Host orchestration 与 Provider/Agent runner 分离。
- Channel 在唤醒 Agent 前完成 mention、路由和过滤，避免只靠提示词约束群聊响应。
- 心跳、当前工具、并发限制和闲置回收由宿主管理。

### 不应照搬

- 队列状态不能直接替代任务执行状态；消息投递完成不等于业务目标完成。

## 4. OpenHuman

### 值得借鉴

- Task board 使用 todo、in_progress、blocked、done，强制单一进行中任务。
- Tool result 有预算，超限后进行 micro-compaction。
- 摘要明确保留 goals、constraints、decisions、facts。
- heartbeat/subconscious 任务拥有独立生命周期和决策日志。
- 每个工具有最大结果尺寸，工具目录在发送 Provider 前去重。
- 通过 stop hook 控制预算/迭代并使用端到端 harness；stop hook 本身不等于领域完成验证。
- planner、critic、researcher、executor、archivist 是可选角色，不污染基础执行循环。

## 5. Claw Code

### 值得借鉴

- 达到迭代上限是明确错误，不是普通 idle。
- Runtime 输出 session trace、prompt cache、hook 和 progress 事件。
- Task packet、lane event、report schema 让委派具备输入输出契约。
- 终端事件使用 fingerprint 去重，并在传输断开后做结果 reconciliation。
- coding 场景使用 green contract 和 verification report；BlockAgent 只借鉴“证据化契约”形态，不直接泛化其领域规则。
- 对测试挂起、命令超时和不确定结果提供恢复配方。

## 6. 机制对照

| 能力 | BlockAgent 当前 | 参考项目共同做法 | 本方案 |
|---|---|---|---|
| 目标 | 可选 `focus.set_goal` | Host/任务系统显式持有 | ObjectiveRecord |
| 计划 | 无 | Todo/Task board | Plan + Step |
| 进度 | 新工具签名 | 状态与任务更新 | ProgressEvidence |
| 完成 | reply/yield | hook + verification | Completion Contract |
| 上限 | 静默 break | 明确错误/强制总结 | budget_exhausted + finalization |
| 重试 | 模型自行决定 | 分类、预算、退避 | Recovery Policy |
| 上下文 | Block 投影 | 压缩、结果预算 | Context Compiler |
| 调试 | turn/context | trace/session/event | Run Trace v1 |
| 恢复 | 部分 wake/进程恢复 | durable queue/checkpoint | Execution checkpoint |

## 7. 收敛判断

五个参考实现虽然技术栈不同，但结论高度一致：可靠 Agent 不是“更自由的循环”，而是“受状态、预算、验证和追踪约束的执行器”。BlockAgent 最适合采用的不是某个项目的完整框架，而是把这些共同机制落在自己已有的 Block Tree 与 Command Chokepoint 之上。
