// sse-protocol.test.js —— 命令通道的协议层：半包 / 坏帧 / 注释 / 多帧同块 / 断线重连。
//
// 抄 agentlink 的做法：协议层单独测，不靠端到端碰运气。
// SSE 一帧可能被 TCP 拆成两次 read，也可能一次 read 里挤进好几帧——解析器必须两边都扛得住。
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeMockPi } from "./helpers/mock-pi.js";
import { waitFor, sleep } from "./helpers/server.js";

let seq = 0;

/** 起一个假的台账服务，只实现 /api/stream：由测试脚本决定往连接里写什么 */
async function fakeSse(script) {
	const hits = [];
	const server = http.createServer((req, res) => {
		// 只对 /api/stream 走 SSE；其它（/api/report 等）正常回 JSON，否则插件会一直等
		if (!String(req.url).startsWith("/api/stream")) {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			});
			return;
		}
		hits.push(req.url);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(": connected\n\n");
		void script(res, req);
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return {
		base: `http://127.0.0.1:${server.address().port}`,
		hits,
		close: () => {
			server.closeAllConnections?.();
			return new Promise((r) => server.close(r));
		},
	};
}

async function loadPlugin(base, name) {
	process.env.SUPERVISOR_URL = base;
	process.env.SUPERVISOR_NAME = name;
	const mod = await import(`../plugins/pi/pi-supervisor/index.ts?sse=${++seq}`);
	return mod.default;
}

describe("SSE 协议层", () => {
	test("一帧被拆成两次 read：照样拼起来投递", async () => {
		const sse = await fakeSse(async (res) => {
			res.write('data: {"comm');
			await sleep(30);
			res.write('ands":[{"action":"wake","text":"拆开的帧"}]}\n\n');
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s1");
			const fake = makeMockPi();
			plugin(fake.pi);
			await fake.fire("session_start");

			await waitFor(() => fake.sent.length === 1, { label: "半包也能投递" });
			assert.equal(fake.sent[0].msg.content, "拆开的帧");
			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});

	test("坏 JSON / 注释行 / 空帧：忽略，不影响后面的帧", async () => {
		const sse = await fakeSse(async (res) => {
			res.write("data: 这不是 JSON\n\n");
			res.write(": 心跳注释\n\n");
			res.write("\n\n");
			res.write('data: {"commands":[]}\n\n');
			res.write('data: {"commands":[{"action":"wake","text":"好的"}]}\n\n');
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s2");
			const fake = makeMockPi();
			plugin(fake.pi);
			await fake.fire("session_start");

			await waitFor(() => fake.sent.length === 1, { label: "坏帧之后的正常帧" });
			assert.equal(fake.sent[0].msg.content, "好的");
			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});

	test("一次 read 里挤进两帧：第一条立刻投，第二条攒到停下再投", async () => {
		const sse = await fakeSse(async (res) => {
			res.write('data: {"commands":[{"action":"wake","text":"第一"}]}\n\n');
			res.write('data: {"commands":[{"action":"wake","text":"第二"}]}\n\n');
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s3");
			const fake = makeMockPi();
			plugin(fake.pi);
			await fake.fire("session_start");

			await waitFor(() => fake.sent.length === 1, { label: "第一条" });
			assert.equal(fake.sent[0].msg.content, "第一");
			await sleep(100);
			assert.equal(fake.sent.length, 1, "第二条不许紧跟");

			await fake.fire("agent_start");
			await fake.fire("agent_settled");
			await waitFor(() => fake.sent.length === 2, { label: "第二条" });
			assert.equal(fake.sent[1].msg.content, "第二");
			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});

	test("注入正文干净：只有监工给的那句话，不带 wake / seq / 场景名", async () => {
		const sse = await fakeSse(async (res) => {
			res.write('data: {"commands":[{"action":"wake","text":"pi-a 停了，最后一句：\\n做完了"}]}\n\n');
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s4");
			const fake = makeMockPi();
			plugin(fake.pi);
			await fake.fire("session_start");

			await waitFor(() => fake.sent.length === 1, { label: "投递" });
			const text = fake.sent[0].msg.content;
			assert.equal(text, "pi-a 停了，最后一句：\n做完了", "原样，一个字都不加");
			assert.doesNotMatch(text, /wake|seq=|scenario|agent-stopped/);
			assert.equal(fake.sent[0].msg.customType, "supervisor");
			assert.equal(fake.sent[0].opts.triggerTurn, true);
			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});

	test("连接被掐断：自己重连回来，之后的帧照样投", async () => {
		let round = 0;
		const sse = await fakeSse(async (res) => {
			round += 1;
			if (round === 1) {
				res.write('data: {"commands":[{"action":"wake","text":"断线前"}]}\n\n');
				await sleep(30);
				res.destroy(); // 掐断
				return;
			}
			res.write('data: {"commands":[{"action":"wake","text":"重连后"}]}\n\n');
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s5");
			const fake = makeMockPi();
			plugin(fake.pi);
			await fake.fire("session_start");

			await waitFor(() => fake.sent.length === 1, { label: "断线前那条" });
			assert.equal(fake.sent[0].msg.content, "断线前");

			// 退避 1s 后重连（插件里 RETRY_MIN_MS）
			await waitFor(() => sse.hits.length >= 2, { timeoutMs: 5000, label: "重连" });
			await fake.fire("agent_start");
			await fake.fire("agent_settled");
			await waitFor(() => fake.sent.length === 2, { timeoutMs: 5000, label: "重连后收到" });
			assert.equal(fake.sent[1].msg.content, "重连后");
			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});
});

describe("空闲时不重发（和长轮询的差别）", () => {
	test("空闲 1.2 秒：只连了 1 次，没有任何重复请求", async () => {
		const sse = await fakeSse(async () => {
			/* 什么都不写：模拟一直没消息 */
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s6");
			const fake = makeMockPi();
			plugin(fake.pi);
			await fake.fire("session_start");
			await waitFor(() => sse.hits.length >= 1, { label: "连上" });
			await sleep(1200);
			assert.equal(sse.hits.length, 1, "常驻连接：空闲时不该再有请求（长轮询每 30s 会重连一次）");
			assert.equal(fake.sent.length, 0);
			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});
});

describe("reload（shutdown 后又 start）", () => {
	test("同一个插件实例：session_start 必须把通道重新连上", async () => {
		const sse = await fakeSse(async () => {
			/* 只保持连接，不写东西 */
		});
		try {
			const plugin = await loadPlugin(sse.base, "pi-s7");
			const fake = makeMockPi();
			plugin(fake.pi);

			await fake.fire("session_start");
			await waitFor(() => sse.hits.length >= 1, { label: "第一次连上" });

			// reload：先 shutdown 再 start（实例可能被复用）
			await fake.fire("session_shutdown");
			await fake.fire("session_start");
			await waitFor(() => sse.hits.length >= 2, { timeoutMs: 5000, label: "reload 后重新连上" });

			await fake.sessionShutdown();
		} finally {
			await sse.close();
		}
	});
});
