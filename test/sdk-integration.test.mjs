import test from "node:test";
import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { GOAL, verdict } from "./helpers.mjs";
import { writeGoal } from "../src/goal.ts";
import { createSdkHarness } from "./sdk-helpers.mjs";

function goalCall() {
	return fauxAssistantMessage(
		fauxToolCall("goal", GOAL, { id: "goal-call" }),
		{ stopReason: "toolUse" },
	);
}

function expectModel(modelId, respond) {
	return (context, options, state, model) => {
		assert.equal(model.id, modelId);
		return respond(context, options);
	};
}

function reviewerVerdict(respond, reviewerOptions) {
	return expectModel("reviewer", (context, options) => {
		reviewerOptions.push(options);
		assert.equal(
			context.messages.at(-1)?.role,
			"user",
			"review request must end with a user decision instruction",
		);
		if (options?.reasoning !== "low") {
			return fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: `reviewer requires reasoning=low; received ${String(options?.reasoning)}`,
			});
		}
		return respond();
	});
}

test("SDK interactive session: a completed turn is reviewed at low reasoning and done disarms", async (t) => {
	const h = await createSdkHarness(t);
	const reviewerOptions = [];
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => fauxAssistantMessage("Implemented the goal.")),
		reviewerVerdict(() => verdict("done"), reviewerOptions),
	]);

	await h.session.prompt("Arm the goal and implement it.");
	await h.session.waitForIdle();

	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low"]);
	assert.equal(h.goalExists(), false);
	assert.equal(h.faux.getPendingResponseCount(), 0);
	assert.deepEqual(h.extensionErrors, []);
});

test("SDK interactive session: failed disarms without another main turn", async (t) => {
	const h = await createSdkHarness(t);
	const reviewerOptions = [];
	let mainTurns = 0;
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => {
			mainTurns += 1;
			return fauxAssistantMessage("The goal is infeasible under the stated constraints.");
		}),
		reviewerVerdict(() => verdict("failed"), reviewerOptions),
	]);

	await h.session.prompt("Arm the goal and attempt it.");
	await h.session.waitForIdle();

	assert.equal(mainTurns, 1);
	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low"]);
	assert.equal(h.goalExists(), false);
	assert.equal(h.faux.getPendingResponseCount(), 0);
	assert.equal(h.session.messages.some((message) =>
		message.role === "custom" && message.customType === "supervisor"
	), false);
	assert.deepEqual(h.extensionErrors, []);
});

test("SDK interactive session: need_work injects instructions, runs another turn, then done disarms", async (t) => {
	const h = await createSdkHarness(t);
	const reviewerOptions = [];
	const instructions = "Add the missing regression test";
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => fauxAssistantMessage("Initial implementation.")),
		reviewerVerdict(() => verdict("need_work", instructions), reviewerOptions),
		expectModel("main", (context) => {
			const injected = context.messages.find((message) =>
				message.role === "user" &&
				message.content.some((block) => block.type === "text" && block.text === instructions)
			);
			assert.ok(injected, "continuation reaches the next main-model request as a user message");
			return fauxAssistantMessage("Added the regression test.");
		}),
		reviewerVerdict(() => verdict("done"), reviewerOptions),
	]);

	await h.session.prompt("Arm the goal and implement it.");
	await h.session.waitForIdle();

	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low", "low"]);
	assert.equal(h.goalExists(), false);
	assert.equal(h.faux.getPendingResponseCount(), 0);
	assert.ok(h.session.messages.some((message) =>
		message.role === "custom" &&
		message.customType === "supervisor" &&
		message.content === instructions
	));
	assert.deepEqual(h.extensionErrors, []);
});

test("SDK subagent-like session: default print/no-UI binding exposes no goal and does not review", async (t) => {
	const h = await createSdkHarness(t, { interactive: false });
	assert.equal(h.session.getAllTools().some((tool) => tool.name === "goal"), false);
	assert.equal(h.session.getActiveToolNames().includes("goal"), false);
	await writeGoal(h.cwd, { version: 1, ...GOAL });
	h.faux.setResponses([
		expectModel("main", () => fauxAssistantMessage("Child session answer.")),
	]);

	await h.session.prompt("Work in a child session.");
	await h.session.waitForIdle();

	assert.equal(h.goalExists(), true);
	assert.equal(h.faux.getPendingResponseCount(), 0);
	assert.deepEqual(h.extensionErrors, []);
});
