import { Type, type Static } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deleteGoal, readGoal, writeGoal, type Goal } from "./goal.ts";
import { reviewGoal } from "./reviewer.ts";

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

function isInteractive(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.hasUI;
}

function toolText(text: string, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details: {},
		...(isError ? { isError: true } : {}),
	};
}

export default function supervisorExtension(pi: ExtensionAPI): void {
	let interactive = false;

	function registerInteractiveInterface(): void {
		if (interactive) return;
		interactive = true;

		pi.registerTool({
			name: "goal",
			label: "Set supervisor goal",
			description:
				"Arm the supervisor with a goal, constraints, and an observable definition of done. Replaces any existing goal. If the goal fails, is infeasible, or is blocked, report that honestly within the constraints instead of using hacky workarounds or pursuing a solution at any cost.",
			parameters: goalParameters,
			async execute(_toolCallId, params: GoalParameters, _signal, _onUpdate, ctx) {
				if (!isInteractive(ctx)) {
					return toolText("Supervisor goals are available only in interactive sessions.", true);
				}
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
					return toolText("Supervisor goal armed.");
				} catch (error) {
					return toolText(`Could not save supervisor goal: ${errorText(error)}`, true);
				}
			},
		});

		pi.registerCommand("supervisor", {
			description: "Show supervisor status, or disarm it with off or clear.",
			handler: async (args, ctx) => {
				if (!isInteractive(ctx)) return;
				const action = args.trim();
				if (action === "off" || action === "clear") {
					try {
						const deleted = await deleteGoal(ctx.cwd);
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
	}

	pi.on("session_start", (_event, ctx) => {
		if (isInteractive(ctx)) registerInteractiveInterface();
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (
			!isInteractive(ctx) ||
			event.outcome !== "completed" ||
			ctx.signal?.aborted
		) {
			return undefined;
		}

		const current = await readGoal(ctx.cwd);
		if (current.status === "missing") return undefined;
		if (current.status === "invalid") {
			warn(ctx, `goal is malformed and was left untouched: ${current.reason}`);
			return undefined;
		}

		let settings: unknown;
		try {
			settings = pi.getSettings();
		} catch (error) {
			warn(ctx, `could not read settings; goal remains armed: ${errorText(error)}`);
			return undefined;
		}
		const review = await reviewGoal(
			ctx,
			current.goal,
			settings,
			event.context.llmMessages,
		);
		switch (review.status) {
			case "skipped":
				warn(ctx, review.warning);
				return undefined;
			case "done":
			case "failed":
				try {
					await deleteGoal(ctx.cwd);
				} catch (error) {
					warn(ctx, `review finished but the goal could not be disarmed: ${errorText(error)}`);
				}
				return undefined;
			case "need_work":
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "supervisor",
							content: review.instructions,
							display: true,
						},
					],
					continue: true,
				};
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
