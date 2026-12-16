# 会话双开关 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** 固定两个禁用选项，首发锁定。

**Architecture:** Host 持有按会话保存的策略，工具箱和可选官方适配器只读同一策略。客户端写入需等待确认。

**Tech Stack:** DSH 0.3.0-rc.3、ESM、Node assert。

**Spec:** ../specs/2026-12-16-session-switches-design.md

## Global Constraints

两个字段 `disableOpenViking`、`disableWebTools` 均为布尔值。只改工具箱仓库，不操作 Git 写入和运行配置。每项先用 node 运行相应测试确认缺失行为，再实现并重跑。

### Task 1: 会话策略及工具限制
- [ ] `test/session.test.mjs` 覆盖 `assert.throws(() => policies.set(id, flags))`（锁定后）、恢复、继承、延迟注册、混合分组。
- [ ] `lib/session-policy.js` 实现同步 `createPolicies(ctx)`，提供 `get(id)`、`set(id,flags)`、`lock(id)`、`attach(agent,source)`；`lib/tool-groups.js` 消费策略并限制执行。
- [ ] `node test/session.test.mjs` 验证四种组合。

### Task 2: 客户端与 Host
- [ ] `test/switches.test.mjs` 验证保存失败与锁定，`assert.equal(result.locked,true)`。
- [ ] `client.js` 注册 hero 选项，`index.js` 注册独立 Remote 读写策略，在首发前锁定。
- [ ] `node test/switches.test.mjs` 检查交互状态，UI 留人工验收。

### Task 3: 记忆联动
- [ ] `test/memory.test.mjs` 断言 `assert.deepEqual(disabledCalls,[])`，同时验证普通首轮只初始化一次。
- [ ] `lib/memory.js` 复用官方入口，按锁定结果分发事件，在 `index.js` 接入；默认不开启接管。
- [ ] `node test/memory.test.mjs` 验证恢复、销毁、压缩与并行会话；更新 README.md 和 package.json 后执行 `npm test`。
