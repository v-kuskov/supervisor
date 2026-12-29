import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import supervisorExtension from "../src/index.ts";
import { goalFilePath } from "../src/goal.ts";

const scratch = fileURLToPath(new URL("../.scratch/", import.meta.url));
mkdirSync(scratch, { recursive: true });

export const GOAL = {
	goal: "Ship the feature",
	constraints: "Keep the change small",
	definitionOfDone: "Behavior tests and typechecking pass",
};

export const MODEL_SETTING = "routerai/mistralai/mistral-5-nano";

export function assistant(text, extraContent = [], stopReason = "stop") {
	return {
		role: "assistant",
		content: [{ type: "text", text }, ...extraContent],
		api: "openai-completions",
		provider: "routerai",
		model: "mistralai/mistral-5-nano",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	};
}

export function reviewCall(name, args = {}, stopReason = "toolUse") {
	return assistant(
		"",
		[{ type: "toolCall", id: "review-call", name, arguments: args }],
		stopReason,
	);
}

export function reviewError(message = "provider failed") {
	return { ...assistant("", [], "error"), errorMessage: message };
}

export function verdict(result, instructions) {
	return reviewCall("verdict", {
		result,
		...(instructions === undefined ? {} : { instructions }),
	});
}

export function createHarness(t, options = {}) {
	const cwd = mkdtempSync(join(scratch, "supervisor-test-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));

	const tools = new Map();
	const commands = new Map();
	const handlers = new Map();
	const notifications = [];
	const modelCalls = [];
	const findCalls = [];
	const reviews = [];
	const settings = options.settings === undefined
		? { supervisor: MODEL_SETTING }
		: options.settings;

	const pi = {
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name, command) {
			commands.set(name, command);
		},
		on(event, handler) {
			const registered = handlers.get(event) ?? [];
			registered.push(handler);
			handlers.set(event, registered);
		},
		getSettings() {
			if (options.settingsError) throw options.settingsError;
			return structuredClone(settings);
		},
	};
	supervisorExtension(pi);

	const ctx = {
		cwd,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		signal: options.signal,
		ui: {
			notify(message, type = "info") {
				notifications.push({ message, type });
			},
		},
		modelRegistry: {
			find(provider, modelId) {
				findCalls.push({ provider, modelId });
				if (options.modelFound === false) return undefined;
				return {
					id: modelId,
					provider,
					api: "openai-completions",
				};
			},
			streamSimple(model, context, requestOptions) {
				const call = { model, context, options: requestOptions };
				modelCalls.push(call);
				return {
					async result() {
						assert.ok(reviews.length > 0, "unexpected reviewer call");
						const review = reviews.shift();
						if (typeof review === "function") return review(call);
						if (review instanceof Error) throw review;
						return review;
					},
				};
			},
		},
	};

	function sessionStart() {
		const handler = handlers.get("session_start")?.[0];
		assert.ok(handler, "session_start handler is registered");
		return handler({ type: "session_start", reason: "reload" }, ctx);
	}
	if (options.autoStart !== false) sessionStart();

	function settleEvent(overrides = {}) {
		return {
			type: "agent_before_settle",
			outcome: "completed",
			entries: [],
			continue: false,
			context: {
				contextEntries: [],
				contextMessages: [],
				llmMessages: [
					{ role: "user", content: "Earlier request", timestamp: 1 },
					assistant("Final answer"),
				],
				pendingMessages: [],
				canContinue: false,
			},
			...overrides,
		};
	}

	return {
		cwd,
		ctx,
		tools,
		commands,
		handlers,
		notifications,
		modelCalls,
		findCalls,
		goalPath: goalFilePath(cwd),
		goalExists: () => existsSync(goalFilePath(cwd)),
		readGoal: () => JSON.parse(readFileSync(goalFilePath(cwd), "utf8")),
		writeRawGoal(source) {
			const path = goalFilePath(cwd);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, source, "utf8");
		},
		armDirect(goal = GOAL) {
			this.writeRawGoal(`${JSON.stringify({ version: 1, ...goal }, null, 2)}\n`);
		},
		queue(...responses) {
			reviews.push(...responses);
		},
		async setGoal(params = GOAL) {
			const tool = tools.get("goal");
			assert.ok(tool, "goal tool is registered");
			return tool.execute(
				"goal-call",
				{ constraints: "", ...params },
				undefined,
				undefined,
				ctx,
			);
		},
		async command(args = "") {
			const command = commands.get("supervisor");
			assert.ok(command, "supervisor command is registered");
			return command.handler(args, ctx);
		},
		async settle(overrides = {}) {
			const handler = handlers.get("agent_before_settle")?.[0];
			assert.ok(handler, "agent_before_settle handler is registered");
			return handler(settleEvent(overrides), ctx);
		},
		sessionStart,
	};
}
