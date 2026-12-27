#!/usr/bin/env node
import { Store } from "./store.js";
import { createRouter } from "./router.js";
import { createServer } from "./server.js";
import { CommandQueue } from "./commands.js";
import { buildReview } from "./supervisor.js";
import { HOST, PORT, HUNG_MS, SELF_URL, WAKE, clampWait } from "./config.js";
import { createDeadlines } from "./deadline.js";
import { fmtDur, renderTable } from "./render.js";

const BASE = SELF_URL.replace(/\/+$/, "");

function printTable(tasks) {
	for (const line of renderTable(tasks)) console.log(line);
}

// 台账在内存里，CLI 自己读不到——所有查询都走台账服务 HTTP。
async function apiGet(p) {
	let res;
	try {
		res = await fetch(BASE + p);
	} catch (e) {
		console.error(`台账服务没起（${BASE}）：${e?.message || e}`);
		process.exit(2);
	}
	const body = await res.json().catch(() => ({}));
	if (!res.ok) {
		console.error(body?.error || `HTTP ${res.status}`);
		process.exit(1);
	}
	return body;
}

async function apiDelete(p) {
	let res;
	try {
		res = await fetch(BASE + p, { method: "DELETE" });
	} catch (e) {
		console.error(`台账服务没起（${BASE}）：${e?.message || e}`);
		process.exit(2);
	}
	const body = await res.json().catch(() => ({}));
	if (!res.ok) {
		console.error(body?.error || `HTTP ${res.status}`);
		process.exit(1);
	}
	return body;
}

async function apiPost(p, payload) {
	let res;
	try {
		res = await fetch(BASE + p, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload ?? {}),
		});
	} catch (e) {
		console.error(`台账服务没起（${BASE}）：${e?.message || e}`);
		process.exit(2);
	}
	const body = await res.json().catch(() => ({}));
	if (!res.ok) {
		console.error(body?.error || `HTTP ${res.status}`);
		process.exit(1);
	}
	return body;
}

async function serve() {
	const store = new Store();
	const queue = new CommandQueue();
	const router = createRouter(store);
	// 卡死靠事件武装的截止时间判，不轮询：工具开始时挂一个，结束时取消。
	const deadlines = createDeadlines({ ms: HUNG_MS, onFire: (name) => router.onDeadline(name) });
	const server = createServer({ store, commands: queue, router, deadlines, wake: WAKE });

	await new Promise((resolve) => server.listen(PORT, HOST, resolve));
	console.log(`pi-supervisor 监听 http://${HOST}:${PORT}`);
	console.log(`台账：纯内存，不落盘  工具卡住阈值=${fmtDur(HUNG_MS)}（事件武装，不轮询）`);
	console.log("只记账，不动手。杀不杀、继不继续，由监工用 CLI 决定。");

	const shutdown = () => {
		deadlines.clear();
		server.close(() => process.exit(0));
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

const [cmd = "status", ...args] = process.argv.slice(2);

if (cmd === "serve") {
	await serve();
} else if (cmd === "status") {
	printTable((await apiGet("/api/tasks")).tasks || []);
} else if (cmd === "blocked") {
	const tasks = ((await apiGet("/api/tasks")).tasks || []).filter((t) => t.state === "blocked");
	printTable(tasks);
} else if (cmd === "review") {
	const name = args[0];
	if (!name) {
		console.error("用法: pi-supervisor review <name>");
		process.exit(1);
	}
	console.log(buildReview(await apiGet(`/api/tasks/${encodeURIComponent(name)}`)));
} else if (cmd === "supervise") {
	// 登记目标：不用去被监管会话里敲 /supervise
	const name = args[0];
	const objective = args.slice(1).join(" ").trim();
	if (!name) usage('supervise <name> [目标]');
	await apiPost(`/api/tasks/${encodeURIComponent(name)}/supervise`, { objective });
	console.log(objective ? `${name} 已纳入监管：${objective}` : `${name} 已纳入监管（没给目标，它自己发挥）`);
} else if (cmd === "bind") {
	// 全机只有一个监工槽位：绑新的顶掉旧的
	const name = (args[0] || process.env.SUPERVISOR_NAME || "").trim();
	if (!name) {
		console.error('用法: pi-supervisor bind <name>（或在会话里敲 /bind）');
		process.exit(1);
	}
	const r = await apiPost("/api/supervisor", { name });
	console.log(r.replaced ? `${r.supervisor} 成为监工（顶掉了 ${r.replaced}）` : `${r.supervisor} 成为监工`);
} else if (cmd === "unbind") {
	const r = await apiDelete("/api/supervisor");
	console.log(r.supervisor ? `已解绑，但 ${r.supervisor} 仍在…` : "已解绑，现在没有监工");
} else if (cmd === "supervisor") {
	const r = await apiGet("/api/supervisor");
	console.log(r.supervisor || "(没有监工)");
} else if (cmd === "abort") {
	const [name, ...rest] = args;
	if (!name) {
		console.error('用法: pi-supervisor abort <name> "原因"');
		process.exit(1);
	}
	console.log(JSON.stringify(await apiPost(`/api/tasks/${encodeURIComponent(name)}/abort`, { reason: rest.join(" ") })));
} else if (cmd === "continue") {
	const [name, ...rest] = args;
	if (!name) {
		console.error(`用法: pi-supervisor continue <name> "下一步做什么"`);
		process.exit(1);
	}
	console.log(JSON.stringify(await apiPost(`/api/tasks/${encodeURIComponent(name)}/continue`, { text: rest.join(" ") })));
} else if (cmd === "done") {
	const [name, ...rest] = args;
	if (!name) {
		console.error("用法: pi-supervisor done <name>");
		process.exit(1);
	}
	console.log(JSON.stringify(await apiPost(`/api/tasks/${encodeURIComponent(name)}/done`, { reason: rest.join(" ") })));
} else if (cmd === "keep") {
	const [name, ...rest] = args;
	if (!name) {
		console.error(`用法: pi-supervisor ${cmd} <name> "原因"`);
		process.exit(1);
	}
	console.log(JSON.stringify(await apiPost(`/api/tasks/${encodeURIComponent(name)}/judge`, { decision: cmd, reason: rest.join(" ") })));
} else if (cmd === "watch") {
	// 不带参数 = 一直等（一次请求 = 一次等待，返回就是有活干）；watch 0 = 看现状
	const arg = args[0];
	const wait = arg === undefined ? null : clampWait(arg);
	const qs = wait === null ? "wait" : `wait=${wait}`;
	const { anomalies = [] } = await apiGet(`/api/anomalies?${qs}`);

	if (!anomalies.length) {
		console.log(wait === null ? "(无新问题)" : `(无新问题，等了 ${wait}s)`);
	} else {
		for (const a of anomalies) {
			console.log(`\n━━━ 问题 #${a.seq}  ${a.name}  ${a.kind} ━━━`);
			let t = null;
			try {
				t = await apiGet(`/api/tasks/${encodeURIComponent(a.name)}`);
			} catch {
				t = null;
			}
			console.log(t ? buildReview(t, { scenario: a.scenario, detail: a.detail }) : JSON.stringify(a, null, 2));
		}
	}
} else {
	console.log(
		"用法: pi-supervisor <serve|status|blocked|watch [秒]|bind [name]|unbind|supervisor|supervise <name> [目标]|review <name>|abort <name> \"原因\"|continue <name> \"指令\"|done <name>|keep <name> \"原因\">",
	);
	process.exit(1);
}
