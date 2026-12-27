// plugin-pi.test.js —— pi 扩展的沙箱测试。
// 零真 pi、零真 token、零会话文件：假 ExtensionAPI + 真 HTTP 台账服务 + 临时目录。
// 结构照搬 agentlink 的 plugin-agents.test.js（假 pi 记录调用、动态端口、waitFor）。
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { bootDaemon, get, post, waitFor, sleep } from "./helpers/server.js";
import { makeMockPi } from "./helpers/mock-pi.js";

let n = 0;
const load = async () => (await import(`../plugins/pi/pi-supervisor/index.ts?case=${++n}`)).default;

describe("pi 扩展 → 台账服务", () => {
	let d;
	before(async () => {
		d = await bootDaemon();
	});
	after(async () => {
		await d.close();
	});

	test("session_start 把 running 写进台账", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-s1";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		const { json } = await waitFor(
			async () => {
				const r = await get(d.base, "/api/tasks/pi-s1");
				return r.status === 200 ? r : null;
			},
			{ label: "task created" },
		);

		assert.equal(json.state, "running");
		assert.equal(json.agent, "pi");
		assert.equal(json.cwd, "/work/x");
		assert.equal(json.sessionId, "sid-test");
	});

	test("tool_start 记工具，abort 命令能到达并调 ctx.abort()", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-s2";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.fire("tool_execution_start", { toolCallId: "c1", toolName: "bash" });

		await waitFor(
			async () => {
				const r = await get(d.base, "/api/tasks/pi-s2");
				return r.json?.tool?.name === "bash";
			},
			{ label: "tool recorded" },
		);

		await post(d.base, "/api/tasks/pi-s2/abort", {});
		await waitFor(() => fake.aborts.length > 0, { label: "ctx.abort" });
		assert.equal(fake.aborts.length, 1);

		await fake.fire("tool_execution_end", { toolCallId: "c1", toolName: "bash" });
		await waitFor(
			async () => {
				const r = await get(d.base, "/api/tasks/pi-s2");
				return r.json?.tool === null;
			},
			{ label: "tool cleared" },
		);
	});

	test("settled → idle（不判完成也不判偷懒）", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-s3";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.fire("message_end", { message: { role: "assistant", content: "我干完了" } });
		await fake.fire("agent_settled", {});

		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-s3")).json?.state === "idle",
			{ label: "idle" },
		);
		const { json } = await get(d.base, "/api/tasks/pi-s3");
		assert.equal(json.blocker, null);
	});

	test("ui_prompt_start → human 阻塞，end 后恢复 running", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-s5";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.fire("ui_prompt_start", { title: "要删吗", kind: "confirm" });
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-s5")).json?.blocker?.kind === "human",
			{ label: "human" },
		);

		await fake.fire("ui_prompt_end", {});
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-s5")).json?.state === "running",
			{ label: "resumed" },
		);
	});

	test("没有 SUPERVISOR_NAME 时完全不上报", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await sleep(150);
		const { json } = await get(d.base, "/api/tasks");
		assert.ok(!json.tasks.some((t) => t.name === ""), "不该出现空名字任务");
	});
});

describe("把目标交给监工（/supervise）", () => {
	let d;
	before(async () => {
		d = await bootDaemon();
	});
	after(async () => {
		await d.close();
	});

	test("登记目标 → 回合结束上报 → 监工 continue 注入一句指令", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-g1";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.commands.get("supervise").handler("把 operators.ts 的 seen 统一", fake.ctx);

		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-g1")).json?.objective === "把 operators.ts 的 seen 统一",
			{ label: "objective registered" },
		);

		// 回合真正结束：模型停了，控制权交还
		await fake.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "改完了 3 处 seen" }] } });
		await fake.fire("agent_settled");

		const anomaly = await waitFor(
			async () => {
				const r = await get(d.base, "/api/anomalies?wait=0&peek=1");
				return (r.json.anomalies || []).find((a) => a.kind === "agent-stopped") || null;
			},
			{ label: "agent-stopped anomaly" },
		);
		assert.match(anomaly.detail, /停了/);

		// 监工：继续，并给一句具体指令（不是重发目标全文）
		await post(d.base, "/api/tasks/pi-g1/continue", { text: "下一步把剩下 2 处也统一" });
		await waitFor(async () => fake.sent.length > 0, { label: "continue delivered" });
		assert.equal(fake.sent[0].msg.content, "下一步把剩下 2 处也统一");
		assert.equal(fake.sent[0].opts.triggerTurn, true);
	});

	test("/supervise off 解除监管：之后不再上报回合", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-g2";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.commands.get("supervise").handler("目标 A", fake.ctx);
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-g2")).json?.objective === "目标 A",
			{ label: "registered" },
		);

		await fake.commands.get("supervise").handler("off", fake.ctx);
		await waitFor(async () => (await get(d.base, "/api/tasks/pi-g2")).json?.objective === null, {
			label: "released",
		});

		await fake.fire("agent_settled");
		await sleep(120);
		const r = await get(d.base, "/api/anomalies?wait=0&peek=1");
		assert.equal((r.json.anomalies || []).filter((a) => a.name === "pi-g2").length, 0, "解除后不再产生回合异常");
	});
});

describe("目标不注入上下文（核心不变量）", () => {
	let d;
	before(async () => {
		d = await bootDaemon();
	});
	after(async () => {
		await d.close();
	});

	test("/supervise 只登记，不往会话里塞任何东西", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-n1";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.commands.get("supervise").handler("一个很长的终极目标……", fake.ctx);
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-n1")).json?.objective === "一个很长的终极目标……",
			{ label: "registered" },
		);

		assert.equal(fake.sent.length, 0, "登记目标不该往会话里塞消息（目标只在监工台账里）");
	});

	test("continue 不带文本 → 默认“继续。”", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-n2";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.commands.get("supervise").handler("g", fake.ctx);
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-n2")).json?.objective === "g",
			{ label: "registered" },
		);

		await post(d.base, "/api/tasks/pi-n2/continue", { text: "" });
		await waitFor(async () => fake.sent.length > 0, { label: "continue delivered" });
		assert.equal(fake.sent[0].msg.content, "继续。");
	});

	test("监工 done 之后，回合结束不再上报", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-n3";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.commands.get("supervise").handler("g", fake.ctx);
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-n3")).json?.objective === "g",
			{ label: "registered" },
		);

		await post(d.base, "/api/tasks/pi-n3/done", {});
		// 不能去 GET /api/commands 探——那是 claim-on-return，会把命令抢走。
		// 给插件一点时间从 SSE 通道把命令读走。
		await sleep(200);

		await fake.fire("agent_settled");
		await sleep(120);
		const r = await get(d.base, "/api/anomalies?wait=0&peek=1");
		const mine = (r.json.anomalies || []).filter((a) => a.name === "pi-n3");
		assert.equal(mine.length, 0, `done 之后解除监管，不再产生回合异常：${JSON.stringify(mine)}`);
	});
});

describe("插件生命周期", () => {
	let d;
	before(async () => {
		d = await bootDaemon();
	});
	after(async () => {
		await d.close();
	});

	test("session_shutdown 关掉命令通道（abort 不再被取走）", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-l1";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.fire("tool_execution_start", { toolCallId: "c1", toolName: "bash" });
		await waitFor(
			async () => (await get(d.base, "/api/tasks/pi-l1")).json?.tool?.name === "bash",
			{ label: "tool up" },
		);

		await fake.fire("session_shutdown");
		// 服务端要先把连接收掉，之后的命令才会进队列（有连接时是直接推的）
		await waitFor(() => !(d.server.streams.get("pi-l1")?.size ?? 0), { label: "连接已收" });

		await post(d.base, "/api/tasks/pi-l1/abort", {});
		await sleep(150);

		const r = await get(d.base, "/api/commands?name=pi-l1");
		assert.equal(r.json.commands.length, 1, "轮询已停，命令还在队列里");
		assert.equal(fake.aborts.length, 0, "不该再调 abort");

		const t = await get(d.base, "/api/tasks/pi-l1");
		assert.equal(t.json.state, "exited", "会话退出要告诉台账服务，否则台账里全是死会话");
		assert.equal(t.json.tool, null);
	});

	test("message_end 只记 assistant 文本（user 不覆盖）", async () => {
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-l2";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);

		await fake.fire("session_start");
		await fake.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "assistant 说的" }] } });
		await fake.fire("message_end", { message: { role: "user", content: "用户说的" } });
		await fake.fire("agent_settled");

		const t = await waitFor(async () => {
			const r = await get(d.base, "/api/tasks/pi-l2");
			return r.json?.result ? r.json : null;
		}, { label: "settled recorded" });
		assert.equal(t.result, "assistant 说的");
	});
});

describe("叫醒监工（wake）", () => {
	test("wake → 把异常材料注入会话并触发一轮", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-boss";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");

		await waitFor(() => (d.server.streams.get("pi-boss")?.size ?? 0) > 0, { label: "SSE 连上" });
		d.server.send("pi-boss", { action: "wake", text: "问题 #1\n目标: 跑通测试" });

		await waitFor(() => fake.sent.length === 1, { label: "wake 注入" });
		assert.equal(fake.sent[0].opts.triggerTurn, true, "要真的触发一轮，不是只显示");
		assert.match(fake.sent[0].msg.content, /问题 #1/);
		assert.match(fake.sent[0].msg.content, /跑通测试/);

		// 收尾：不关掉 SSE 长连接和服务，测试进程会一直挂着
		await fake.sessionShutdown();
		await d.close();
	});

	test("/bind status 看当前，/bind off 解绑（不再有单独的 /unbind）", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-boss";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");
		await waitFor(async () => (await get(d.base, "/api/tasks/pi-boss")).status === 200, { label: "上报" });

		assert.equal(fake.commands.has("unbind"), false, "只留一条 /bind");
		const def = fake.commands.get("bind");

		await def.handler("", fake.ctx);
		assert.equal((await get(d.base, "/api/supervisor")).json.supervisor, "pi-boss");

		await def.handler("status", fake.ctx);
		assert.match(fake.notices.at(-1), /当前监工：pi-boss/);

		await def.handler("off", fake.ctx);
		assert.equal((await get(d.base, "/api/supervisor")).json.supervisor, "");
		assert.match(fake.notices.at(-1), /已解绑/);

		await fake.sessionShutdown();
		await d.close();
	});
});

describe("绑定监工（/bind）", () => {
	test("/bind 把当前会话绑成监工；再 /bind 一次就顶掉旧的", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-boss";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");

		await waitFor(async () => (await get(d.base, "/api/tasks/pi-boss")).status === 200, { label: "先上报" });

		const def = fake.commands.get("bind");
		assert.ok(def, "插件要注册 /bind");
		await def.handler("", fake.ctx);
		assert.equal((await get(d.base, "/api/supervisor")).json.supervisor, "pi-boss");

		// 换绑：另一个会话把它顶掉，自己收到 unbind
		await post(d.base, "/api/supervisor", { name: "pi-other" });
		await waitFor(() => fake.notices.length >= 2, { label: "收到 unbind 通知" });
		assert.match(fake.notices.at(-1), /监工|解绑|unbind/i);

		await fake.sessionShutdown();
		await d.close();
	});
});

describe("投递：忙时攒着，空下来合并", () => {
	test("忙的时候不塞进上下文，停下后把攒的合成一条", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-w1";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");
		await waitFor(() => (d.server.streams.get("pi-w1")?.size ?? 0) > 0, { label: "SSE 连上" });

		// 忙起来了
		await fake.fire("agent_start");
		d.server.send("pi-w1", { action: "wake", text: "第一条" });
		d.server.send("pi-w1", { action: "wake", text: "第二条" });
		await sleep(150);
		assert.equal(fake.sent.length, 0, "忙的时候一条都不许塞");

		// 停下来 → 两条合成一条
		await fake.fire("agent_settled");
		await waitFor(() => fake.sent.length === 1, { label: "合并投递" });
		assert.match(fake.sent[0].msg.content, /第一条/);
		assert.match(fake.sent[0].msg.content, /第二条/);

		// 投完又变忙，第二条不会紧跟着发出去
		await sleep(100);
		assert.equal(fake.sent.length, 1);

		await fake.sessionShutdown();
		await d.close();
	});

	test("同一个 worker 连停 3 次：只投最新一条（旧的全过期）", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-w3";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");
		await waitFor(() => (d.server.streams.get("pi-w3")?.size ?? 0) > 0, { label: "SSE 连上" });

		await fake.fire("agent_start");
		for (const t of ["第一次停", "第二次停", "第三次停"]) {
			d.server.send("pi-w3", { action: "wake", text: `pi-a 停了：${t}`, from: "pi-a" });
		}
		await sleep(150);
		assert.equal(fake.sent.length, 0, "忙的时候不投");

		await fake.fire("agent_settled");
		await waitFor(() => fake.sent.length === 1, { label: "只投一条" });
		assert.match(fake.sent[0].msg.content, /第三次停/);
		assert.doesNotMatch(fake.sent[0].msg.content, /第一次停/, "旧的全过期，不该一起塞进来");

		await fake.sessionShutdown();
		await d.close();
	});

	test("空闲时立刻投", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-w2";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");
		await waitFor(() => (d.server.streams.get("pi-w2")?.size ?? 0) > 0, { label: "SSE 连上" });

		d.server.send("pi-w2", { action: "wake", text: "马上" });
		await waitFor(() => fake.sent.length === 1, { label: "立刻投递" });
		assert.equal(fake.sent[0].msg.content, "马上");

		await fake.sessionShutdown();
		await d.close();
	});
});

describe("/supervise 的参数", () => {
	test("空参数：纳入监管但没目标，绝不退出（这是之前的坑）", async () => {
		const d = await bootDaemon();
		process.env.SUPERVISOR_URL = d.base;
		process.env.SUPERVISOR_NAME = "pi-sv";
		const plugin = await load();
		const fake = makeMockPi();
		plugin(fake.pi);
		await fake.fire("session_start");
		await waitFor(async () => (await get(d.base, "/api/tasks/pi-sv")).status === 200, { label: "上报" });

		const def = fake.commands.get("supervise");
		await def.handler("把持久化补完", fake.ctx);
		assert.equal((await get(d.base, "/api/tasks/pi-sv")).json.objective, "把持久化补完");

		// 关键：空参数不该退出监管，只是把目标清空（让它自己发挥）
		await def.handler("", fake.ctx);
		const t = (await get(d.base, "/api/tasks/pi-sv")).json;
		assert.equal(t.supervised, true, "空参数不许退出监管");
		assert.equal(t.objective, "", "没给目标");
		assert.match(fake.notices.at(-1), /自己发挥/);

		// 明确写 off 才退出
		await def.handler("off", fake.ctx);
		assert.equal((await get(d.base, "/api/tasks/pi-sv")).json.objective, null);
		assert.match(fake.notices.at(-1), /已退出监管/);

		await fake.sessionShutdown();
		await d.close();
	});
});
