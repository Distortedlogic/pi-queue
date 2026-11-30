import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { marked, type Tokens } from "marked";

export function extractBulletPoints(markdown: string): string[] {
	const bullets: string[] = [];
	for (const token of marked.lexer(markdown)) {
		if (token.type !== "list" || token.ordered) continue;
		for (const item of (token as Tokens.List).items) {
			const text = item.text.trim();
			if (text) bullets.push(text);
		}
	}
	return bullets;
}

export default function (pi: ExtensionAPI) {
	let pending: string[] = [];

	pi.on("before_agent_start", () => {
		for (const message of pending.splice(0)) {
			pi.sendUserMessage(message, { deliverAs: "followUp", expandPromptTemplates: true });
		}
	});

	pi.registerCommand("queue", {
		description: "Queue bullet points from a Markdown file: /queue <file.md>",
		handler: async (args, ctx) => {
			const filePath = args.trim().replace(/^@/, "");
			if (!filePath) {
				ctx.ui.notify("Usage: /queue <file.md>", "warning");
				return;
			}

			const bullets = extractBulletPoints(await readFile(resolve(ctx.cwd, filePath), "utf8"));
			if (bullets.length === 0) {
				ctx.ui.notify(`No bullet points found in ${filePath}`, "warning");
				return;
			}

			if (ctx.isIdle()) {
				const [first, ...rest] = bullets;
				pending = rest;
				pi.sendUserMessage(first, { deliverAs: "followUp", expandPromptTemplates: true });
			} else {
				for (const bullet of bullets) {
					pi.sendUserMessage(bullet, { deliverAs: "followUp", expandPromptTemplates: true });
				}
			}

			ctx.ui.notify(`Queued ${bullets.length} message(s) from ${filePath}`, "info");
		},
	});
}
