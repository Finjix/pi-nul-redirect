/**
 * Windows 兼容扩展 (windows-compat)
 *
 * 对 bash 工具(及用户 `!`/`!!` 命令)自动应用三道修复:
 * 1. fixNulRedirection  — `>nul` / `2>nul` / `&>nul` → `>/dev/null` 等
 * 2. redirectPowerShellToPwsh — 命令位置上的 powershell/powershell.exe → pwsh (PS7)
 * 3. escapePowerShellCommand  — `-Command/-c "脚本"` / `-File 脚本` → `-EncodedCommand`;
 *    顺带注入 [Console]::OutputEncoding=UTF8,根治中文乱码(先于修复 2 执行,
 *    以便在 token 还是裸 `powershell` 时改写,不受 pwsh 带引号路径影响)
 *
 * 说明:不注册 powershell 自定义工具——LLM 无需感知任何特殊机制,
 * 直接写 powershell/powershell.exe 命令即可,修复 2 会无感重定向到 PS7。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ============================================================================
// 修复 1:NUL 重定向 → /dev/null
// ============================================================================

// 匹配 >nul, 2>nul, &>nul, > NUL, 2> Nul 等(带空格/大小写均可)
const NUL_REDIRECT_PATTERN = /(\d*[&>]\s*)nul\b/gi;

/**
 * 收集命令中"字符串区域"的区间(单引号、双引号、反引号、heredoc 内容)。
 * 返回按起始位置排序、互不重叠的半开区间 [start, end)。
 * 字符串/heredoc 内的内容不是 bash 代码,正则改写应跳过它们。
 */
function collectStringRanges(cmd: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const n = cmd.length;
	let i = 0;
	while (i < n) {
		const ch = cmd[i];
		// 单引号(无转义)
		if (ch === "'") {
			const end = cmd.indexOf("'", i + 1);
			if (end === -1) break; // 未闭合:后面的引号也无法配对,忽略
			ranges.push([i, end + 1]);
			i = end + 1;
			continue;
		}
		// 双引号(处理 \ 转义;跳过 $() 与反引号,其内部引号属于嵌套上下文)
		if (ch === '"') {
			let j = i + 1;
			while (j < n) {
				if (cmd[j] === "\\") j += 2;
				else if (cmd[j] === "$" && cmd[j + 1] === "(") {
					// 跳过嵌套 $()(含其内部引号与嵌套)
					let depth = 1;
					let k = j + 2;
					while (k < n && depth > 0) {
						const c = cmd[k];
						if (c === "'") {
							const e = cmd.indexOf("'", k + 1);
							if (e === -1) {
								k = n;
								break;
							}
							k = e + 1;
							continue;
						}
						if (c === '"') {
							let q = k + 1;
							while (q < n) {
								if (cmd[q] === "\\") q += 2;
							else if (cmd[q] === '"') break;
							else q++;
							}
							k = q < n ? q + 1 : n;
							continue;
						}
						if (c === "(") depth++;
						else if (c === ")") depth--;
						k++;
					}
					j = k;
					continue;
				} else if (cmd[j] === "`") {
					const e = cmd.indexOf("`", j + 1);
					if (e === -1) {
						j = n;
						break;
					}
					j = e + 1;
					continue;
				} else if (cmd[j] === '"') break;
				else j++;
			}
			if (j >= n) break; // 未闭合
			ranges.push([i, j + 1]);
			i = j + 1;
			continue;
		}
		// 反引号命令替换(内容可能含 $()/引号等复杂结构,整体跳过)
		if (ch === "`") {
			const end = cmd.indexOf("`", i + 1);
			if (end === -1) break;
			ranges.push([i, end + 1]);
			i = end + 1;
			continue;
		}
		// heredoc:从 <<[-]DELIM 到结束行,内容不解析
		if (ch === "<" && cmd[i + 1] === "<") {
			let j = i + 2;
			if (cmd[j] === "-") j++;
			while (j < n && /\s/.test(cmd[j])) j++;
			let k = j;
			while (k < n && !/[\s;|&(){}<>]/.test(cmd[k])) k++;
			const delim = cmd.slice(j, k).replace(/^['"]|['"]$/g, "");
			if (delim) {
				const re = new RegExp("(^|\\n)\\s*" + escapeRegExp(delim) + "\\s*($|\\n)");
				const rest = cmd.slice(k);
				const m = re.exec(rest);
				if (m) {
					const end = k + m.index + m[0].length;
					ranges.push([i, end]);
					i = end;
					continue;
				}
			}
			i = k;
			continue;
		}
		i++;
	}
	return ranges;
}

/** pos 是否落在任一字符串区域(ranges 有序且不重叠) */
function isInRanges(ranges: Array<[number, number]>, pos: number): boolean {
	for (const [s, e] of ranges) {
		if (pos >= s && pos < e) return true;
		if (pos < s) return false; // 已过起始点,提前退出
	}
	return false;
}

export function fixNulRedirection(cmd: string): string | undefined {
	if (!/\bnul\b/i.test(cmd)) return undefined;
	const ranges = collectStringRanges(cmd);
	if (ranges.length === 0) {
		const fixed = cmd.replace(NUL_REDIRECT_PATTERN, "$1/dev/null");
		return fixed !== cmd ? fixed : undefined;
	}
	// 只在字符串区域之外替换
	let out = "";
	let last = 0;
	let changed = false;
	for (const [s, e] of ranges) {
		const seg = cmd.slice(last, s);
		const fs = seg.replace(NUL_REDIRECT_PATTERN, "$1/dev/null");
		if (fs !== seg) changed = true;
		out += fs + cmd.slice(s, e);
		last = e;
	}
	const tail = cmd.slice(last);
	const ft = tail.replace(NUL_REDIRECT_PATTERN, "$1/dev/null");
	if (ft !== tail) changed = true;
	out += ft;
	return changed ? out : undefined;
}

// ============================================================================
// 修复 2:powershell / powershell.exe → pwsh (PS7) 重定向
// ============================================================================

let cachedPwsh: string | undefined;

/** git-bash 风格路径(/c/foo、/tmp/foo)转 Windows 风格(C:\foo、%TEMP%\foo),供 existsSync 使用 */
function toWindowsPath(p: string): string {
	if (/^\/[a-zA-Z]\//.test(p)) {
		return p[1].toUpperCase() + ":" + p.slice(2).replace(/\//g, "\\");
	}
	if (/^\/tmp(?:\/|$)/.test(p)) {
		// git-bash 的 /tmp 通常映射到 %TEMP%;仅当 MSYS 挂载未自定义时成立
		const tail = p.replace(/^\/tmp/, "");
		return join(tmpdir(), tail).replace(/\//g, "\\");
	}
	return p;
}

/**
 * 探测可用的 pwsh:PATH 优先,退回标准安装路径。
 * 返回可直接拼进 bash 命令的 token(路径含空格时用单引号包裹)。
 */
export function resolvePwsh(): string {
	if (cachedPwsh) return cachedPwsh;
	const sep = process.platform === "win32" ? ";" : ":";
	const dirs = (process.env.PATH ?? "").split(sep).filter(Boolean);
	const names = process.platform === "win32" ? ["pwsh.exe", "pwsh"] : ["pwsh"];
	for (const dir of dirs) {
		const d = toWindowsPath(dir);
		for (const name of names) {
			if (existsSync(join(d, name))) {
				cachedPwsh = name.replace(/\.exe$/i, "");
				return cachedPwsh;
			}
		}
	}
	const candidates =
		process.platform === "win32"
			? [
					"C:\\Program Files\\PowerShell\\7\\pwsh.exe",
					"C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe",
				]
			: ["/opt/microsoft/powershell/7/pwsh", "/usr/bin/pwsh"];
	for (const c of candidates) {
		if (existsSync(c)) {
			cachedPwsh = `'${c}'`; // 路径含空格,单引号包裹
			return cachedPwsh;
		}
	}
	cachedPwsh = "pwsh"; // 兜底
	return cachedPwsh;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 把 bash 命令中"命令位置"上的 powershell / powershell.exe 重定向为 pwsh (PowerShell 7)。
 *
 * 只在真正执行它们的位置改写(行首,或 | ; & ( { 之后);字符串内容、路径、
 * 赋值、参数(如 `where powershell`)、heredoc 内容都不受影响。
 * 找不到 pwsh 时返回 undefined(保持原命令)。
 */
export function redirectPowerShellToPwsh(cmd: string): string | undefined {
	if (!/\bpowershell(?:\.exe)?\b/i.test(cmd)) return undefined;
	const target = resolvePwsh();
	if (/^powershell(?:\.exe)?$/i.test(target)) return undefined;

	let out = "";
	let i = 0;
	let changed = false;
	const n = cmd.length;
	let prev = "\n"; // 上一个显著字符;初始视为行首(命令位置)

	const isCmdPos = (p: string) => ";|&({\n".includes(p);

	while (i < n) {
		const ch = cmd[i];

		// 单引号字符串:整体复制
		if (ch === "'") {
			const end = cmd.indexOf("'", i + 1);
			if (end === -1) {
				out += cmd.slice(i);
				break;
			}
			out += cmd.slice(i, end + 1);
			prev = "'";
			i = end + 1;
			continue;
		}
		// 双引号字符串:整体复制(处理 \" 转义)
		if (ch === '"') {
			let j = i + 1;
			while (j < n) {
				if (cmd[j] === "\\") j += 2;
				else if (cmd[j] === '"') break;
				else j++;
			}
			if (j >= n) {
				out += cmd.slice(i);
				break;
			}
			out += cmd.slice(i, j + 1);
			prev = '"';
			i = j + 1;
			continue;
		}
		// 转义字符
		if (ch === "\\") {
			out += cmd.slice(i, i + 2);
			prev = cmd[i + 1] ?? "\\";
			i += 2;
			continue;
		}
		// 反引号命令替换:整体跳过
		if (ch === "`") {
			const end = cmd.indexOf("`", i + 1);
			if (end === -1) {
				out += cmd.slice(i);
				break;
			}
			out += cmd.slice(i, end + 1);
			prev = "`";
			i = end + 1;
			continue;
		}
		// $(...) 命令替换:整体跳过(嵌套括号计数,跳过引号内的括号)
		if (ch === "$" && cmd[i + 1] === "(") {
			let depth = 1;
			let j = i + 2;
			while (j < n && depth > 0) {
				const c = cmd[j];
				// 单引号:内容整体跳过
				if (c === "'") {
					const e = cmd.indexOf("'", j + 1);
					if (e === -1) {
						j = n;
						break;
					}
					j = e + 1;
					continue;
				}
				// 双引号:跳过 \ 转义后整体跳过
				if (c === '"') {
					let k = j + 1;
					while (k < n) {
						if (cmd[k] === "\\") k += 2;
						else if (cmd[k] === '"') break;
						else k++;
					}
					j = k < n ? k + 1 : n;
					continue;
				}
				if (c === "(") depth++;
				else if (c === ")") depth--;
				j++;
			}
			out += cmd.slice(i, j);
			prev = ")";
			i = j;
			continue;
		}
		// heredoc:原样复制到结束行,内容不解析
		if (ch === "<" && cmd[i + 1] === "<") {
			let j = i + 2;
			if (cmd[j] === "-") j++;
			while (j < n && /\s/.test(cmd[j])) j++;
			let k = j;
			while (k < n && !/[\s;|&(){}<>]/.test(cmd[k])) k++;
			const delim = cmd.slice(j, k).replace(/^['"]|['"]$/g, "");
			out += cmd.slice(i, k);
			if (delim) {
				const re = new RegExp("(^|\\n)\\s*" + escapeRegExp(delim) + "\\s*($|\\n)");
				const rest = cmd.slice(k);
				const m = re.exec(rest);
				if (m) {
					out += rest.slice(0, m.index + m[0].length);
					i = k + m.index + m[0].length;
					prev = "\n";
					continue;
				}
			}
			out += cmd.slice(k);
			break;
		}
		// 空白:换行重置命令位置,其余忽略
		if (/\s/.test(ch)) {
			out += ch;
			if (ch === "\n") prev = "\n";
			i++;
			continue;
		}
		// 分隔符:; | & ( ) { } < > 更新命令位置
		if (";|&(){}<>".includes(ch)) {
			out += ch;
			prev = ch;
			i++;
			continue;
		}
		// 单词
		let j = i;
		while (j < n && !/[\s;|&(){}<>'"\x60]/.test(cmd[j])) j++;
		const word = cmd.slice(i, j);
		if (
			/^powershell(?:\.exe)?$/i.test(word) &&
			isCmdPos(prev) &&
			!word.includes("/") &&
			!word.includes("\\")
		) {
			out += target;
			changed = true;
			prev = target.slice(-1);
		} else {
			out += word;
			prev = word.slice(-1);
		}
		i = j;
	}

	return changed ? out : undefined;
}

// ============================================================================
// 修复 3:-Command/-c 内联脚本与 -File 脚本 → -EncodedCommand(根治 bash 吞 `$` 与中文乱码)
// ============================================================================

/** 注入到 -EncodedCommand 脚本前的统一前缀:提速 + 强制 UTF-8 输出 */
const UTF8_PREFIX =
	"$ProgressPreference='SilentlyContinue';" +
	"$e=[Text.Encoding]::UTF8;" +
	"[Console]::OutputEncoding=$e;" +
	"try{[Console]::ErrorEncoding=$e}catch{}" +
	"$OutputEncoding=$e;";

/** PowerShell 可执行文件 token(裸名,不含路径) */
const PS_EXE_RE = /(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)/i;

/** 将 PowerShell 内联脚本编码为 -EncodedCommand 参数值 */
function toEncodedCommand(script: string): string {
	return Buffer.from(UTF8_PREFIX + script, "utf16le").toString("base64");
}

/**
 * 判断 flag 之前是否是一个"干净"的 PowerShell 调用段:
 * 该段(行首或最后一个分隔符之后)以 powershell/pwsh 开头,其后只允许空白与 -xxx 开关。
 * 避免误伤 `grep -c "pwsh"`、`echo pwsh -c x` 等非 PowerShell 调用。
 */
function hasCleanPsSegment(prefix: string): boolean {
	const seg = prefix.replace(/^.*[;&|(){\n]\s*/, "");
	return /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)(?:\s+-[A-Za-z]+)*\s*$/i.test(seg);
}

/**
 * 将 bash 命令中调用 PowerShell 的内联 `-Command`/`-c` 脚本,以及无参数的
 * `-File 脚本`,统一改写成 `-EncodedCommand`:
 * - bash 无法再吞脚本里的 `$`(原修复 3 的行为,现无条件生效)
 * - 双引号脚本按 bash 语义还原转义(`\$`→`$`、`\"`→`"`、`\\`→`\`),
 *   避免 `\$` 泄漏进脚本(见 splitQuoted);单引号内无转义,原样保留
 * - 注入 [Console]::OutputEncoding=UTF8,从根上解决中文输出乱码
 *
 * 已包含 `-EncodedCommand` 的命令不会被重复改写;字符串/heredoc 内的内容不处理;
 * `-File` 带额外参数时不改写(参数拼接进脚本的引号转义不可靠,宁可不改)。
 */
export function escapePowerShellCommand(cmd: string): string | undefined {
	// 必须涉及 PowerShell 可执行文件
	if (!PS_EXE_RE.test(cmd)) return undefined;

	const ranges = collectStringRanges(cmd); // 字符串/heredoc 内的 -Command 不处理
	const lines = cmd.split("\n");
	let changed = false;
	let offset = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const lineStart = offset;
		offset += line.length + 1;

		// 行级判断:已是 EncodedCommand 的行跳过。不做函数级判断——
		// 多行文本中若一行已是 EncodedCommand,不能因此禁用整段文本的改写
		if (/-EncodedCommand/i.test(line)) continue;

		// ---- 形式 A:-Command / -c "脚本"(或 { 脚本块 })----
		const m = line.match(/(^|\s)(-Command|-c)\b(:?)(\s*)([\s\S]*)$/i);
		if (m && !isInRanges(ranges, lineStart + (m.index ?? 0))) {
			const prefix = line.slice(0, (m.index ?? 0) + m[1].length);
			if (hasCleanPsSegment(prefix)) {
				const { script, rest } = extractScriptWithRest(m[5]);
				// -args 传参方式与 EncodedCommand 不兼容(参数无法注入),宁可不改
				if (script !== undefined && !/^\s*-args\b/i.test(rest)) {
					// 保留脚本之后的剩余部分(如命令替换的 `)`,或 `; 后续命令`),避免破坏 bash 语法
					lines[i] = prefix + "-EncodedCommand " + toEncodedCommand(script) + rest;
					changed = true;
					continue;
				}
			}
		}

		// ---- 形式 B:-File 脚本(无额外参数时才改写)----
		const mf = line.match(/(^|\s)-File\b\s+(\S+)(\s+.*)?$/i);
		if (mf && !isInRanges(ranges, lineStart + (mf.index ?? 0))) {
			const prefix = line.slice(0, (mf.index ?? 0) + mf[1].length);
			const path = mf[2];
			const trailing = mf[3] ?? "";
			if (hasCleanPsSegment(prefix) && !/['"]/.test(path) && trailing.trim() === "") {
				// 路径先转 Windows 风格:原样传给 pwsh 时 bash 层会做 MSYS 路径转换,
				// 但 EncodedCommand 藏在 base64 里,bash 不再有机会转换,这里补上
				lines[i] = prefix + "-EncodedCommand " + toEncodedCommand(`& ${toWindowsPath(path)}`);
				changed = true;
			}
		}
	}

	return changed ? lines.join("\n") : undefined;
}

/**
 * 从 `-Command` 后的原始文本中剥离外层引号 / 脚本块花括号,
 * 并返回脚本之外的剩余部分(如 `)`、`; 后续命令`、`2>&1` 等)。
 * 返回 script 为 undefined 表示不值得/无法改写(调用方保持原样)。
 */
function extractScriptWithRest(raw: string): { script?: string; rest: string } {
	const t = raw.trimStart();
	if (t.length === 0) return { script: undefined, rest: raw };

	if (t.startsWith('"') || t.startsWith("'")) {
		const q = splitQuoted(t);
		if (!q) return { script: undefined, rest: raw };
		return q;
	}
	// 脚本块形式: -Command { ... }(配对大括号,支持嵌套;rest 保留块后剩余,
	// 如 ` -args 21`、` 2>&1 | head -3` 等 bash 内容,避免被吞进脚本)
	if (t.startsWith("{")) {
		let depth = 0;
		let j = 0;
		for (; j < t.length; j++) {
			if (t[j] === "{") depth++;
			else if (t[j] === "}") {
				depth--;
				if (depth === 0) break;
			}
		}
		if (depth === 0 && j < t.length) {
			return { script: t.slice(1, j), rest: t.slice(j + 1) };
		}
		return { script: undefined, rest: raw }; // 未闭合,不冒险改写
	}
	// 裸脚本:仅单个 token 才改写(如 `-Command Get-Date`);
	// `-Command -` 是 stdin 模式、多 token 时语义交给 pwsh 拼接,均不改写
	const m = /^(\S+)([\s\S]*)$/.exec(t);
	if (m && m[1] !== "-" && m[2].trim().length === 0) {
		return { script: m[1], rest: "" };
	}
	return { script: undefined, rest: raw };
}

/**
 * bash 双引号内的转义还原:bash 双引号中 `\$` `\"` `\\` `` \` `` 会被还原为对应字符,
 * `\` 后跟其他字符时反斜杠保留字面,`\<换行>` 是续行(整体删除)。
 *
 * 扩展在 bash 执行前就把 `-Command "..."` 改写为 `-EncodedCommand`,
 * 原脚本不再经过 bash 展开,这里按 bash 语义还原,
 * 避免 `\$` 之类的转义残留泄漏进 PowerShell 脚本导致 "不是 cmdlet" 类报错。
 */
function unescapeBashDoubleQuoted(s: string): string {
	return s.replace(/\\\n/g, "").replace(/\\([$`"\\])/g, "$1");
}

/**
 * 从以引号开头的文本中取出脚本与剩余部分,正确处理 `\"` 转义
 * (与 bash 双引号内的 `\$` 一致:转义字符跳过,不结束引号)。
 * 双引号脚本按 bash 语义还原转义;单引号脚本原样保留(bash 单引号内无转义)。
 */
function splitQuoted(t: string): { script: string; rest: string } | undefined {
	const quote = t[0];
	let j = 1;
	while (j < t.length) {
		if (t[j] === "\\") j += 2;
		else if (t[j] === quote) break;
		else j++;
	}
	if (j >= t.length) return undefined; // 引号未闭合,不冒险改写
	let script = t.slice(1, j);
	if (quote === '"') script = unescapeBashDoubleQuoted(script);
	return { script, rest: t.slice(j + 1) };
}

// ============================================================================
// 组合修复:对一条 bash 命令依次应用全部修复
// ============================================================================

/** 依次应用 NUL 修复 → EncodedCommand 转义(先于重定向,便于识别裸 powershell token)→ PS7 重定向 */
export function fixBashCommand(cmd: string): string {
	let out = cmd;
	const nul = fixNulRedirection(out);
	if (nul !== undefined) out = nul;
	const esc = escapePowerShellCommand(out);
	if (esc !== undefined) out = esc;
	const redir = redirectPowerShellToPwsh(out);
	if (redir !== undefined) out = redir;
	return out;
}

// ============================================================================
// 扩展入口
// ============================================================================

export default function (pi: ExtensionAPI) {
	// ---- 1. bash 工具:自动应用全部修复 ----
	pi.on("tool_call", async (event, _ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		const cmd = event.input.command ?? "";
		const fixed = fixBashCommand(cmd);
		if (fixed !== cmd) event.input.command = fixed;
	});

	// ---- 1b. 用户 ! / !! 命令同样处理 ----
	pi.on("user_bash", (_event, _ctx) => {
		const local = createLocalBashOperations();
		return {
			operations: {
				exec: (command: string, cwd: string, options: unknown) =>
					local.exec(fixBashCommand(command), cwd, options),
			},
		};
	});
}
