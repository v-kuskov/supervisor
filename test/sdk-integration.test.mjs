import test from "node:test";
import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { GOAL } from "./helpers.mjs";
import { createSdkHarness } from "./sdk-helpers.mjs";

function goalCall() {
	return fauxAssistantMessage(
		fauxToolCall("goal", GOAL, { id: "goal-call" }),
		{ stopReason: "toolUse" },
	);
}

function reviewCall(name, args = {}) {
	return fauxAssistantMessage(
		fauxToolCall(name, args, { id: `review-${name}` }),
		{ stopReason: "toolUse" },
	);
}

function expectModel(modelId, respond) {
	return (context, options, state, model) => {
		assert.equal(model.id, modelId);
		return respond(context, options);
	};
}

function reviewerDecision(decision, reviewerOptions) {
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
		return decision();
	});
}

test("SDK session: a completed turn is reviewed at low reasoning and done disarms", async (t) => {
	const h = await createSdkHarness(t);
	const reviewerOptions = [];
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => fauxAssistantMessage("Implemented the goal.")),
		reviewerDecision(() => reviewCall("done"), reviewerOptions),
	]);

	await h.session.prompt("Arm the goal and implement it.");
	await h.session.waitForIdle();

	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low"]);
	assert.equal(h.goalExists(), false);
	assert.equal(h.faux.getPendingResponseCount(), 0);
	assert.deepEqual(h.extensionErrors, []);
});

test("SDK session: continue injects unfinished work, runs another turn, then done disarms", async (t) => {
	const h = await createSdkHarness(t);
	const reviewerOptions = [];
	const unfinishedWork = "Add the missing regression test";
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => fauxAssistantMessage("Initial implementation.")),
		reviewerDecision(
			() => reviewCall("continue", { unfinishedWork }),
			reviewerOptions,
		),
		expectModel("main", (context) => {
			const injected = context.messages.find((message) =>
				message.role === "user" &&
				message.content.some((block) => block.type === "text" && block.text === unfinishedWork)
			);
			assert.ok(injected, "continuation reaches the next main-model request as a user message");
			return fauxAssistantMessage("Added the regression test.");
		}),
		reviewerDecision(() => reviewCall("done"), reviewerOptions),
	]);

	await h.session.prompt("Arm the goal and implement it.");
	await h.session.waitForIdle();

	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low", "low"]);
	assert.equal(h.goalExists(), false);
	assert.equal(h.faux.getPendingResponseCount(), 0);
	assert.ok(h.session.messages.some((message) =>
		message.role === "custom" &&
		message.customType === "supervisor" &&
		message.content === unfinishedWork
	));
	assert.deepEqual(h.extensionErrors, []);
});
