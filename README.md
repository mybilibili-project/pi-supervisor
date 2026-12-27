# pi-supervisor

> 监控 pi 会话，发现问题就报给监工。**只记账，不动手。**

单机、只管 pi、不组网、不入侵。

## 四条铁律

1. **插件只上报**。不往会话里塞消息、不改请求。
2. **台账服务只记账**。发现问题只写台账，永远不自动处置。
3. **只有监工能下令中止**。用 CLI，一条命令杀一个会话。
4. **台账是易失状态**。全内存、不落盘（重启即清空，见文末「已知缺口」）。

## 场景清单

场景是唯一的一等公民：每个场景声明「怎么触发 / 要什么材料 / 监工能用哪些命令」。
加新场景 = `src/scenarios/` 加一个文件 + 注册表一行。

| 场景 | 触发 | 判定 | 监工可用 |
|---|---|---|---|
| `tool-stuck` 工具卡住 | **事件武装的截止时间**（`tool_execution_start` 挂一个，`tool_execution_end` 取消） | 工具超过 `HUNG_MS`（默认 **5 分钟**）没结束 | `abort` / `keep` |
| `agent-stopped` 它停了 | **事件**（`agent_settled`：模型真停了，控制权交还） | 登记了目标、且它停了 → 把**最后一句**喂给监工 | `continue "指令"` / `done` / `abort` |

没有任何轮询：
- 卡死靠**事件武装的一次性截止时间**（工具开始时挂一个，结束时取消）
- 命令靠**常驻 SSE 连接**往下推（台账服务有令就推，扩展不取）
- 监工的 `watch` 是一次**阻塞等待**，有异常才返回
空闲时一个定时器都没有。

台账记录格式：

```
pi-01a28d3b   tool-stuck    工具 bash 已运行 320s 未结束
pi-01a28d3b   agent-stopped  第 3 它停了，等一句话
```

会话退出时插件会上报 `bye` → 台账标记 `exited`，不会留下"看起来还在跑"的死会话。
重复上报会被去重（同一次卡住 / 同一次停，只记一次）。

## 目标交给监工（/supervise）

目标不常驻模型上下文——它存在**监工台账**里：

```
/supervise [目标]          纳入监管（目标可空，空着让它自己发挥）；它停下来就把最后一句喂给监工
/supervise off            退出监管
```

它一停，监工**直接收到它最后说的那句话**（不用去查、不用 watch）。
它决定：`continue "下一步做什么"`（插件只注入这一句，不重发目标全文）/ `done` / `abort`。

这就是把「模型自己判断完没完」换成「监工判断」——目标不进模型上下文，只在台账里。

## 快速开始

```bash
node src/index.js serve      # 起台账服务（默认 127.0.0.1:7788）
node src/index.js status     # 全部会话
node src/index.js blocked    # 只看有问题的
node src/index.js review pi-01a28d3b   # 给监工看的材料
```

## CLI

| 命令 | 作用 |
|---|---|
| `status` | 全部会话 |
| `blocked` | 只看有问题的 |
| `supervise <name> [目标]` | **登记目标**：这个会话每次停下来，最后一句就喂给你（目标只进台账，不进模型上下文） |
| `watch` | **一直等**到有新问题才返回（一次请求 = 一次等待）；`watch 0` 看现状 |
| `review <name>` | 问题详情 + 可用命令 |
| `abort <name> "原因"` | **中止**：杀进程树；空闲会话则只终止监管 |
| `keep <name> "原因"` | 放过工具卡住 |
| `continue <name> "指令"` | **让模型继续**：只注入这一句（同一句话、且它之后没有新动静 → 409） |
| `done <name>` | 确认目标完成，解除监管 |
| `bind [name]` | **绑监工**：全机只有一个槽位，绑新的顶掉旧的（会话里敲 `/bind`） |
| `unbind` | 解绑，现在没有监工 |
| `supervisor` | 当前监工是谁 |
| `serve` | 起守护进程 |

## 监工

监工是一个普通 pi 会话，用 CLI 当工具：

```bash
pi-supervisor watch            # 1. 挂着等（没异常就一直等，不空转）
pi-supervisor review <name>    # 2. 拿材料（目标 + agent 最后一条消息）
pi-supervisor abort <name>     # 3a. 中止
pi-supervisor keep <name> "原因"   # 3b. 放过
```

提示词见 [docs/overseer-prompt.md](docs/overseer-prompt.md)，协议见 [docs/SUPERVISOR.md](docs/SUPERVISOR.md)。

## pi 扩展

```bash
cp -r plugins/pi/pi-supervisor ~/.pi/agent/extensions/pi-supervisor
```

它做三件事：**上报事件**、**执行 abort**、**执行 continue（注入监工给的一句指令）**。

每个会话都会上报自己的状态（不用配任何东西），但**只有登记了目标的会话才会来问监工**
（`/supervise` 或 `pi-supervisor supervise`）。没登记的会话，插件只是安静地记台账。

认名：`SUPERVISOR_NAME` 优先，没设就用会话 id 派生 `pi-<前8位>`。
`SUPERVISOR_SELF` 指定的监工会话免检（不报、不接命令）。

## 配置

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `SUPERVISOR_HUNG_MS` | `300000` | 工具卡住阈值（5 分钟） |
| `SUPERVISOR_HOST` | `127.0.0.1` | 监听地址（只绑回环） |
| `SUPERVISOR_PORT` | `7788` | 监听端口 |
| `SUPERVISOR_URL` | `http://127.0.0.1:7788` | CLI 和插件连哪 |
| `SUPERVISOR_NAME` | 会话 id 派生 `pi-<前8位>` | 插件用哪个名字上报 |
| `SUPERVISOR_SELF` | 空 | 监工会话的名字或会话文件路径（免检） |
| `SUPERVISOR_WAKE` | 空 | 启动时的初始监工（之后用 `/bind` 换，运行时生效） |

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/report` | 扩展上报（只写台账） |
| GET | `/api/tasks` | 全量台账 |
| GET | `/api/tasks/:name` | 单任务 |
| POST | `/api/tasks/:name/abort` | 中止（杀进程树） |
| POST | `/api/tasks/:name/continue` | 让模型继续，带一句指令 |
| POST | `/api/tasks/:name/done` | 确认目标完成，解除监管 |
| POST | `/api/tasks/:name/judge` | 记 keep（放过工具卡住） |
| GET | `/api/anomalies?wait=&peek=` | 问题长轮询（取走即清；`peek=1` 只看不取） |
| GET | `/api/stream?name=` | **命令通道**：常驻 SSE，有命令就往下推 |
| GET | `/api/commands?name=` | 调试用：手动取一次命令队列（claim-on-return） |
| GET/POST/DELETE | `/api/supervisor` | 监工槽位：全机只有一个，绑新的顶掉旧的 |
| GET | `/healthz` | 健康检查 |

## 测试

**e2e 全部 mock，绝不起真 pi 会话**（不调模型、不写会话文件）。
多 agent 场景用进程内 `mock-pi.js` 驱动，子进程只允许是 node 自己。
`test/no-real-pi.test.js` 会静态扫全目录：谁在测试里起真 pi，测试就红。

```bash
npm test              # 195 个用例
```

## 已知缺口

- **台账不落盘**：台账服务一重启，`objective` / `supervised` 全丢，
  插件重连后静默不再报警（你以为还在监管，其实它已经不吭声了）
- `status` 不显示 `supervised`
- `continue` 没在真机（交互会话）上验证过
