// @ts-nocheck
/**
 * pi-supervisor —— pi 扩展：只上报状态，只执行 abort。
 * 判断权不在插件、也不在台账服务，而在监工（用 CLI 下令）。
 *
 * 设计约束（见 DESIGN.md）：
 * - 只上报状态、只执行 abort；不往会话里塞任何消息，不改请求行为
 * - 任何 handler 失败都不能弄坏 pi（全 try/catch）
 * - 闭包不捕获 ctx：用模块级 liveCtx，防 stale ctx 崩溃（pi-retry-kit 2026-11-07 事故）
 *
 * 安装：拷到 ~/.pi/agent/extensions/，或 pi -e plugins/pi/pi-supervisor.js
 * 名字：环境变量 SUPERVISOR_NAME（台账服务登记的名字）
 */
const BASE = (process.env.SUPERVISOR_URL || "http://127.0.0.1:7788").replace(/\/+$/, "");
/** 断线重连退避的起点/上限（不是轮询：连接活着的时候一个定时器都没有） */
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

function textOf(message) {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (Array.isArray(message.content)) {
		return message.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
	}
	return "";
}

export default function (pi) {
	let name = process.env.SUPERVISOR_NAME || "";
	let sessionId = "";
	let sessionFile = "";
	let cwd = "";
	let liveCtx = null;
	let lastText = "";
	let objective = null; // 终极目标只在监工台账里，模型侧不常驻
	let rounds = 0;
	let streamAbort = null; // 命令通道：一条常驻 SSE 连接
	let streamRetry = null;
	let retryMs = RETRY_MIN_MS;
	let shuttingDown = false;
	// 监工会话自身不受监管：不报、不接命令。
	// SUPERVISOR_SELF 可以填会话名，也可以填会话文件路径。
	const SELF = process.env.SUPERVISOR_SELF || "";
	const isSelf = () => !!name && (name === SELF || (!!sessionFile && sessionFile === SELF));
	const supervised = () => !name || isSelf();

	/** 通用调用：绑定监工用（/bind、/unbind） */
	async function call(method, path, payload) {
		try {
			const res = await fetch(`${BASE}${path}`, {
				method,
				headers: { "content-type": "application/json" },
				body: payload ? JSON.stringify(payload) : undefined,
			});
			return await res.json().catch(() => null);
		} catch {
			return null;
		}
	}

	async function report(payload) {
		if (supervised()) return;
		try {
			const res = await fetch(`${BASE}/api/report`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name, sessionId, sessionFile, cwd, pid: process.pid, agent: "pi", ...payload }),
			});
			const body = await res.json().catch(() => null);
			if (body?.commands?.length) runCommands(body.commands);
			return body;
		} catch {
			// 台账服务没起：静默，绝不影响 pi
			return null;
		}
	}

	/**
	 * 命令通道：一条常驻 SSE 连接，台账服务有命令就往下推。
	 * 空闲时零定时器；只有在连接真的断了才按退避重连（1s → 2s → … → 30s）。
	 */
	async function ensureStream() {
		if (supervised() || shuttingDown || streamAbort) return;
		const ac = new AbortController();
		streamAbort = ac;
		// 连接阶段超时：连不上/挂住的时候不能永远卡在 streamAbort 上，否则再也不重连
		const connectTimer = setTimeout(() => ac.abort(), 10_000);
		connectTimer.unref?.();
		try {
			const res = await fetch(`${BASE}/api/stream?name=${encodeURIComponent(name)}`, {
				headers: { accept: "text/event-stream" },
				signal: ac.signal,
			});
			clearTimeout(connectTimer);
			if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
			retryMs = RETRY_MIN_MS; // 连上了就重置退避
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				let cut;
				while ((cut = buf.indexOf("\n\n")) >= 0) {
					const chunk = buf.slice(0, cut);
					buf = buf.slice(cut + 2);
					for (const line of chunk.split("\n")) {
						if (!line.startsWith("data:")) continue;
						try {
							const payload = JSON.parse(line.slice(5).trim());
							if (payload?.commands?.length) runCommands(payload.commands);
						} catch {
							// 坏行：忽略
						}
					}
				}
			}
		} catch {
			// 连不上 / 被 abort：交给下面的重连逻辑
		} finally {
			clearTimeout(connectTimer);
			streamAbort = null;
		}
		if (shuttingDown) return;
		// 连接断了就重连（台账服务重启、网络抖动都算）。
		// 退避只为了不在连不上时死循环：连上过一次就重置回 1s。
		streamRetry = setTimeout(() => {
			streamRetry = null;
			ensureStream();
		}, retryMs);
		streamRetry.unref?.();
		retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
	}

	function stopStream() {
		shuttingDown = true;
		if (streamRetry) {
			clearTimeout(streamRetry);
			streamRetry = null;
		}
		try {
			streamAbort?.abort();
		} catch {
			// 忽略
		}
		streamAbort = null;
	}

	// 忙的时候攒着，空下来一次性投递（抄 agentlink 的做法，但只在本机用）。
	// 不这么做：监工正跑着的时候来消息会塞进 followUp 队列，打乱它的上下文顺序；
	// 三个 worker 同时停了会连叫三次。
	let idle = false;
	const hold = [];

	function flush() {
		if (!idle || hold.length === 0) return;
		const text = hold.splice(0).map((x) => x.text).join("\n\n");
		try {
			pi.sendMessage({ customType: "supervisor", content: text, display: true }, { triggerTurn: true });
			idle = false; // 触发新一轮：agent_start 还会确认一次，这里先挡住同一 tick 连发
		} catch {
			hold.unshift({ from: "", text });
		}
	}

	/**
	 * 排队。同一个来源只留最新一条：监工空着的这一个小时里，
	 * 同一个 worker 停了 13 次，13 条"它停了"一起涌进来等于没看（踩过）。
	 */
	function enqueue(text, from) {
		const body = String(text || "").trim() || "接着干。";
		const key = from || "";
		if (key) {
			const i = hold.findIndex((x) => x.from === key);
			if (i >= 0) hold.splice(i, 1);
		}
		hold.push({ from: key, text: body });
		flush();
	}

	function runCommands(commands) {
		for (const c of commands) {
			if (c.action === "abort") {
				// 中止是终态：不再上报回合（不管当时在不在跑）
				objective = null;
				try {
					if (!liveCtx || liveCtx.isIdle?.() === true) continue;
					liveCtx.abort();
				} catch {
					// stale ctx：忽略。宁可漏杀一次，也不能弄崩 pi。
				}
				continue;
			}
			// 被顶掉了：不再收 wake
			if (c.action === "unbind") {
				try {
					liveCtx?.ui?.notify?.(c.text || "你不再是监工", "info");
				} catch {
					/* 忽略 */
				}
				continue;
			}
			// 台账服务叫醒监工：把材料排队，空下来就投
			if (c.action === "wake") {
				enqueue(c.text || "有异常", c.from);
				continue;
			}
			// 监工下令继续：只注入【一句】具体指令，不重发目标全文
			if (c.action === "continue") {
				enqueue(c.text || "继续。");
				continue;
			}
			// 监工确认完成：解除监管，不再上报
			if (c.action === "done") {
				objective = null;
			}
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		try {
			liveCtx = ctx;
			// 实例可能被复用（reload 后不一定重新构造模块）：这里必须把 shutdown 标记清回来，
			// 否则 shuttingDown 永远为 true，命令通道再也不连（踩过）。
			shuttingDown = false;
			sessionId = ctx?.sessionManager?.getSessionId?.() || "";
			sessionFile = ctx?.sessionManager?.getSessionFile?.() || "";
			cwd = ctx?.sessionManager?.getCwd?.() || ctx?.cwd || "";
			// 刚开的会话没有在跑的 run，就是空闲的（别问 ctx.isIdle，有的宿主实现是 false）
			idle = true;
			// 没设 SUPERVISOR_NAME 时用会话 id 派生，reload 后不需要改环境变量
			if (!name && sessionId) name = `pi-${sessionId.slice(0, 8)}`;
			ensureStream();
			await report({ event: "turn_start" });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("session_shutdown", async () => {
		// 会话退出：告诉台账服务，否则台账里会留一堆已关闭的会话
		await report({ event: "bye" });
		stopStream();
		liveCtx = null;
	});

	pi.on("message_end", async (event) => {
		try {
			if (event?.message?.role === "assistant") lastText = textOf(event.message);
		} catch {
			/* 忽略 */
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		try {
			liveCtx = ctx;
			idle = false;
			ensureStream(); // 断线了就在这会话真正动起来时补上
			await report({ event: "turn_start" });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		try {
			liveCtx = ctx;
			await report({ event: "tool_start", toolCallId: event?.toolCallId, toolName: event?.toolName });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("tool_execution_update", async (event, ctx) => {
		try {
			liveCtx = ctx;
			await report({ event: "tool_update", toolCallId: event?.toolCallId, toolName: event?.toolName });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		try {
			liveCtx = ctx;
			await report({ event: "tool_end", toolCallId: event?.toolCallId, toolName: event?.toolName });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("ui_prompt_start", async (event, ctx) => {
		try {
			liveCtx = ctx;
			await report({ event: "ui_prompt_start", title: event?.title || event?.kind || "" });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("ui_prompt_end", async (_event, ctx) => {
		try {
			liveCtx = ctx;
			await report({ event: "ui_prompt_end" });
		} catch {
			/* 忽略 */
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		try {
			liveCtx = ctx;
			ensureStream();
			idle = true;
			flush();
			await report({ event: "settled", text: lastText });
			// 回合真正结束（模型停了，控制权交还）→ 交给监工看要不要继续。
			// 不管插件自己有没有目标都要报：目标归台账管（监工可以在 CLI 侧登记），
			// 插件不该替台账服务判断"这个回合值不值得看"。
			await report({ event: "round", text: lastText, rounds: ++rounds });
		} catch {
			/* 忽略 */
		}
	});

	// /bind：一条命令三个状态——绑自己 / 解绑 / 看当前
	pi.registerCommand("bind", {
		description: "把自己绑成监工（全机唯一）：/bind · /bind off · /bind status",
		handler: async (args, ctx) => {
			const a = String(args || "").trim().toLowerCase();
			if (a === "off" || a === "unbind" || a === "none") {
				const r = await call("DELETE", "/api/supervisor");
				ctx?.ui?.notify?.(r?.ok ? "已解绑，现在没有监工" : "台账服务没起", r?.ok ? "info" : "warning");
				return;
			}
			if (a === "status") {
				const r = await call("GET", "/api/supervisor");
				ctx?.ui?.notify?.(r?.supervisor ? `当前监工：${r.supervisor}` : "当前没有监工", "info");
				return;
			}
			if (!name) return ctx?.ui?.notify?.("这个会话还没上报过，稍等一下再 /bind", "warning");
			const r = await call("POST", "/api/supervisor", { name });
			if (!r?.ok) return ctx?.ui?.notify?.("台账服务没起", "warning");
			ctx?.ui?.notify?.(`你是监工了：${name}${r.replaced ? `（顶掉了 ${r.replaced}）` : ""}`, "info");
		},
	});

	// /supervise <目标>：登记目标 → 纳入监管；之后每个回合结束都由监工判断是否继续
	pi.registerCommand("supervise", {
		description: "纳入监管：/supervise [目标] · /supervise off",
		handler: async (args, ctx) => {
			const text = String(args || "").trim();
			// 只有明确写 off/stop 才退出。空着不发目标 ≠ 退出——
			// 之前空参数被当成"退出监管"，一按就退，坑死人。
			if (text === "off" || text === "stop") {
				objective = null;
				await report({ event: "release" });
				ctx.ui.notify("已退出监管。", "info");
				return;
			}
			// 目标可以空：纳入监管就够了，它自己发挥，停了就把最后一句喂给监工
			objective = text || null;
			rounds = 0;
			const r = await report({ event: "register", objective });
			if (!r) {
				ctx.ui.notify("台账服务没起（127.0.0.1:7788），目标没登记上", "warning");
				return;
			}
			ctx.ui.notify(text ? `已交给监工，目标：${text.slice(0, 60)}` : "已交给监工（没给目标，它自己发挥）", "info");
		},
	});
}
