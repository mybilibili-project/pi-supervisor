// server-edge.test.js —— 边界：未知路由、超大 body、未知场景的材料兜底。
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { buildReview } from "../src/supervisor.js";
import { bootDaemon, get, post } from "./helpers/server.js";

describe("HTTP 边界", () => {
	test("未知路由 → 404", async () => {
		const d = await bootDaemon();
		try {
			const r = await get(d.base, "/api/nope");
			assert.equal(r.status, 404);
			assert.equal(r.json.ok, false);
		} finally {
			await d.close();
		}
	});

	test("超大 body → 400，不崩", async () => {
		const d = await bootDaemon();
		try {
			const r = await post(d.base, "/api/report", { name: "pi-a", event: "settled", text: "x".repeat(1_100_000) });
			assert.equal(r.status, 413);
			// 台账服务还活着
			const h = await get(d.base, "/healthz");
			assert.equal(h.status, 200);
		} finally {
			await d.close();
		}
	});

	test("healthz 报告台账里的会话数", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "settled" });
			await post(d.base, "/api/report", { name: "pi-b", event: "settled" });
			const r = await get(d.base, "/healthz");
			assert.equal(r.json.tasks, 2);
		} finally {
			await d.close();
		}
	});
});

describe("review 兜底", () => {
	test("未知场景 kind：仍然给出默认的两条命令，不崩", () => {
		const store = new Store();
		store.upsert("pi-a", { state: "blocked" });
		store.setState("pi-a", "blocked", { kind: "some-future-scenario", detail: "未来场景", since: 0 });
		const text = buildReview(store.get("pi-a"));
		assert.match(text, /some-future-scenario/);
		assert.match(text, /pi-supervisor abort pi-a/);
		assert.match(text, /pi-supervisor keep pi-a/);
		assert.doesNotMatch(text, /continue/, "未知场景不给 continue");
	});

	test("没有 blocker 的会话也能出材料", () => {
		const store = new Store();
		store.upsert("pi-a", { state: "running", cwd: "/w" });
		const text = buildReview(store.get("pi-a"));
		assert.match(text, /状态: running/);
		assert.match(text, /场景: -/);
	});
});

describe("会话退出", () => {
	test("bye 会取消该会话的截止时间（不会对着已退出的会话报卡死）", async () => {
		const d = await bootDaemon({ hungMs: 5000 });
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "tool_start", toolName: "bash", toolCallId: "c1" });
			assert.equal(d.deadlines.size(), 1);
			await post(d.base, "/api/report", { name: "pi-a", event: "bye" });
			assert.equal(d.deadlines.size(), 0);
			assert.equal((await get(d.base, "/api/tasks/pi-a")).json.state, "exited");
		} finally {
			await d.close();
		}
	});
});

describe("问题队列上限", () => {
	test("超过 500 条时丢掉最老的，不无限涨", async () => {
		const d = await bootDaemon();
		try {
			// 直接喂 router，不走 HTTP（500 多次请求太慢）
			d.store.upsert("pi-a", { objective: "g", supervised: true });
			for (let i = 1; i <= 505; i++) {
				d.store.upsert("pi-a", { rounds: i });
				d.router.onEvent(d.store.get("pi-a"), "round");
			}
			const r = await get(d.base, "/api/anomalies?wait=0&peek=1");
			assert.equal(r.json.anomalies.length, 500, "队列上限 500");
			assert.equal(r.json.anomalies.at(-1).seq, 505, "保留最新的");
			assert.equal(r.json.anomalies[0].seq, 6, "丢掉最老的 5 条");
		} finally {
			await d.close();
		}
	});
});

describe("监工登记目标（supervise 端点）", () => {
	test("登记后台账里有目标，judged 清空", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/keep", { reason: "先放过" });

			const r = await post(d.base, "/api/tasks/pi-a/supervise", { objective: "把 x.txt 改成 hello" });
			assert.equal(r.status, 200);
			const t = (await get(d.base, "/api/tasks/pi-a")).json;
			assert.equal(t.objective, "把 x.txt 改成 hello");
			assert.equal(t.judged, null, "换了目标，上一次的处置不该粘着");
		} finally {
			await d.close();
		}
	});

	test("空目标也能纳入监管（让它自己发挥）", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			const r = await post(d.base, "/api/tasks/pi-a/supervise", { objective: "   " });
			assert.equal(r.status, 200);
			const t = (await get(d.base, "/api/tasks/pi-a")).json;
			assert.equal(t.supervised, true);
			assert.equal(t.objective, "");
		} finally {
			await d.close();
		}
	});

	test("会话还没上报过也能先登记（台账重启后是空的）", async () => {
		const d = await bootDaemon();
		try {
			const r = await post(d.base, "/api/tasks/ghost/supervise", { objective: "x" });
			assert.equal(r.status, 200);
			const t = (await get(d.base, "/api/tasks/ghost")).json;
			assert.equal(t.supervised, true);
			assert.equal(t.objective, "x");
		} finally {
			await d.close();
		}
	});

	test("登记目标之后，这个会话的下一个回合就上报异常", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "跑通测试" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 1, text: "改完了" });

			const { json } = await get(d.base, "/api/anomalies?wait=0");
			assert.equal(json.anomalies.length, 1);
			assert.equal(json.anomalies[0].scenario, "agent-stopped");
			assert.match(json.anomalies[0].detail, /停了/);
		} finally {
			await d.close();
		}
	});
});

describe("监管关系的生与死", () => {
	test("supervise → round 报警；done → 再来回合也不再打扰", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "跑通测试" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 1, text: "改完了" });
			assert.equal((await get(d.base, "/api/anomalies?wait=0")).json.anomalies.length, 1);

			await post(d.base, "/api/tasks/pi-a/done", { reason: "收工" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 2, text: "又干了一回合" });

			const { json } = await get(d.base, "/api/anomalies?wait=0");
			assert.equal(json.anomalies.length, 0, "done 之后不该再报回合");
			const t = (await get(d.base, "/api/tasks/pi-a")).json;
			assert.equal(t.objective, "跑通测试", "目标留着当记录");
			assert.equal(t.supervised, false);
		} finally {
			await d.close();
		}
	});

	test("abort → 目标和监管一起解除", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "跑通测试" });
			await post(d.base, "/api/tasks/pi-a/abort", { reason: "跑偏了" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 2, text: "还在干" });

			assert.equal((await get(d.base, "/api/anomalies?wait=0")).json.anomalies.length, 0);
			const t = (await get(d.base, "/api/tasks/pi-a")).json;
			assert.equal(t.objective, null);
			assert.equal(t.supervised, false);
		} finally {
			await d.close();
		}
	});

	test("再登记一次目标 → 监管恢复", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "第一件事" });
			await post(d.base, "/api/tasks/pi-a/done", {});
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "第二件事" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 1, text: "开始第二件事" });

			const { json } = await get(d.base, "/api/anomalies?wait=0");
			assert.equal(json.anomalies.length, 1);
			assert.equal((await get(d.base, "/api/tasks/pi-a")).json.supervised, true);
		} finally {
			await d.close();
		}
	});
});

describe("叫醒监工（wake）", () => {
	test("产生异常 → 直接把最后一句喂给监工会话", async () => {
		const d = await bootDaemon({ wake: "pi-boss" });
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "跑通测试" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 2, text: "改完了" });

			const { json } = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(json.commands.length, 1);
			assert.equal(json.commands[0].action, "wake");
			assert.match(json.commands[0].text, /pi-a 停了/);
			assert.match(json.commands[0].text, /改完了/, "直接把最后一句喂过来");
		} finally {
			await d.close();
		}
	});

	test("没配 wake：什么都不推（只能自己 watch）", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "g" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 1, text: "x" });
			const { json } = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(json.commands.length, 0);
		} finally {
			await d.close();
		}
	});

	test("监工自己的回合异常不会再叫醒自己（不死循环）", async () => {
		const d = await bootDaemon({ wake: "pi-boss" });
		try {
			await post(d.base, "/api/report", { name: "pi-boss", event: "register" });
			await post(d.base, "/api/tasks/pi-boss/supervise", { objective: "自己" });
			await post(d.base, "/api/report", { name: "pi-boss", event: "round", rounds: 1, text: "x" });
			const { json } = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(json.commands.length, 0);
		} finally {
			await d.close();
		}
	});
});

describe("禁止机械重复指令", () => {
	test("同一句话、期间没有新回合 → 409，不推", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "g" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 1, text: "x" });

			const a = await post(d.base, "/api/tasks/pi-a/continue", { text: "做 A" });
			assert.equal(a.status, 200);
			await get(d.base, "/api/commands?name=pi-a"); // 取走

			const b = await post(d.base, "/api/tasks/pi-a/continue", { text: "做 A" });
			assert.equal(b.status, 409);
			assert.match(b.json.error, /重复指令/);
			const { json } = await get(d.base, "/api/commands?name=pi-a");
			assert.equal(json.commands.length, 0, "重复的那条不该被推下去");
		} finally {
			await d.close();
		}
	});

	test("跑完一个新回合之后，同一句话可以再发（真到了下一步）", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "g" });
			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 1, text: "x" });
			await post(d.base, "/api/tasks/pi-a/continue", { text: "做 A" });

			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 2, text: "A 做完了" });
			const c = await post(d.base, "/api/tasks/pi-a/continue", { text: "做 A" });
			assert.equal(c.status, 200, "有新回合就不算重复");
		} finally {
			await d.close();
		}
	});

	test("不同的话永远放行", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "g" });
			await post(d.base, "/api/tasks/pi-a/continue", { text: "做 A" });
			const b = await post(d.base, "/api/tasks/pi-a/continue", { text: "做 B" });
			assert.equal(b.status, 200);
		} finally {
			await d.close();
		}
	});
});

describe("监工槽位：全机只有一个", () => {
	const roundFor = async (base, name) => {
		await post(base, "/api/report", { name, event: "register" });
		await post(base, `/api/tasks/${name}/supervise`, { objective: "g" });
		await post(base, "/api/report", { name, event: "round", rounds: 1, text: "x" });
	};

	test("绑定后异常叫醒它", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/supervisor", { name: "pi-boss" });
			await roundFor(d.base, "pi-a");
			const { json } = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(json.commands.length, 1);
			assert.equal(json.commands[0].action, "wake");
		} finally {
			await d.close();
		}
	});

	test("绑新的顶掉旧的：旧监工收到 unbind，新的收 wake", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/supervisor", { name: "pi-old" });
			const r = await post(d.base, "/api/supervisor", { name: "pi-new" });
			assert.equal(r.json.replaced, "pi-old");

			const un = await get(d.base, "/api/commands?name=pi-old");
			assert.equal(un.json.commands[0].action, "unbind");

			await roundFor(d.base, "pi-a");
			const w = await get(d.base, "/api/commands?name=pi-new");
			assert.equal(w.json.commands[0].action, "wake");
			const none = await get(d.base, "/api/commands?name=pi-old");
			assert.equal(none.json.commands.length, 0, "旧监工不该再收到 wake");
		} finally {
			await d.close();
		}
	});

	test("解绑后没有监工，异常不推给任何人", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/supervisor", { name: "pi-boss" });
			await roundFor(d.base, "pi-a"); // 第 1 回合 → wake
			await get(d.base, "/api/commands?name=pi-boss"); // 取走

			const del = await fetch(d.base + "/api/supervisor", { method: "DELETE" }).then((r) => r.json());
			assert.equal(del.supervisor, "");
			const un = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(un.json.commands[0].action, "unbind", "解绑也要告诉它一声");

			await post(d.base, "/api/report", { name: "pi-a", event: "round", rounds: 2, text: "又一轮" });
			const { json } = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(json.commands.length, 0, "没有监工了，谁也不该被叫醒");
		} finally {
			await d.close();
		}
	});

	test("GET 显示当前监工；空名 → 400", async () => {
		const d = await bootDaemon();
		try {
			assert.equal((await get(d.base, "/api/supervisor")).json.supervisor, "");
			await post(d.base, "/api/supervisor", { name: "pi-boss" });
			assert.equal((await get(d.base, "/api/supervisor")).json.supervisor, "pi-boss");
			const bad = await post(d.base, "/api/supervisor", { name: "  " });
			assert.equal(bad.status, 400);
		} finally {
			await d.close();
		}
	});

	test("监工自己的回合异常不会叫醒自己", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/supervisor", { name: "pi-boss" });
			await roundFor(d.base, "pi-boss");
			const { json } = await get(d.base, "/api/commands?name=pi-boss");
			assert.equal(json.commands.length, 0);
		} finally {
			await d.close();
		}
	});
});

describe("supervise off = 解除监管", () => {
	test("目标写 off：supervised 置 false，目标清空", async () => {
		const d = await bootDaemon();
		try {
			await post(d.base, "/api/report", { name: "pi-a", event: "register" });
			await post(d.base, "/api/tasks/pi-a/supervise", { objective: "做点事" });
			assert.equal((await get(d.base, "/api/tasks/pi-a")).json.supervised, true);

			const r = await post(d.base, "/api/tasks/pi-a/supervise", { objective: "off" });
			assert.equal(r.json.released, true);
			const t = (await get(d.base, "/api/tasks/pi-a")).json;
			assert.equal(t.supervised, false);
			assert.equal(t.objective, "");
		} finally {
			await d.close();
		}
	});
});
