# 多 Agent 收敛审查与最终裁决

日期：2026-07-13

参与视角：BlockAgent 原生架构、Agent Runtime/参考实现、企业产品与验证架构

方法：三方独立审查，交换结论交叉质疑，最终由主审裁决

## 1. 总体结论

v4 的问题判断和总体方向正确，但初稿没有完全收敛。经两轮互评和用户确认“内核可以是特殊结构”后，v4.1 已在架构层收敛，可以进入实现计划阶段。

收敛不表示所有功能都应一次实现，而是以下根本问题已有唯一结论：执行权威在哪里、Kernel 与 BlockApp 如何分工、正确性日志和调试日志如何分层、普通文本如何安全交付、企业任务与 Run 如何划分权威。

## 2. 三方共同认可

1. BlockAgent 当前是可靠的 wake/tool loop，不是可靠任务执行器。
2. Objective、预算、停止原因、Observation Receipt、checkpoint 和完成门禁必须由宿主持有。
3. Execution Kernel 可以是唯一特殊宿主结构，但只能拥有控制面特权。
4. IM/OA/Task/File/Git、组织权限解释和业务验证仍属于 BlockApp/企业服务。
5. Execution Journal 与 Diagnostic Trace 必须分离。
6. 简单问答需要 Objective 和隐式 Completion Contract，但不需要 Plan。
7. Progress 使用确定性证据向量，不使用模糊分数或 LLM 自评。
8. Run、Trigger delivery 和结果 delivery 是不同状态。
9. 多 Agent、复杂 Replay 和全量 Context 优化不是第一版前置条件。

## 3. 关键分歧与裁决

### 3.1 特殊 Kernel 是否违背 BlockAgent

**裁决：接受，并升级架构版本。**

v3.1 的“所有能力都是 BlockApp、没有特殊内核模块”不再是绝对原则，修订为：

> 不允许特权领域能力模块；允许一个职责封闭、不可扩张领域语义的宿主执行控制面。模型发起的领域状态变更、Block Tree 变更和外部副作用仍通过结构化命令与 PolicyEngine。

Kernel 不开放第三方插件，不解释 Task/IM/File 业务字段，不直接投递消息，不直接修改领域状态。

### 3.2 普通文本是否继续一律拒绝

**裁决：普通文本可成为 FinalCandidate，但不是命令。**

安全链路固定为：

```text
Provider raw text
  -> FinalCandidate（无权限数据）
  -> Kernel terminal validation
  -> messages.deliver_final / 等价领域命令
  -> Operations
  -> PolicyEngine(invoker='kernel', narrow scope)
  -> Channel BlockApp outbox
```

Kernel 不把文本解析成动作，不伪造 agent command，不允许模型指定发送身份或任意收件人。未决副作用、权限拒绝、通道失效或投递失败均不得产生 completed。

### 3.3 Trace 是否参与执行正确性

**裁决：不参与。**

- Execution Journal：同步、权威、可恢复，持有 receipt、checkpoint 和终态。
- Diagnostic Trace：异步诊断投影，可降采样和重建，失败不阻断执行。

### 3.4 Task 与 Kernel 是否双权威

**裁决：分域权威，不双写。**

- Organization Node：业务任务、负责人、截止时间、依赖和业务状态的权威。
- Execution Kernel：Objective、Run、Step、预算、恢复和执行终态的权威。
- Objective canonical key：`authority + organization_id + object_type + object_id`；`source_version` 只用于陈旧输入拒绝与 evidence 绑定，不能制造第二个 Objective。
- 旧 Task Service/task_proxy：迁移期只读兼容，不能继续作为新任务写权威。

## 4. Kernel 封闭边界

### 必须进入 Kernel

- Trigger 去重、Run/Objective ID、状态转换和恢复游标。
- 接收领域适配器提交的版本化 Objective Admission；Kernel 不解析领域 Trigger，admission 与 Objective 创建是一个原子 Journal 事件。
- 多维预算、deadline、stop reason 和失败 finalization。
- call ID、attempt、idempotency、lease/fencing 和 uncertain reconciliation。
- command -> Observation Receipt -> next turn 提交屏障。
- Provider 完整输出先持久化，Kernel 再逐条授权 managed command；外部命令必须支持稳定幂等键和结果协调。
- Completion Contract 的机械门禁。
- checkpoint、stale-run 回收和 Journal。
- 领域无关的 progress evidence 判重。

### 必须留在领域层

- IM mention、会话成员、回复目标和群聊静默规则。
- Task/OA/Project 状态迁移和任务与 Objective 的映射模板。
- 文件、Git、代码产物和领域验证器。
- 组织角色解释、当前权限检查和资源范围。
- 多 Agent 选人、分工、转授权和结果业务解释。
- 各 BlockApp 的上下文投影与领域相关性声明。

## 5. 第一版收敛范围

仅交付：

- 单 Agent、单 Objective。
- IM 简单问答与 Organization Node 权威任务。
- 隐式单步和可选 Plan。
- Journal、Receipt、预算、停止语义、重启恢复。
- deadline、fencing/uncertain、terminal 顺序。
- FinalCandidate 经窄权限 delivery command。
- 只读 runs/turns/commands/context Debug API。

不包含：自由多 Agent 编排、完整 Replay、通用 LLM Progress Evaluator、跨所有 BlockApp 的智能上下文选择、旧 Task 双写。

## 6. 架构验收门槛

1. 同一业务任务经任务事件、IM 引用和定时扫描到达时只产生一个 Objective。
2. Trigger accepted、Run terminal 和 Delivery Receipt 在 API/UI 中严格分离。
3. terminal command 后的剩余工具绝不执行。
4. 工具超时后，迟到本地提交被 fencing；不可 fencing 的副作用进入 uncertain 并 reconciliation。
5. 在每个状态点强杀重启后保持同一 run_id，不重复外部副作用。
6. 执行中撤销授权，下一副作用被拒绝并进入可解释 blocked。
7. FinalCandidate 在有未决副作用、无唯一通道或 delivery 失败时不产生 completed。
8. 删除或暂停 Diagnostic Trace 不影响执行与恢复。
9. 普通用户无需理解 Wake/Run/Call ID，也能看到为何运行、做到哪、为何停止和谁需处理。
10. 所有 UI 验收动作都有对应 API 契约测试。

## 7. 最终判断

**架构已收敛，初稿实现范围已按本裁决缩小。** 下一步应先写版本化 Kernel、Journal 和 Command Invocation 契约及逐阶段开发计划，再开始代码实现；不得从完整 Web Debugger、多 Agent 或智能 Context Compiler 开始。

## 8. 实施前架构评审

2026-07-13 对 `08-execution-kernel-architecture.md` 与 `09-implementation-plan.md` 进行了三轮互相独立的架构、可靠性和测试可执行性评审。首轮发现副作用边界、协调、admission、delivery 和 evidence 绑定等阻断问题；修订后又收紧 managed command、取消竞态、幂等保留和 Journal fail-stop 语义。

最终三方均返回：无未解决 Critical/Important，`APPROVE`。实施必须继续遵守逐任务 TDD、独立代码评审和最终 crash matrix 门禁。
