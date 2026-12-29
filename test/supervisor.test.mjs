import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import {
	GOAL,
	MODEL_SETTING,
	assistant,
	verdict,
	createHarness,
	reviewCall,
	reviewError,
} from "./helpers.mjs";

test("registers the public interface and stays disarmed without a goal file", async (t) => {
	const h = createHarness(t);
	assert.deepEqual([...h.tools.keys()], ["goal"]);
	assert.match(h.tools.get("goal").description, /fails|infeasible|blocked/i);
	assert.match(h.tools.get("goal").description, /constraints/i);
	assert.deepEqual([...h.commands.keys()], ["supervisor"]);

	const result = await h.settle();
	assert.equal(result, undefined);
	assert.equal(h.findCalls.length, 0);
	assert.equal(h.modelCalls.length, 0);
	assert.equal(h.notifications.length, 0);
});

test("goal tool persists the versioned shape atomically and status reports it", async (t) => {
	const h = createHarness(t);
	const result = await h.setGoal({
		goal: "  Ship the feature  ",
		constraints: "  Keep it small  ",
		definitionOfDone: "  Tests pass  ",
	});
	assert.notEqual(result.isError, true);
	assert.deepEqual(h.readGoal(), {
		version: 1,
		goal: "Ship the feature",
		constraints: "Keep it small",
		definitionOfDone: "Tests pass",
	});
	assert.deepEqual(readdirSync(dirname(h.goalPath)), ["goal.json"]);

	const replacement = await h.setGoal({
		goal: "Ship the replacement",
		constraints: "Keep it small",
		definitionOfDone: "Replacement behavior passes",
	});
	assert.notEqual(replacement.isError, true);
	assert.equal(h.readGoal().goal, "Ship the replacement");
	assert.deepEqual(readdirSync(dirname(h.goalPath)), ["goal.json"]);

	await h.command();
	assert.equal(h.notifications.at(-1).type, "info");
	assert.match(h.notifications.at(-1).message, /Supervisor is armed/);
	assert.match(h.notifications.at(-1).message, /Ship the replacement/);
	assert.match(h.notifications.at(-1).message, /Replacement behavior passes/);
});

test("goal tool rejects blank required fields without arming", async (t) => {
	const h = createHarness(t);
	const result = await h.setGoal({ ...GOAL, goal: "   " });
	assert.equal(result.isError, true);
	assert.equal(h.goalExists(), false);
});

for (const action of ["off", "clear"]) {
	test(`/supervisor ${action} disarms by deleting the goal`, async (t) => {
		const h = createHarness(t);
		await h.setGoal();
		await h.command(action);
		assert.equal(h.goalExists(), false);
		assert.match(h.notifications.at(-1).message, /disarmed/);
		const result = await h.settle();
		assert.equal(result, undefined);
		assert.equal(h.modelCalls.length, 0);
	});
}

test("failed off leaves the continuation cap intact", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict("one"), verdict("two"));
	await h.settle();
	await h.settle();

	rmSync(h.goalPath);
	mkdirSync(h.goalPath);
	await h.command("off");
	assert.equal(h.notifications.at(-1).type, "warning");
	assert.match(h.notifications.at(-1).message, /could not disarm/);

	rmSync(h.goalPath, { recursive: true });
	h.armDirect();
	h.queue(verdict("three"), verdict("four"));
	const third = await h.settle();
	assert.equal(third.continue, true);
	const capped = await h.settle();
	assert.equal(capped, undefined);
	assert.equal(h.modelCalls.length, 3);
	assert.equal(h.goalExists(), false);
});

test("an empty verdict disarms without requesting another turn", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict());

	const result = await h.settle();
	assert.equal(result, undefined);
	assert.equal(h.goalExists(), false);
	assert.equal(h.modelCalls.length, 1);
});

test("terminal failure instructions disarm without demanding workarounds", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict());
	const result = await h.settle({
		context: {
			contextEntries: [],
			contextMessages: [],
			llmMessages: [
				{ role: "user", content: "Attempt the goal", timestamp: 1 },
				assistant("The goal is infeasible under the stated constraints; I stopped rather than bypassing them."),
			],
			pendingMessages: [],
			canContinue: false,
		},
	});
	assert.equal(result, undefined);
	assert.equal(h.goalExists(), false);
	const { context } = h.modelCalls[0];
	assert.match(context.systemPrompt, /terminal outcome/);
	assert.match(context.systemPrompt, /failed|infeasible/);
	assert.match(context.systemPrompt, /at any cost|hacky workarounds/);
	assert.match(context.systemPrompt, /feasible substantive work/);
	assert.match(context.tools[0].description, /terminal failure|infeasible/);
});

test("a verdict with unfinished work preserves entries, injects a user-role message, and requests a turn", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict("  Add the missing regression test  "));
	const existing = { type: "custom", customType: "existing", data: { value: 1 } };

	const result = await h.settle({ entries: [existing] });
	assert.equal(result.continue, true);
	assert.deepEqual(result.entries[0], existing);
	assert.equal(result.entries.length, 2);
	const injected = result.entries[1];
	assert.deepEqual(injected, {
		type: "custom_message",
		customType: "supervisor",
		content: "Add the missing regression test",
		display: true,
	});
	assert.equal(h.goalExists(), true);

	const llmMessages = convertToLlm([
		{
			role: "custom",
			customType: injected.customType,
			content: injected.content,
			display: injected.display,
			timestamp: Date.now(),
		},
	]);
	assert.equal(llmMessages.length, 1);
	assert.equal(llmMessages[0].role, "user");
	assert.deepEqual(llmMessages[0].content, [
		{ type: "text", text: "Add the missing regression test" },
	]);
});

test("blank verdict work and malformed reviewer output leave the goal armed", async (t) => {
	for (const [name, review] of [
		["blank verdict work", verdict("   ")],
		["prose instead of a tool", assistant("Looks finished")],
		["verdict with extra arguments", reviewCall("verdict", { reason: "finished" })],
		["unknown tool", reviewCall("inspect", {})],
	]) {
		await t.test(name, async (t) => {
			const h = createHarness(t);
			await h.setGoal();
			h.queue(review);
			const result = await h.settle();
			assert.equal(result, undefined);
			assert.equal(h.goalExists(), true);
			assert.equal(h.notifications.at(-1).type, "warning");
			assert.match(h.notifications.at(-1).message, /goal remains armed/);
		});
	}
});

test("rejected and resolved-error reviewer responses do not continue", async (t) => {
	for (const [name, review] of [
		["rejected stream", new Error("network down")],
		["resolved error message", reviewError("RouterAI rejected request")],
	]) {
		await t.test(name, async (t) => {
			const h = createHarness(t);
			await h.setGoal();
			h.queue(review);
			const result = await h.settle();
			assert.equal(result, undefined);
			assert.equal(h.goalExists(), true);
			assert.equal(h.notifications.at(-1).type, "warning");
			assert.match(h.notifications.at(-1).message, /review failed/);
		});
	}
});

test("an aborted review leaves the goal armed and does not continue", async (t) => {
	const controller = new AbortController();
	const h = createHarness(t, { signal: controller.signal });
	await h.setGoal();
	h.queue(() => {
		controller.abort();
		return verdict("Finish the remaining work");
	});

	const result = await h.settle();
	assert.equal(result, undefined);
	assert.equal(h.goalExists(), true);
	assert.match(h.notifications.at(-1).message, /aborted/);
});

test("non-completed outcomes never invoke the reviewer", async (t) => {
	for (const outcome of ["error", "aborted"]) {
		await t.test(outcome, async (t) => {
			const h = createHarness(t);
			await h.setGoal();
			const result = await h.settle({ outcome });
			assert.equal(result, undefined);
			assert.equal(h.goalExists(), true);
			assert.equal(h.modelCalls.length, 0);
		});
	}
});

test("malformed goal files warn and remain byte-for-byte untouched", async (t) => {
	for (const source of [
		"{not json",
		JSON.stringify({ version: 1, goal: "x", constraints: "", definitionOfDone: "y", extra: true }),
	]) {
		await t.test(source.slice(0, 30), async (t) => {
			const h = createHarness(t);
			h.writeRawGoal(source);
			const result = await h.settle();
			assert.equal(result, undefined);
			assert.equal(readFileSync(h.goalPath, "utf8"), source);
			assert.equal(h.modelCalls.length, 0);
			assert.equal(h.notifications.at(-1).type, "warning");
			assert.match(h.notifications.at(-1).message, /left untouched/);

			await h.command();
			assert.equal(readFileSync(h.goalPath, "utf8"), source);
			assert.match(h.notifications.at(-1).message, /left untouched/);
		});
	}
});

test("missing or malformed model configuration warns and leaves the goal armed", async (t) => {
	for (const settings of [{}, { supervisor: 42 }, { supervisor: "routerai" }]) {
		await t.test(JSON.stringify(settings), async (t) => {
			const h = createHarness(t, { settings });
			await h.setGoal();
			const result = await h.settle();
			assert.equal(result, undefined);
			assert.equal(h.goalExists(), true);
			assert.equal(h.findCalls.length, 0);
			assert.equal(h.modelCalls.length, 0);
			assert.match(h.notifications.at(-1).message, /provider\/modelId/);
		});
	}
});

test("a settings failure warns without a review or continuation", async (t) => {
	const h = createHarness(t, { settingsError: new Error("settings unavailable") });
	await h.setGoal();
	const result = await h.settle();
	assert.equal(result, undefined);
	assert.equal(h.goalExists(), true);
	assert.equal(h.findCalls.length, 0);
	assert.equal(h.modelCalls.length, 0);
	assert.equal(h.notifications.at(-1).type, "warning");
	assert.match(h.notifications.at(-1).message, /could not read settings/);
	assert.match(h.notifications.at(-1).message, /settings unavailable/);
});

test("a missing final assistant message warns without a review or continuation", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	const result = await h.settle({
		context: {
			contextEntries: [],
			contextMessages: [],
			llmMessages: [{ role: "user", content: "Request only", timestamp: 1 }],
			pendingMessages: [],
			canContinue: false,
		},
	});
	assert.equal(result, undefined);
	assert.equal(h.goalExists(), true);
	assert.equal(h.findCalls.length, 0);
	assert.equal(h.modelCalls.length, 0);
	assert.equal(h.notifications.at(-1).type, "warning");
	assert.match(h.notifications.at(-1).message, /no final assistant message/);
	assert.match(h.notifications.at(-1).message, /goal remains armed/);
});

test("an unresolved configured model warns without a review or continuation", async (t) => {
	const h = createHarness(t, { modelFound: false });
	await h.setGoal();
	const result = await h.settle();
	assert.equal(result, undefined);
	assert.equal(h.goalExists(), true);
	assert.equal(h.modelCalls.length, 0);
	assert.match(h.notifications.at(-1).message, /not registered/);
});

test("model settings split at the first slash", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict());
	await h.settle();
	assert.deepEqual(h.findCalls, [
		{ provider: "routerai", modelId: "mistralai/mistral-5-nano" },
	]);
	assert.equal(MODEL_SETTING, "routerai/mistralai/mistral-5-nano");
});

test("review contains only the goal and final assistant text with one verdict tool", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict());
	const finalAssistant = assistant("Final answer", [
		{ type: "thinking", thinking: "private reasoning marker" },
		{
			type: "toolCall",
			id: "repository-call",
			name: "read",
			arguments: { path: "private-file-marker" },
		},
	]);
	Object.assign(finalAssistant, {
		api: "google-generative-ai",
		provider: "private-provider",
		model: "private-model",
		responseId: "private-response-marker",
		providerThinkingLevel: "private-thinking-marker",
		diagnostics: [{ type: "private", message: "private-diagnostic-marker" }],
	});
	finalAssistant.content[0].textSignature = "private-signature-marker";
	const messages = [
		{ role: "system", content: "earlier system marker", timestamp: 0 },
		{ role: "user", content: "earlier user marker", timestamp: 1 },
		assistant("older assistant marker"),
		{
			role: "toolResult",
			toolCallId: "old-tool",
			toolName: "read",
			content: [{ type: "text", text: "tool output marker" }],
			isError: false,
			timestamp: 2,
		},
		{ role: "user", content: "latest user marker", timestamp: 3 },
		finalAssistant,
	];

	await h.settle({
		context: {
			contextEntries: [],
			contextMessages: [],
			llmMessages: messages,
			pendingMessages: [],
			canContinue: false,
		},
	});
	assert.equal(h.modelCalls.length, 1);
	const { context, options } = h.modelCalls[0];
	assert.equal(context.messages.length, 3);
	assert.equal(context.messages[0].role, "user");
	assert.deepEqual(JSON.parse(context.messages[0].content), GOAL);
	assert.equal(context.messages[1].role, "assistant");
	assert.deepEqual(context.messages[1].content, [{ type: "text", text: "Final answer" }]);
	assert.equal(context.messages[1].api, "openai-completions");
	assert.equal(context.messages[1].provider, "routerai");
	assert.equal(context.messages[1].model, "mistralai/mistral-5-nano");
	assert.deepEqual(Object.keys(context.messages[1]).sort(), [
		"api",
		"content",
		"model",
		"provider",
		"role",
		"stopReason",
		"timestamp",
		"usage",
	]);
	assert.equal(context.messages[2].role, "user");
	assert.equal(
		context.messages[2].content,
		"Review the assistant message above against the supplied goal. Call exactly one decision tool.",
	);
	assert.deepEqual(context.tools.map((tool) => tool.name), ["verdict"]);
	assert.equal(context.tools[0].parameters.type, "object");
	assert.equal(context.tools[0].parameters.additionalProperties, false);
	assert.deepEqual(context.tools[0].parameters.required, []);
	assert.equal(context.tools[0].parameters.properties.unfinishedWork.type, "string");
	assert.equal(context.tools[0].parameters.properties.unfinishedWork.minLength, 1);
	const serialized = JSON.stringify(context);
	for (const marker of [
		"earlier system marker",
		"earlier user marker",
		"older assistant marker",
		"tool output marker",
		"latest user marker",
		"private reasoning marker",
		"private-file-marker",
		"private-response-marker",
		"private-thinking-marker",
		"private-diagnostic-marker",
		"private-signature-marker",
		"private-provider",
		"private-model",
	]) {
		assert.equal(serialized.includes(marker), false, marker);
	}
	assert.equal(options.reasoning, "low");
	assert.equal(Object.hasOwn(options, "thinkingBudgets"), false);
	assert.equal(Object.hasOwn(options, "toolChoice"), false);
	assert.match(context.systemPrompt, /Do not inspect files/);
	assert.match(context.systemPrompt, /Do not nitpick wording/);
});

test("three valid continuations are allowed; the next settle disarms without review", async (t) => {
	const h = createHarness(t);
	await h.setGoal();
	h.queue(verdict("one"), verdict("two"), verdict("three"));

	for (let index = 0; index < 3; index += 1) {
		const result = await h.settle();
		assert.equal(result.continue, true);
		assert.equal(h.goalExists(), true);
	}
	assert.equal(h.modelCalls.length, 3);

	const capped = await h.settle();
	assert.equal(capped, undefined);
	assert.equal(h.modelCalls.length, 3, "cap path does not call the reviewer");
	assert.equal(h.goalExists(), false);
	assert.match(h.notifications.at(-1).message, /limit of 3/);
	assert.match(h.notifications.at(-1).message, /disarmed/);
});

test("a successful new goal and session start reset the continuation cap", async (t) => {
	for (const reset of ["new goal", "session start"]) {
		await t.test(reset, async (t) => {
			const h = createHarness(t);
			await h.setGoal();
			h.queue(
				verdict("one"),
				verdict("two"),
				verdict("three"),
				verdict("four"),
				verdict("five"),
			);
			await h.settle();
			await h.settle();
			if (reset === "new goal") {
				await h.setGoal({ ...GOAL, goal: "Replacement goal" });
			} else {
				h.sessionStart();
			}

			for (let index = 0; index < 3; index += 1) {
				const result = await h.settle();
				assert.equal(result.continue, true);
			}
			assert.equal(h.modelCalls.length, 5);
			assert.equal(h.goalExists(), true);
			const capped = await h.settle();
			assert.equal(capped, undefined);
			assert.equal(h.modelCalls.length, 5);
			assert.equal(h.goalExists(), false);
		});
	}
});

test("off and an empty verdict reset the cap even if a goal file is later restored externally", async (t) => {
	for (const reset of ["off", "verdict"]) {
		await t.test(reset, async (t) => {
			const h = createHarness(t);
			await h.setGoal();
			h.queue(
				verdict("one"),
				verdict("two"),
				...(reset === "verdict" ? [verdict()] : []),
				verdict("three"),
				verdict("four"),
				verdict("five"),
			);
			await h.settle();
			await h.settle();
			if (reset === "off") {
				await h.command("off");
			} else {
				const result = await h.settle();
				assert.equal(result, undefined);
			}
			assert.equal(h.goalExists(), false);
			h.armDirect();

			for (let index = 0; index < 3; index += 1) {
				const result = await h.settle();
				assert.equal(result.continue, true);
			}
			assert.equal(h.goalExists(), true);
			const capped = await h.settle();
			assert.equal(capped, undefined);
			assert.equal(h.goalExists(), false);
		});
	}
});
