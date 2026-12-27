# 设计：pi-supervisor

> 只有两个东西，别混：**监工** = 你的 pi 会话；**台账服务** = 一个哑进程（只记账、只转达）。

---

## 1. 两个东西

| | 是什么 | 会判断吗 | 有记忆吗 |
|---|---|---|---|
| **监工** | 一个 pi 会话（`pi --tools bash`） | 会 | 在会话里 |
| **台账服务** | `node src/index.js serve`，绑 `127.0.0.1:7788` | 不会（零 LLM 调用） | 内存台账 |

监工的"面板"就是它自己的对话：`watch` 把异常连同材料打出来，监工在会话里看、在会话里下令。

## 2. 边界：只做本机

纯 `name`，不出本机；只绑回环所以没有鉴权；无 relay、无跨机地址、无集群密钥、无在线心跳。

## 3. 不做的事

| 不做 | 理由 |
|---|---|
| 判断"继续还是杀" | 判断权只在监工，台账服务没有执行权 |
| 轮询 | 卡死靠事件武装的一次性截止时间；命令靠 SSE 推 |
| 读会话文件 | 单写者原则；给监工的材料里连 `sessionFile` 都不放 |
| 面板 | 监工自己的对话就是面板，再做个 UI 只是把台账渲染第二遍 |
| 组网 / 心跳 / 未读集 | 制造假在线状态 |
| 靠模型自述判断卡死 | 卡在 `await` 里时它只会回"我在干活" |

## 4. 架构：事件上行，命令下行

```
插件 ──POST /api/report──▶ 台账 ──异常队列──▶ 监工（watch 阻塞等）
插件 ◀──SSE /api/stream── 命令信箱 ◀──CLI── 监工
```

- **上行**：`tool_start` / `tool_end` / `round` / `bye`…，插件推，不花 token
- **下行**：`continue` / `abort` / `done`，常驻 SSE 推送（连上时补发排队命令）
- **监工侧**：`watch` 一次请求 = 一次等待，有异常才返回；不空转

## 5. 场景表

**场景是唯一的一等公民。** 加场景 = `src/scenarios/` 加一个文件 + 注册表一行，不动 router / server / CLI。

```js
export default {
  id, label, trigger: "event" | "deadline",
  on, requires, subject, detail, review, decisions
}
```

| 场景 | trigger | 触发点 | 材料 | 监工可用 |
|---|---|---|---|---|
| `tool-stuck` | deadline | `tool_execution_start` 武装，`tool_execution_end` 取消 | 工具名 / 已运行 / 历史 | `abort` / `keep` |
| `agent-stopped` | event | `round`（插件在 `agent_settled` 时上报） | 目标 + agent 最后一条消息 | `continue "…"` / `done` / `abort` |

## 6. 两个粒度（别混）

| 单位 | 边界 | 需要人吗 |
|---|---|---|
| 内部轮 turn | 一次 API 请求 + 它引发的全部工具调用 | ❌ |
| **它停了** | `agent_settled`（模型真停，`isIdle === true`） | 一次 prompt 之后可能跑几十个内部轮才停 |

下一轮的唯一条件是 `hasMoreToolCalls`（模型还想调工具），跟人无关
（`packages/agent/src/agent-loop.ts:189-296`）。
真正停下在 `packages/coding-agent/src/core/agent-session.ts:2062-2080`：
重试 / 压缩 / 队列 / 扩展 continue 全部耗尽后才 `agent_settled`。

## 7. 目标在台账里，不在模型上下文里

```bash
pi-supervisor supervise <name> "目标"     # 监工这边登记
/supervise <目标>                        # 或在被监管会话里敲
```

模型侧**零常驻、零重放**：不写系统提示，不每段重发。
监工只看「目标 + agent 最后一条消息」决定：

| 决定 | 动作 |
|---|---|
| `continue "下一步做什么"` | 插件**只注入这一句**（`sendMessage({triggerTurn:true})`） |
| `done` | 确认完成，解除监管 |
| `abort` | 在跑就 `ctx.abort()` 杀进程树；空闲就只终止监管 |

## 8. 截止时间：事件武装，不轮询

```js
tool_execution_start → deadlines.arm(name)     // setTimeout(HUNG_MS = 5m)
tool_execution_end   → deadlines.disarm(name)  // clearTimeout
到点 → router.onDeadline(name) → 记账 + 发异常
```

卡死本质上只能靠时钟判（**没有事件本身就是信号**），
但时钟只存在于"有工具在飞"的那段时间里。空闲时零定时器。

## 9. 去重键

`lastAnomalyKey = "<场景>:<主体>"`（主体 = 工具调用 id，或"停"的序号）。
放在**独立字段**里，不放 `blocker`——blocker 会被 `settled` / `tool_end` 清掉，
但同一回合的重复上报仍必须吞掉。
`register` / `release` / `bye` 重置；`tool_end` 清掉 `tool-stuck:` 前缀的键。

## 10. 监管关系（supervised）

`objective` 是**记录**，`supervised` 才是**还要不要打扰监工**：

| 动作 | objective | supervised |
|---|---|---|
| `supervise` / `/supervise` | 设为目标 | `true` |
| `done` | 保留 | `false` |
| `abort` | 清空 | `false` |
| 会话退出 `bye` | 保留 | `false` |

`agent-stopped.requires = objective && supervised !== false`。
**插件不替台账判断"这回合值不值得看"**：每回合都上报，要不要报警由台账决定——
否则监工在 CLI 侧登记的目标插件根本不知道（两条真相源）。

## 11. 会话退出

插件在 `session_shutdown` 上报 `bye` → `state="exited"`、`supervised=false`，并取消该会话的截止时间。
不这么做，台账服务跑一天后台账里全是已关闭的会话，监工对着死会话下令。
目标保留当记录（这一轮干完的是什么）。

## 12. 监工槽位：全机只有一个

监工不是配置项，是一个**运行时槽位**：

| 操作 | 结果 |
|---|---|
| `POST /api/supervisor {name}`（会话里 `/bind`） | 这个会话成为监工；旧的顶掉，旧的收到 `unbind` |
| `DELETE /api/supervisor`（`/bind off`） | 槽位清空，异常不再叫醒任何人 |
| `GET /api/supervisor` | 当前监工是谁 |

投递规则（抄 agentlink 的做法，但只在本机用）：

- **忙的时候攒着**：`agent_start` → 忙，`agent_settled` → 空。忙时收到的指令进插件内存
  `hold`，**不塞进 followUp 队列**（会打乱上下文顺序）
- **空下来合并投**：一次 `settled` 把攒的全部合成一条喂进去
- 投出去立刻算忙，避免同一 tick 连发

**永远只有一个。** 两个监工同时收 wake 会出现"同一回合被下两条不同指令"，
那是设计要避免的事故，所以用槽位而不是集合。
`SUPERVISOR_WAKE` 只是启动时的初始值，绑定/换绑不用重启。

## 12.1 叫醒监工（wake）

配 `SUPERVISOR_WAKE=<监工名>`，一产生异常就 `commands.push(wake, {action:"wake", text: 材料})`，
插件收到 `wake` → `sendMessage({triggerTurn:true})` 把材料注入会话 → 监工 agent 被叫醒。

为什么必须有：命令只能推到**被监管会话**，监工这边是"主动去拉"。监工的回合一旦结束，
就没人去 `watch` —— 回调永远回不到它手上，只能拿脚本顶班（而脚本只会机械重复）。

## 12.2 硬拦机械重复

`continue` 的同一句话、且 `prev.rounds === task.rounds`（发完之后一个回合都没跑完）→ 409，不推。
机械空转不是"监工懒"，是平台该拦住的事。

## 13. 命令通道

| 命令 | 插件动作 |
|---|---|
| `continue` | `sendMessage({triggerTurn:true, deliverAs:"followUp"})`，只一句 |
| `abort` | `ctx.abort()`（stale ctx 时静默忽略） |
| `done` | 清本地目标，不再上报 |

- 常驻 SSE，**不轮询**；连上时先把排队命令补发（离线期间的令不丢）
- 断线退避重连 1s → 2s → … → 30s，连上即重置
- 未做：跨 agent 派活

## 14. 测试

`npm test` —— 182 个用例，5 秒左右，`src/` 全部 100% 行（CLI 98.6%）。

**e2e 全部 mock，绝不起真 pi 会话**（不调模型、不写会话文件）：

| helper | 作用 |
|---|---|
| `test/helpers/mock-pi.js` | 进程内假 pi，按真实事件顺序驱动插件 |
| `test/helpers/mock-supervisor.js` | 假监工，直接调 CLI 的决策 |
| `test/helpers/server.js` | 临时 daemon（绑端口 `0`），用例结束掐掉 SSE 长连接 |

子进程只允许 `process.execPath`（我们自己的 CLI / daemon）；
`test/no-real-pi.test.js` 静态扫全目录兜底：谁在测试里起真 pi，测试就红。

## 15. 文件职责

| 文件 | 职责 |
|---|---|
| `src/scenarios/*.js` | 场景表 |
| `src/deadline.js` | 事件武装的一次性截止时间 |
| `src/store.js` | 台账，纯内存 |
| `src/ingest.js` | 上报 → 台账（register / round / bye / release） |
| `src/router.js` | 按场景表判定，写回台账 |
| `src/server.js` | HTTP API + SSE 命令通道 |
| `src/commands.js` | 命令信箱（队列 + 推送订阅） |
| `src/supervisor.js` | 给监工的材料（纯渲染） |
| `src/render.js` | 表格 / 时长（纯函数） |
| `src/config.js` | 环境变量 + 钳制 |
| `src/index.js` | CLI |
| `plugins/pi/pi-supervisor/index.ts` | pi 扩展：上报 / `/supervise` / 执行命令 |

```
pi-supervisor serve | status | blocked | watch [秒]
               supervise <name> "目标" | review <name>
               continue <name> "指令" | done <name>
               abort <name> "原因" | keep <name> "原因"
```

## 16. 已知缺口

- **台账不落盘**：台账服务一重启，`objective` / `supervised` 全丢，
  插件重连后静默不再报警——你以为还在监管，其实已经不吭声了
- `status` 不显示 `supervised`
- `continue` 没在真机（交互会话）上验证过
