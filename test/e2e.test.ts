import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	discoverAndLoadExtensions,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { extractBulletPoints } from "../src/index.ts";

const execFileAsync = promisify(execFile);
const projectDirectory = fileURLToPath(new URL("..", import.meta.url));
const codingAgentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const cliPath = join(dirname(codingAgentEntry), "cli.js");

test("extractBulletPoints parses unordered bullets and ignores non-bullets", () => {
	const markdown = [
		"# Prompts",
		"",
		"Intro paragraph.",
		"",
		"- First item",
		"- Second item:",
		"  - nested detail",
		"* Third item with `code`",
		"+ Fourth item",
		"",
		"1. Ordered item",
		"",
		"```md",
		"- Not a bullet",
		"```",
	].join("\n");

	assert.deepEqual(extractBulletPoints(markdown), [
		"First item",
		"Second item:\n- nested detail",
		"Third item with `code`",
		"Fourth item",
	]);
});

test("/queue loads bullet points when streaming and when idle", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "pi-queue-test-"));
	t.after(() => rm(workspace, { recursive: true, force: true }));
	const agentDirectory = join(workspace, "agent");
	await mkdir(agentDirectory);
	await writeFile(join(workspace, "tasks.md"), "- First\n- Second\n- Third\n");

	const loaded = await discoverAndLoadExtensions([projectDirectory], workspace, agentDirectory);
	assert.deepEqual(loaded.errors, []);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDirectory, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const runner = new ExtensionRunner(
		loaded.extensions,
		loaded.runtime,
		workspace,
		SessionManager.inMemory(workspace),
		new ModelRegistry(modelRuntime),
	);

	let idle = false;
	const sent: Array<{ content: unknown; options: unknown }> = [];
	loaded.runtime.sendUserMessage = (content, options) => {
		sent.push({ content, options });
	};
	const command = runner.getCommand("queue");
	assert.ok(command);

	const ctx = runner.createCommandContext();
	ctx.isIdle = () => idle;

	await command.handler("@tasks.md", ctx);
	assert.deepEqual(sent, [
		{ content: "First", options: { deliverAs: "followUp", expandPromptTemplates: true } },
		{ content: "Second", options: { deliverAs: "followUp", expandPromptTemplates: true } },
		{ content: "Third", options: { deliverAs: "followUp", expandPromptTemplates: true } },
	]);

	sent.length = 0;
	idle = true;
	await command.handler("tasks.md", ctx);
	assert.deepEqual(sent, [{ content: "First", options: { deliverAs: "followUp", expandPromptTemplates: true } }]);

	await runner.emitBeforeAgentStart(
		{ messageType: "user", prompt: "First" },
		{
			cwd: workspace,
			skills: [],
			contextFiles: [],
			selectedTools: [],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			appendSystemPrompt: "",
		},
	);
	assert.deepEqual(sent, [
		{ content: "First", options: { deliverAs: "followUp", expandPromptTemplates: true } },
		{ content: "Second", options: { deliverAs: "followUp", expandPromptTemplates: true } },
		{ content: "Third", options: { deliverAs: "followUp", expandPromptTemplates: true } },
	]);
});

test("packs and loads the production package in Pi without provider credentials", { timeout: 120_000 }, async (t) => {
	const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-extension-e2e-"));
	t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
	const archiveDirectory = join(temporaryDirectory, "archive");
	const installDirectory = join(temporaryDirectory, "install");
	const agentDirectory = join(temporaryDirectory, "agent");
	await Promise.all([mkdir(archiveDirectory), mkdir(installDirectory), mkdir(agentDirectory)]);

	const npm = process.platform === "win32" ? "npm.cmd" : "npm";
	const { stdout: packOutput } = await execFileAsync(npm, ["pack", "--json", "--pack-destination", archiveDirectory], {
		cwd: projectDirectory,
		encoding: "utf8",
		env: process.env,
		timeout: 30_000,
	});
	const packed = (JSON.parse(packOutput) as Array<{ filename?: unknown; name?: unknown }>)[0];
	if (!packed || typeof packed.filename !== "string" || typeof packed.name !== "string") {
		assert.fail("npm pack returned no package name or archive filename");
	}
	const archivePath = join(archiveDirectory, packed.filename);

	await execFileAsync(
		npm,
		["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", "--omit=peer", archivePath],
		{
			cwd: installDirectory,
			encoding: "utf8",
			env: process.env,
			timeout: 60_000,
		},
	);

	const installedPackageDirectory = join(installDirectory, "node_modules", packed.name);
	const manifest = JSON.parse(await readFile(join(installedPackageDirectory, "package.json"), "utf8")) as {
		pi?: { extensions?: unknown };
	};
	assert.deepEqual(manifest.pi?.extensions, ["./src/index.ts"]);

	const { stderr } = await execFileAsync(
		process.execPath,
		[cliPath, "--no-session", "--no-extensions", "--extension", installedPackageDirectory, "--list-models"],
		{
			cwd: installDirectory,
			encoding: "utf8",
			env: {
				HOME: agentDirectory,
				PI_CODING_AGENT_DIR: agentDirectory,
				PI_OFFLINE: "1",
				USERPROFILE: agentDirectory,
			},
			timeout: 30_000,
		},
	);

	assert.doesNotMatch(stderr, /Failed to load extension|No API key|Authentication failed/i);
});
