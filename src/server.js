import http from "node:http";
import { ingest } from "./ingest.js";
import { CommandQueue } from "./commands.js";

const json = (res, status, obj) => {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(obj));
};

const readBody = (req, limit = 1_000_000) =>
	new Promise((resolve, reject) => {
		let size = 0;
		let tooLarge = false;
		const chunks = [];
		req.on("data", (c) => {
			size += c.length;
			if (size > limit) {
				// 丢掉已收的，剩下的照收不存；等对方发完再回 413。
				// 直接 destroy 会让客户端只看到 ECONNRESET。
				tooLarge = true;
				chunks.length = 0;
				return;
			}
			if (!tooLarge) chunks.push(c);
		});
		req.on("end", () => {
			if (tooLarge) reject(Object.assign(new Error("body too large"), { status: 413 }));
			else resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", reject);
	});

export function createServer({
	store,
	log = console.error,
	commands = new CommandQueue(),
	router = null,
	deadlines = null,
	wake = "",
} = {}) {
	/** 异常流水（内存，重启清空）。只给监工读，不推给任何人。 */
	const anomalies = [];
	store.on("anomaly", (a) => {
		anomalies.push(a);
		if (anomalies.length > 500) anomalies.shift();
	});

	// 监工：全机只有一个槽位。绑定新的就把旧的顶掉（旧的那个会收到 unbind）。
	let supervisor = wake || "";

	// 主动叫醒监工：把材料推给监工会话，插件收到就注入并触发一轮。
	// 不这么做，监工的回合结束后就没人来 watch —— 回调永远回不到它手上。
	store.on("anomaly", (a) => {
		if (!supervisor || a.name === supervisor) return;
		const t = store.get(a.name);
		if (!t) return;
		// 直接把数据喂过去：不加工成报告，也不让监工再去查。
		// 停了 → 它最后那句话；卡住 → 哪个工具、多久。
		const text =
			a.scenario === "tool-stuck"
				? `${a.name}: ${a.detail}`
				: `${a.name} 停了，最后一句：\n${String(t.lastText || "").trim() || "(它没说话)"}`;
		log(`[叫醒] -> ${supervisor}（连接 ${streams.get(supervisor)?.size || 0} 条）`);
		send(supervisor, { action: "wake", text, from: a.name });
	});

	/** name -> 活着的 SSE 连接 */
	const streams = new Map();
	const writeCommands = (res, list) => res.write(`data: ${JSON.stringify({ commands: list })}\n\n`);

	/**
	 * 发一条命令：有连接就当场推，没有才排队等它连上补发。
	 * 二选一——两边都做就会重复投递（监工重连后收到一条早就处理过的 wake，踩过）。
	 */
	const send = (name, cmd) => {
		const item = { ...cmd, at: Date.now() };
		const set = streams.get(name);
		if (set && set.size) {
			let sent = 0;
			for (const r of set) {
				try {
					writeCommands(r, [item]);
					sent += 1;
				} catch {
					// 连接已断，close 事件会收拾
				}
			}
			if (sent) return { delivered: true, queued: 0 };
		}
		return { delivered: false, queued: commands.push(name, cmd) };
	};

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, "http://localhost");
		const p = url.pathname;

		if (req.method === "GET" && p === "/healthz") {
			return json(res, 200, { ok: true, tasks: store.list().length });
		}

		// pi 扩展上报（只读：只写台账，不回传任何指令）
		if (req.method === "POST" && p === "/api/report") {
			try {
				const body = JSON.parse(await readBody(req));
				const task = ingest(store, body);
				// 工具开始 → 武装一个一次性截止时间；工具结束 → 取消。不轮询。
				if (body.event === "tool_start") deadlines?.arm(task.name);
				if (body.event === "tool_end" || body.event === "bye") deadlines?.disarm(task.name);
				// 事件驱动的场景（如 round = 回合结束）立刻判一次
				router?.onEvent(task, body.event);
				return json(res, 200, { ok: true, task: { name: task.name, state: task.state } });
			} catch (e) {
				log("[report] " + (e?.message || e));
				return json(res, e?.status || 400, { ok: false, error: String(e?.message || e) });
			}
		}

		// 监工长轮询：取走待处理的问题（claim-on-return，内存队列，不落盘）。
		// peek=1 只看不取，用于调试。
		if (req.method === "GET" && p === "/api/anomalies") {
			// 不带 wait = 一直等（监工的一次请求 = 一次等待，返回就是有活干）
			const rawWait = url.searchParams.get("wait");
			// ?wait / ?wait=  → 一直等；?wait=0 → 立刻返回；?wait=N → 最多 N 秒
			const wait = rawWait === null || rawWait === "" ? Infinity : Math.min(Math.max(Number(rawWait) || 0, 0), 300);
			const peek = url.searchParams.get("peek") === "1";
			const take = () => (peek ? anomalies.slice() : anomalies.splice(0, anomalies.length));

			const existing = take();
			if (existing.length || wait === 0) return json(res, 200, { anomalies: existing });

			const list = await new Promise((resolve) => {
				const timer = Number.isFinite(wait)
					? setTimeout(() => {
							store.off("anomaly", onAnomaly);
							resolve([]);
						}, wait * 1000)
					: null;
				const onAnomaly = () => {
					clearTimeout(timer);
					store.off("anomaly", onAnomaly);
					resolve(take());
				};
				store.on("anomaly", onAnomaly);
				req.on("close", () => {
					clearTimeout(timer);
					store.off("anomaly", onAnomaly);
				});
			});
			return json(res, 200, { anomalies: list });
		}

		// 调试：谁连着命令通道（排查"为什么推不过去"用）
		if (req.method === "GET" && p === "/api/streams") {
			const list = [...streams.entries()].map(([name, set]) => ({ name, connections: set.size }));
			return json(res, 200, { ok: true, streams: list });
		}

		// 监工绑定：全机只有一个槽位，绑新的顶掉旧的。
		if (p === "/api/supervisor") {
			if (req.method === "GET") {
				return json(res, 200, { ok: true, supervisor });
			}
			if (req.method === "DELETE") {
				const prev = supervisor;
				supervisor = "";
				if (prev) send(prev, { action: "unbind", text: "已解绑，你不再是监工" });
				return json(res, 200, { ok: true, supervisor: "" });
			}
			if (req.method === "POST") {
				let body = {};
				try {
					body = JSON.parse(await readBody(req));
				} catch {
					body = {};
				}
				const name = String(body.name || "").trim();
				if (!name) return json(res, 400, { ok: false, error: "name required" });
				const prev = supervisor;
				supervisor = name;
				// 顶掉旧的：告诉它一声，别让它以为还在监听
				if (prev && prev !== name) send(prev, { action: "unbind", text: `监工已换给 ${name}` });
				return json(res, 200, { ok: true, supervisor, replaced: prev && prev !== name ? prev : "" });
			}
		}

		// 命令通道：扩展保持一条常驻连接，有命令就往下推。不轮询。
		if (req.method === "GET" && p === "/api/stream") {
			const name = url.searchParams.get("name") || "";
			if (!name) return json(res, 400, { ok: false, error: "name required" });
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache, no-transform",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			});
			res.write(": connected\n\n");
			let set = streams.get(name);
			if (!set) {
				set = new Set();
				streams.set(name, set);
			}
			set.add(res);
			log(`[流] ${name} 连上（${set.size} 条连接）`);
			// 连上来先把排队中的命令推过去（离线期间下的令不丢）
			const queued = commands.drain(name);
			if (queued.length) writeCommands(res, queued);
			req.on("close", () => {
				set.delete(res);
				if (!set.size) streams.delete(name);
				log(`[流] ${name} 断开（剩 ${set.size} 条）`);
			});
			return;
		}

		// 调试用：手动取一次命令队列（正常路径是 SSE 推送）
		if (req.method === "GET" && p === "/api/commands") {
			const name = url.searchParams.get("name") || "";
			return json(res, 200, { commands: commands.drain(name) });
		}

		// 中止：只有人 / 监工通过 CLI 才会打到这里
		if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/abort$/.test(p)) {
			const name = decodeURIComponent(p.split("/")[3]);
			if (!store.get(name)) return json(res, 404, { ok: false, error: "not found" });
			let body = {};
			try {
				body = JSON.parse(await readBody(req));
			} catch {
				body = {};
			}
			const { queued } = send(name, { action: "abort" });
			// 中止是终态：目标和监管关系一起解除，之后这个会话再来回合也不打扰监工
			store.upsert(name, { objective: null, supervised: false });
			// 和其它处置一样记一笔：谁、什么时候、为什么决定中止
			store.setJudged(name, { decision: "abort", reason: String(body.reason || ""), at: Date.now(), by: "supervisor" });
			return json(res, 200, { ok: true, queued, decision: "abort" });
		}

		// 监工登记目标：从这里起这个会话每回合结束都来问一次。
		// 目标只进台账，不进模型上下文（模型不该为"记得目标"花注意力）。
		if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/supervise$/.test(p)) {
			const name = decodeURIComponent(p.split("/")[3]);
			let body = {};
			try {
				body = JSON.parse(await readBody(req));
			} catch {
				body = {};
			}
			// 会话还没上报过也能先登记（重启后台账是空的，这时候不能拒）
			// 目标可以空：纳入监管就够了；off/stop = 解除监管
			const objective = String(body.objective || "").trim();
			if (objective === "off" || objective === "stop") {
				store.upsert(name, { objective: "", supervised: false, judged: null });
				return json(res, 200, { ok: true, name, released: true });
			}
			store.upsert(name, { objective, supervised: true, judged: null });
			return json(res, 200, { ok: true, name, objective });
		}

		// 监工判断：keep（放过工具卡住）/ continue（让模型继续干）/ done（确认目标完成）
		if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/(judge|continue|done)$/.test(p)) {
			const [, , , name, action] = p.split("/");
			if (!store.get(name)) return json(res, 404, { ok: false, error: "not found" });
			let body = {};
			try {
				body = JSON.parse(await readBody(req));
			} catch {
				body = {};
			}

			if (action === "continue") {
				const text = String(body.text || body.reason || "继续。").trim() || "继续。";
				const task = store.get(name);
				const prev = task.judged;
				// 硬拦机械重复：同一句话、且发完之后一个回合都没跑完 → 409，不推。
				// 宁可让监工重写一条，也不许它把同一句话再灌一遍。
				if (prev?.decision === "continue" && prev.reason === text && (prev.rounds ?? -1) === (task.rounds ?? 0)) {
					return json(res, 409, {
						ok: false,
						error: "重复指令：这条已经发过，而且之后没有新回合。换个具体的，或先 review 看最新材料。",
					});
				}
				send(name, { action: "continue", text });
				store.setJudged(name, {
					decision: "continue",
					reason: text,
					at: Date.now(),
					by: "supervisor",
					rounds: task.rounds ?? 0,
				});
				return json(res, 200, { ok: true, name, decision: "continue" });
			}

			if (action === "done") {
				send(name, { action: "done" });
				store.setJudged(name, { decision: "done", reason: String(body.reason || ""), at: Date.now(), by: "supervisor" });
				// 目标留着当记录（谁做完了什么），但不再监管
				store.upsert(name, { supervised: false });
				store.setState(name, "idle", null);
				return json(res, 200, { ok: true, name, decision: "done" });
			}

			const decision = String(body.decision || "keep");
			if (decision !== "keep") {
				return json(res, 400, { ok: false, error: "decision must be keep (continue / done / abort 用各自端点)" });
			}
			store.setJudged(name, { decision, reason: String(body.reason || ""), at: Date.now(), by: "supervisor" });
			store.setState(name, "running", null);
			return json(res, 200, { ok: true, name, decision });
		}

		if (req.method === "GET" && p === "/api/tasks") {
			return json(res, 200, { tasks: store.list() });
		}

		if (req.method === "GET" && p.startsWith("/api/tasks/")) {
			const name = decodeURIComponent(p.slice("/api/tasks/".length));
			const t = store.get(name);
			return t ? json(res, 200, t) : json(res, 404, { ok: false, error: "not found" });
		}

		json(res, 404, { ok: false, error: "not found" });
	});

	server.commands = commands;
	server.send = send;
	server.streams = streams;
	return server;
}
