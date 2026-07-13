# BlockAgent Agent 可靠执行能力方案

状态：v4.1 架构收敛稿（实现前）

日期：2026-07-13

范围：BlockAgent 运行时、上下文、任务执行、工具恢复、调试与评测

## 1. 结论

BlockAgent 当前具备可靠的底层积木：Block Tree、统一命令入口、权限引擎、可插拔 BlockApp、上下文分层、Wake 调度和 Web 调试入口。但它仍是一个“被事件唤醒后连续调用工具的反应式循环”，还不是一个能够稳定完成任务的执行系统。

根因不是模型能力不足，也不是只需继续堆提示词，而是运行时缺少五个宿主级概念：

1. 明确的执行目标和来源。
2. 可持久化的计划、步骤和状态机。
3. 与工具调用不同的真实进度判定。
4. 基于证据的完成条件与验证门禁。
5. 可解释、可回放、可归因的运行记录。

推荐在现有 Block Tree 和 Command Chokepoint 之上增加唯一的特殊宿主结构 **Execution Kernel（执行内核）**。它是控制面特权，不是领域能力特权：Block Tree 继续承载全部模型可见上下文，Command Chokepoint 继续约束全部领域副作用；Execution Kernel 只负责 Run/Objective、预算、调用顺序、Observation Receipt、恢复和完成门禁。

## 2. 设计目标

- 简单问答：一次唤醒通常在 1 至 2 个模型回合内直接回答。
- 任务执行：任务必须经历接收、规划、执行、验证、交付的显式生命周期。
- 工具使用：调用工具不等于取得进展；重复读取、无效查询和失败重试必须受控。
- 异常恢复：进程重启、网络中断、Provider 空响应、工具失败后能够恢复或明确阻塞。
- 调试：可从 Web 和 API 回答“Agent 看到了什么、决定了什么、调用了什么、为什么停止”。
- 兼容：不破坏 BlockApp、权限系统、已有 Provider 和 Team 集成。

## 3. 文档索引

1. [现状审计与故障证据](./01-current-state-audit.md)
2. [参考项目调研与可借鉴机制](./02-reference-research.md)
3. [目标产品模型与总体架构](./03-target-architecture.md)
4. [任务执行状态机与上下文策略](./04-execution-and-context.md)
5. [调试协议、Web 工作台与回放](./05-debugging-and-observability.md)
6. [评测体系与实施路线](./06-evaluation-and-roadmap.md)
7. [多 Agent 收敛审查与最终裁决](./07-convergence-review.md)

## 4. 核心架构决定

| 决定 | 结论 |
|---|---|
| Block Tree | 保留，作为模型可见上下文与 BlockApp 投影层 |
| Command Chokepoint | 保留，所有副作用仍通过结构化命令和 PolicyEngine |
| Execution Kernel | 允许唯一特殊宿主控制面；不得内置 IM/OA/Task/File/Git 领域逻辑 |
| 纯文本输出 | 文本永不解释为动作；满足严格条件时可成为 `FinalCandidate`，仍经领域 delivery command 投递 |
| Focus App | 不再承担完整任务执行；作为执行状态的上下文投影视图 |
| 状态权威 | Kernel 持久化执行状态；Organization Node 持有业务任务状态；不依赖模型主动设置 `focus.goal` |
| Plan | 简单问答不创建 Plan；多步骤、等待、外部副作用或需验证时才创建 |
| 进度 | 使用确定性证据向量，不使用模糊加权分数，也不用“是否调用了新参数工具”判断 |
| 完成 | 必须满足 Completion Contract，并产生证据或明确说明无需证据 |
| 执行存储 | 正确性关键的 Execution Journal 与可降级的 Diagnostic Trace 分离 |
| 数据权威 | Organization Node 权威业务任务；Kernel 权威执行 Run，两者版本化映射、不双写同一状态 |
| 调试 | 从“上下文查看器”升级为“运行追踪与诊断系统” |
| 多 Agent | 后置到单 Agent 执行闭环稳定后；子 Agent 通过任务包和结果包隔离上下文 |

## 5. 不做的事情

- 不通过继续扩张全局系统提示词解决状态管理问题。
- 不让 LLM 成为任务状态的唯一数据源。
- 不把聊天消息、任务、定时唤醒统一成没有语义的字符串。
- 不在没有可靠评测基线前引入复杂多 Agent 自组织。
- 不把完整密钥、敏感工具参数和文件内容无条件写入调试日志。
- 不让 Kernel 解释组织、会话、任务、文件或项目领域规则。
- 不把“已接收唤醒”“工作已完成”“结果已送达”合并成一个成功状态。
