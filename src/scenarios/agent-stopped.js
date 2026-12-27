// 场景：它停了。
// 没有"回合"这回事——模型自己停了就停了，控制权交还。这一刻把它的最后一句喂给监工，
// 监工看一眼决定理不理它（推一把 / 换方向 / 收工）。
// 材料只有一样：它最后说的那句话。
export default {
	id: "agent-stopped",
	label: "它停了，等一句话",
	trigger: "event",
	on: "round",
	// 只有"正在被监管"的会话才打扰监工：done 过的会话保留目标当记录，但不再问
	// 只看"在不在监管中"，不看有没有目标：没目标也能让它自己发挥
	requires: (t) => t?.supervised === true,
	subject: (t) => t.rounds || 1, // 只用来吞掉重复上报，不对外叫"回合"
	detail: () => "停了，最后一句在下面",
	review: (t) => {
		const text = String(t.lastText || "").trim();
		if (!text) return ["(它没说话就停了)"];
		return text.split("\n");
	},
	decisions: ["continue", "done", "abort"],
};
