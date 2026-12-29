import { Type, type Static } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deleteGoal, readGoal, writeGoal, type Goal } from "./goal.ts";
import {
	lastAssistant,
	parseModelReference,
	reviewGoal,
} from "./reviewer.ts";

const MAX_CONTINUATIONS = 3;

const goalParameters = Type.Object(
	{
		goal: Type.String({ minLength: 1, description: "The substantive outcome to achieve." }),
		constraints: Type.String({
			description: "Constraints on the work; use an empty string when there are none.",
		}),
		definitionOfDone: Type.String({
			minLength: 1,
			description: "Observable conditions that must hold when the goal is complete.",
		}),
	},
	{ additionalProperties: false },
);

type GoalParameters = Static<typeof goalParameters>;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function warn(ctx: ExtensionContext, message: string): void {
	ctx.ui.notify(`Supervisor: ${message}`, "warning");
}

function toolText(text: string, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details: {},
		...(isError ? { isError: true } : {}),
	};
}

export default function supervisorExtension(pi: ExtensionAPI): void {
	let continuations = 0;

	pi.registerTool({
		name: "goal",
		label: "Set supervisor goal",
		description:
			"Arm the supervisor with a goal, constraints, and an observable definition of done. Replaces any existing goal.",
		parameters: goalParameters,
		async execute(_toolCallId, params: GoalParameters, _signal, _onUpdate, ctx) {
			const goal: Goal = {
				version: 1,
				goal: params.goal.trim(),
				constraints: params.constraints.trim(),
				definitionOfDone: params.definitionOfDone.trim(),
			};
			if (!goal.goal || !goal.definitionOfDone) {
				return toolText("Goal and definition of done must not be blank.", true);
			}
			try {
				await writeGoal(ctx.cwd, goal);
				continuations = 0;
				return toolText("Supervisor goal armed.");
			} catch (error) {
				return toolText(`Could not save supervisor goal: ${errorText(error)}`, true);
			}
		},
	});

	pi.registerCommand("supervisor", {
		description: "Show supervisor status, or disarm it with off or clear.",
		handler: async (args, ctx) => {
			const action = args.trim();
			if (action === "off" || action === "clear") {
				try {
					const deleted = await deleteGoal(ctx.cwd);
					continuations = 0;
					ctx.ui.notify(
						deleted ? "Supervisor disarmed." : "Supervisor is already disarmed.",
						"info",
					);
				} catch (error) {
					warn(ctx, `could not disarm the goal: ${errorText(error)}`);
				}
				return;
			}
			if (action) {
				warn(ctx, "usage: /supervisor, /supervisor off, or /supervisor clear");
				return;
			}

			const current = await readGoal(ctx.cwd);
			if (current.status === "missing") {
				ctx.ui.notify("Supervisor is disarmed.", "info");
			} else if (current.status === "invalid") {
				warn(ctx, `goal is malformed and was left untouched: ${current.reason}`);
			} else {
				ctx.ui.notify(
					`Supervisor is armed.\nGoal: ${current.goal.goal}\nConstraints: ${current.goal.constraints || "(none)"}\nDefinition of done: ${current.goal.definitionOfDone}`,
					"info",
				);
			}
		},
	});

	pi.on("session_start", () => {
		continuations = 0;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed" || ctx.signal?.aborted) return undefined;

		const current = await readGoal(ctx.cwd);
		if (current.status === "missing") return undefined;
		if (current.status === "invalid") {
			warn(ctx, `goal is malformed and was left untouched: ${current.reason}`);
			return undefined;
		}

		if (continuations >= MAX_CONTINUATIONS) {
			try {
				await deleteGoal(ctx.cwd);
				continuations = 0;
				ctx.ui.notify(
					`Supervisor reached the limit of ${MAX_CONTINUATIONS} automatic continuations. The goal was disarmed; handle any remaining work manually.`,
					"warning",
				);
			} catch (error) {
				warn(ctx, `continuation cap reached but the goal could not be disarmed: ${errorText(error)}`);
			}
			return undefined;
		}

		let settings: unknown;
		try {
			settings = pi.getSettings();
		} catch (error) {
			warn(ctx, `could not read settings; goal remains armed: ${errorText(error)}`);
			return undefined;
		}
		const reference = parseModelReference(settings);
		if (!reference) {
			warn(
				ctx,
				'top-level setting "supervisor" must be a nonempty "provider/modelId" string; goal remains armed',
			);
			return undefined;
		}
		const assistant = lastAssistant(event.context.llmMessages);
		if (!assistant) {
			warn(ctx, "no final assistant message was available; goal remains armed");
			return undefined;
		}

		const review = await reviewGoal(ctx, current.goal, assistant, reference);
		switch (review.status) {
			case "done": {
				try {
					await deleteGoal(ctx.cwd);
					continuations = 0;
				} catch (error) {
					warn(ctx, `review passed but the goal could not be disarmed: ${errorText(error)}`);
				}
				return undefined;
			}
			case "continue": {
				continuations += 1;
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "supervisor",
							content: review.content,
							display: true,
						},
					],
					continue: true,
				};
			}
			case "invalid":
				warn(ctx, `review output was invalid; goal remains armed: ${review.reason}`);
				return undefined;
			case "error":
				warn(ctx, `review failed; goal remains armed: ${review.reason}`);
				return undefined;
			case "aborted":
				warn(ctx, "review was aborted; goal remains armed");
				return undefined;
		}
	});
}
