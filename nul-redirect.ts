/**
 * Windows NUL Device Redirect Fix
 *
 * Prevents the agent from accidentally creating a "nul" file on Windows.
 *
 * Problem: When the AI uses ">nul" or "2>nul" in bash commands on Windows
 * (Git Bash / MSYS2), the shell sometimes creates a literal file named "nul"
 * in the current working directory instead of redirecting to the NUL device.
 *
 * Fix: Automatically rewrites ">nul", "2>nul", "&>nul" (and variants with
 * spaces or uppercase) to ">/dev/null", "2>/dev/null", "&>/dev/null".
 *
 * Also adds a prompt guideline so the AI learns to prefer "/dev/null".
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Matches redirection targets like: >nul, 2>nul, &>nul, > NUL, 2> Nul, etc.
// Captures the redirect operator (e.g. ">", "2>", "&>") and replaces "nul" with "/dev/null"
const NUL_REDIRECT_PATTERN = /(\d*[&>])\s*nul\b/gi;

export default function (pi: ExtensionAPI) {
	// ── Intercept and fix bash commands ──
	pi.on("tool_call", async (event, _ctx) => {
		if (event.toolName !== "bash") return;

		const command = event.input.command as string;
		if (!command) return;

		// Quick check: does the command contain "nul" as a word?
		if (!/\bnul\b/i.test(command)) return;

		const fixedCommand = command.replace(NUL_REDIRECT_PATTERN, "$1/dev/null");
		if (fixedCommand !== command) {
			// Mutate event.input in place to rewrite the command before execution
			event.input.command = fixedCommand;
		}
  });
}

	// ── Teach the AI: inject a system prompt guideline ──
/*
	pi.on("before_agent_start", async (event) => {
		return {
			systemPrompt:
				event.systemPrompt +
				"\n\n### Windows NUL Device\n" +
				"On Windows (Git Bash / MSYS2), never use \">nul\" or \"2>nul\" to suppress output — " +
				"this can create a file named \"nul\" in the current directory. " +
				"Always use \">/dev/null\" or \"2>/dev/null\" instead (they work on all platforms).",
		};
	});
}
 */
