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

async function selectMarkdownFile(ctx: ExtensionCommandContext, files: string[]): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
		const searchInput = new Input();
		const listContainer = new Container();
		let selectList: SelectList | undefined;

		const updateList = (query: string) => {
			listContainer.clear();
			const matches = query ? fuzzyFilter(files, query, (file) => file) : files;
			if (matches.length === 0) {
				selectList = undefined;
				listContainer.addChild(new Text(theme.fg("muted", "  No matching Markdown files"), 0, 0));
				return;
			}
			const items: SelectItem[] = matches.map((file) => ({ value: file, label: file }));
			const list = new SelectList(items, 10, getSelectListTheme());
			list.onSelect = (item) => done(item.value);
			list.onCancel = () => done(undefined);
			selectList = list;
			listContainer.addChild(list);
		};

		class MarkdownFileSelector extends Container implements Focusable {
			private isFocused = false;

			constructor() {
				super();
				this.addChild(new DynamicBorder());
				this.addChild(new Spacer(1));
				this.addChild(new Text(theme.fg("accent", theme.bold("Queue Markdown file")), 1, 0));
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

		return new MarkdownFileSelector();
	});
}

export default function (pi: ExtensionAPI) {
	let currentCwd = process.cwd();
	let pending: string[] = [];

	pi.on("session_start", (_event, ctx) => {
		currentCwd = ctx.cwd;
	});

	pi.on("before_agent_start", () => {
		for (const message of pending.splice(0)) {
			pi.sendUserMessage(message, { deliverAs: "followUp", expandPromptTemplates: true });
		}
	});

	pi.registerCommand("queue", {
		description: "Queue bullet points from a Markdown file: /queue [file.md]",
		getArgumentCompletions: async (prefix) => {
			const files = await findMarkdownFiles(currentCwd);
			const query = prefix.trim().replace(/^@/, "");
			const matches = query ? fuzzyFilter(files, query, (file) => file) : files;
			return matches.length > 0 ? matches.map((file) => ({ value: file, label: file })) : null;
		},
		handler: async (args, ctx) => {
			currentCwd = ctx.cwd;
			let filePath = args.trim().replace(/^@/, "");
			if (!filePath) {
				if (!ctx.hasUI) {
					ctx.ui.notify("Usage: /queue <file.md>", "warning");
					return;
				}
				const files = await findMarkdownFiles(ctx.cwd);
				if (files.length === 0) {
					ctx.ui.notify("No Markdown files found.", "warning");
					return;
				}
				const selected = await selectMarkdownFile(ctx, files);
				if (!selected) return;
				filePath = selected;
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
