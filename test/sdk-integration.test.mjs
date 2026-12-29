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

function reviewerVerdict(respond, reviewerOptions, reviewerContexts) {
	return expectModel("reviewer", (context, options) => {
		reviewerOptions.push(options);
		reviewerContexts?.push(context);
		const userMessages = context.messages.filter((message) => message.role === "user");
		assert.equal(userMessages.length, 1, "reviewer request has one user message");
		assert.equal(context.messages.some((message, index) =>
			message.role === "user" && context.messages[index - 1]?.role === "user"
		), false, "reviewer request has no consecutive user messages");
		const content = userMessages[0].content;
		assert.equal(Array.isArray(content), true);
		assert.equal(content.length, 3);
		assert.equal(content.every((block) => block.type === "text"), true);
		assert.match(content[0].text, /^Goal JSON:\n/);
		assert.match(content[1].text, /^Bounded work evidence JSON:\n/);
		assert.match(content[2].text, /Call the verdict tool exactly once\.$/);
		assert.equal(content.at(-1), content[2], "decision is the final text block");
		if (options?.reasoning !== "low") {
			return fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: `reviewer requires reasoning=low; received ${String(options?.reasoning)}`,
			});
		}
		return respond();
	});
}

function reviewEvidence(context) {
	const userMessages = context.messages.filter((message) => message.role === "user");
	assert.equal(userMessages.length, 1);
	const message = userMessages[0];
	assert.equal(Array.isArray(message.content), true);
	assert.equal(message.content.length, 3);
	const evidenceBlock = message.content[1];
	assert.equal(evidenceBlock.type, "text");
	const prefix = "Bounded work evidence JSON:\n";
	assert.equal(evidenceBlock.text.startsWith(prefix), true);
	return JSON.parse(evidenceBlock.text.slice(prefix.length));
}

test("SDK interactive session: a completed turn is reviewed at low reasoning and done disarms", async (t) => {
	const h = await createSdkHarness(t);
	const reviewerOptions = [];
	const reviewerContexts = [];
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => fauxAssistantMessage("Implemented the goal.")),
		reviewerVerdict(() => verdict("done"), reviewerOptions, reviewerContexts),
	]);

	await h.session.prompt("Arm the goal and implement it.");
	await h.session.waitForIdle();

	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low"]);
	assert.equal(reviewerContexts.length, 1);
	const evidence = reviewEvidence(reviewerContexts[0]);
	const goalEvent = evidence.events.find((event) => event.type === "tool" && event.toolName === "goal");
	assert.ok(goalEvent, "real goal tool call is included");
	assert.equal(goalEvent.toolCallId, "goal-call");
	assert.equal(goalEvent.arguments, JSON.stringify(GOAL));
	assert.equal(goalEvent.outcome, "success");
	assert.equal(goalEvent.result, "Supervisor goal armed.");
	assert.equal(goalEvent.pairing, "paired");
	assert.ok(evidence.events.some((event) =>
		event.type === "assistant_text" && event.text === "Implemented the goal."
	));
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
	const reviewerContexts = [];
	const instructions = "Add the missing regression test";
	h.faux.setResponses([
		goalCall(),
		expectModel("main", () => fauxAssistantMessage("Initial implementation.")),
		reviewerVerdict(() => verdict("need_work", instructions), reviewerOptions, reviewerContexts),
		expectModel("main", (context) => {
			const injected = context.messages.find((message) =>
				message.role === "user" &&
				message.content.some((block) => block.type === "text" && block.text === instructions)
			);
			assert.ok(injected, "continuation reaches the next main-model request as a user message");
			return fauxAssistantMessage("Added the regression test.");
		}),
		reviewerVerdict(() => verdict("done"), reviewerOptions, reviewerContexts),
	]);

	await h.session.prompt("Arm the goal and implement it.");
	await h.session.waitForIdle();

	assert.deepEqual(reviewerOptions.map((options) => options?.reasoning), ["low", "low"]);
	assert.equal(reviewerContexts.length, 2);
	const firstEvidence = reviewEvidence(reviewerContexts[0]);
	const secondEvidence = reviewEvidence(reviewerContexts[1]);
	assert.ok(firstEvidence.events.some((event) =>
		event.type === "assistant_text" && event.text === "Initial implementation."
	));
	assert.equal(firstEvidence.events.some((event) =>
		event.type === "assistant_text" && event.text === "Added the regression test."
	), false);
	for (const text of ["Initial implementation.", "Added the regression test."]) {
		assert.ok(secondEvidence.events.some((event) =>
			event.type === "assistant_text" && event.text === text
		), `second review includes ${text}`);
	}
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
