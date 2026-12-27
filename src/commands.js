// 命令信箱：台账服务 → agent 进程。
// 扩展保持一条常驻 SSE 连接，有命令就往下推；台账服务从不主动连 agent。
export class CommandQueue {
	constructor() {
		this.map = new Map();
		this.subs = new Set();
	}

	/** 订阅：每入队一条命令就通知一次（给 SSE 通道用，不用轮询） */
	subscribe(fn) {
		this.subs.add(fn);
		return () => this.subs.delete(fn);
	}

	/**
	 * 入队。**同一类命令只留最新一条**：离线期间攒下的旧指令全是过期的，
	 * 它一回来就把 11 条陈年指令一起收下，等于让人重做一遍（踩过）。
	 */
	push(name, cmd) {
		const item = { ...cmd, at: Date.now() };
		const list = (this.map.get(name) || []).filter((c) => c.action !== item.action);
		list.push(item);
		this.map.set(name, list);
		for (const fn of this.subs) {
			try {
				fn(name, item);
			} catch {
				// 一个订阅者出错不影响别人
			}
		}
		return list.length;
	}

	drain(name) {
		const list = this.map.get(name) || [];
		this.map.delete(name);
		return list;
	}

	size(name) {
		return (this.map.get(name) || []).length;
	}
}
