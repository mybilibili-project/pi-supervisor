// no-real-pi.test.js —— 测试纪律：e2e 一律 mock，绝不起真的 pi 会话。
//
// 真 pi 会话会调 API、烧额度、写会话文件；测试里出现一次就是事故。
// 这里静态扫一遍 test/ 下的所有代码：凡是起子进程，只准起 node 自己（CLI / daemon）。
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function sources(dir = TEST_DIR) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sources(p));
		// 本文件里写着"起 pi 的写法"当样本，扫自己要误报
		else if (entry.name.endsWith(".js") && entry.name !== "no-real-pi.test.js") out.push(p);
	}
	return out;
}

/** 起子进程的调用：把第一个参数取出来 */
function spawnCalls(src) {
	// (?<![.\w$]) 排除 re.exec(...) 这种同名方法调用
	const re = /(?<![.\w$])(spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(\s*([^,)\n]+)/g;
	const hits = [];
	let m;
	while ((m = re.exec(src))) {
		const line = src.slice(0, m.index).split("\n").length;
		hits.push({ fn: m[1], arg: m[2].trim(), line });
	}
	return hits;
}

describe("测试纪律：不起真的 pi", () => {
	test("守卫本身有效：认得出来起 pi 的写法", () => {
		const bad = [
			`spawn("pi", ["-p", "x"])`,
			`execFile("pi", args)`,
			`await exec("pi -p hi")`,
		];
		for (const src of bad) assert.ok(spawnCalls(src).length > 0, `应该抓到：${src}`);

		const good = [`spawn(process.execPath, [CLI, "serve"])`, `re.exec(src)`, `promisify(execFile)`];
		for (const src of good) {
			assert.deepEqual(
				spawnCalls(src).filter((c) => c.arg !== "process.execPath"),
				[],
				`不该误伤：${src}`,
			);
		}
	});

	test("测试里所有子进程都是 node 自己（CLI / daemon），没有一个起 pi", () => {
		const bad = [];
		for (const file of sources()) {
			const src = fs.readFileSync(file, "utf8");
			for (const call of spawnCalls(src)) {
				// 只允许 process.execPath（node 自己）；任何字面量命令都不行
				if (call.arg !== "process.execPath") {
					bad.push(`${path.relative(TEST_DIR, file)}:${call.line} ${call.fn}(${call.arg})`);
				}
			}
		}
		assert.deepEqual(bad, [], `测试里不许起真进程（只能 process.execPath）：\n${bad.join("\n")}`);
	});

	test("测试源码里不出现 pi 可执行文件的名字", () => {
		const bad = [];
		for (const file of sources()) {
			const src = fs.readFileSync(file, "utf8");
			src.split("\n").forEach((line, i) => {
				// 允许 agent: "pi" 这种数据字段，只抓「把 pi 当命令跑」的写法
				if (/(?:spawn|exec|run)\s*\([^)]*["'`]pi["'`]/.test(line)) {
					bad.push(`${path.relative(TEST_DIR, file)}:${i + 1}  ${line.trim()}`);
				}
			});
		}
		assert.deepEqual(bad, [], `不许在测试里起真 pi：\n${bad.join("\n")}`);
	});

	test("模拟 agent 走的是进程内 mock（不落磁盘、不联网调模型）", async () => {
		const { makeMockPi } = await import("./helpers/mock-pi.js");
		const mock = makeMockPi({ sessionId: "sid-x" });
		// 假 pi 的关键特征：handler 和 ctx 都是内存对象，没有任何子进程
		assert.equal(typeof mock.pi.on, "function");
		assert.equal(typeof mock.ctx.abort, "function");
		assert.equal(mock.sent.length, 0);
	});
});
