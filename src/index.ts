import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	createFindTool,
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
	getSelectListTheme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	Input,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { marked, type Tokens } from "marked";

const PASTE_OPTION = "__paste__";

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

async function findMarkdownFiles(cwd: string): Promise<string[]> {
	const result = await createFindTool(cwd).execute("queue-find", { pattern: "**/*.md" });
	const text = result.content.find((part) => part.type === "text")?.text ?? "";
	if (!text || text === "No files found matching pattern") return [];
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("["));
}

async function selectSource(ctx: ExtensionCommandContext, files: string[]): Promise<string | undefined> {
	const allItems: SelectItem[] = [
		{ value: PASTE_OPTION, label: "Paste bullet points", description: "open editor" },
		...files.map((file) => ({ value: file, label: file })),
	];

	return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
		const searchInput = new Input();
		const listContainer = new Container();
		let selectList: SelectList | undefined;

		const updateList = (query: string) => {
			listContainer.clear();
			const matches = query ? fuzzyFilter(allItems, query, (item) => item.label) : allItems;
			if (matches.length === 0) {
				selectList = undefined;
				listContainer.addChild(new Text(theme.fg("muted", "  No matching Markdown files"), 0, 0));
				return;
			}
			const list = new SelectList(matches, 10, getSelectListTheme());
			list.onSelect = (item) => done(item.value);
			list.onCancel = () => done(undefined);
			selectList = list;
			listContainer.addChild(list);
		};

		class QueueSourceSelector extends Container implements Focusable {
			private isFocused = false;

			constructor() {
				super();
				this.addChild(new DynamicBorder());
				this.addChild(new Spacer(1));
				this.addChild(new Text(theme.fg("accent", theme.bold("Queue Markdown")), 1, 0));
				this.addChild(new Spacer(1));
				this.addChild(searchInput);
				this.addChild(new Spacer(1));
				this.addChild(listContainer);
				this.addChild(new Spacer(1));
				this.addChild(new DynamicBorder());
				updateList("");
			}

			get focused(): boolean {
				return this.isFocused;
			}

			set focused(value: boolean) {
				this.isFocused = value;
				searchInput.focused = value;
			}

			handleInput(data: string): void {
				if (keybindings.matches(data, "tui.select.cancel")) {
					done(undefined);
					return;
				}
				if (
					keybindings.matches(data, "tui.select.up") ||
					keybindings.matches(data, "tui.select.down") ||
					keybindings.matches(data, "tui.select.confirm")
				) {
					selectList?.handleInput(data);
					tui.requestRender();
					return;
				}
				const previous = searchInput.getValue();
				searchInput.handleInput(data);
				const next = searchInput.getValue();
				if (next !== previous) updateList(next);
				tui.requestRender();
			}
		}

		return new QueueSourceSelector();
	});
}

export default function (pi: ExtensionAPI) {
	let currentCwd = process.cwd();
	let pending: string[] = [];

	const enqueueBullets = (ctx: ExtensionCommandContext, markdown: string, source: string) => {
		const bullets = extractBulletPoints(markdown);
		if (bullets.length === 0) {
			ctx.ui.notify(`No bullet points found in ${source}`, "warning");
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
		ctx.ui.notify(`Queued ${bullets.length} message(s) from ${source}`, "info");
	};

	pi.on("session_start", (_event, ctx) => {
		currentCwd = ctx.cwd;
	});

	pi.on("before_agent_start", () => {
		for (const message of pending.splice(0)) {
			pi.sendUserMessage(message, { deliverAs: "followUp", expandPromptTemplates: true });
		}
	});

	pi.registerCommand("queue", {
		description: "Queue Markdown bullet points from a file or pasted text: /queue [paste|file.md]",
		getArgumentCompletions: async (prefix) => {
			const files = await findMarkdownFiles(currentCwd);
			const candidates = [
				{ value: "paste", label: "paste", description: "Paste bullet points in editor" },
				...files.map((file) => ({ value: file, label: file })),
			];
			const query = prefix.trim().replace(/^@/, "");
			const matches = query ? fuzzyFilter(candidates, query, (item) => item.label) : candidates;
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			currentCwd = ctx.cwd;
			const trimmed = args.trim();

			if (trimmed && extractBulletPoints(trimmed).length > 0) {
				enqueueBullets(ctx, trimmed, "input");
				return;
			}

			let choice = trimmed.replace(/^@/, "");
			if (!choice) {
				if (!ctx.hasUI) {
					ctx.ui.notify("Usage: /queue [paste|file.md]", "warning");
					return;
				}
				const files = await findMarkdownFiles(ctx.cwd);
				choice = files.length > 0 ? ((await selectSource(ctx, files)) ?? "") : PASTE_OPTION;
				if (!choice) return;
			}

			if (choice === "paste" || choice === PASTE_OPTION) {
				if (!ctx.hasUI) {
					ctx.ui.notify("Paste mode requires interactive UI.", "warning");
					return;
				}
				const pasted = await ctx.ui.editor("Paste bullet points to queue");
				if (!pasted?.trim()) return;
				enqueueBullets(ctx, pasted, "pasted text");
				return;
			}

			const content = await readFile(resolve(ctx.cwd, choice), "utf8");
			enqueueBullets(ctx, content, choice);
		},
	});
}
