import type {
	Api,
	AssistantMessage,
	Context,
	Message,
	Model,
	TextContent,
	Tool,
	ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Goal } from "./goal.ts";

interface ModelReference {
	provider: string;
	modelId: string;
}

export type ReviewOutcome =
	| { status: "done" }
	| { status: "failed" }
	| { status: "need_work"; instructions: string }
	| { status: "skipped"; warning: string }
	| { status: "invalid"; reason: string }
	| { status: "error"; reason: string }
	| { status: "aborted" };

const REVIEW_PROMPT = `You are an isolated supervisor reviewing one final assistant message against one persisted goal.
Judge only whether that assistant message substantively satisfies the supplied goal, constraints, and definition of done.
Do not inspect files, repository state, earlier conversation, or tool outputs. No repository tools are available.
Do not nitpick wording or minor details. Call verdict exactly once with one of these results:
- {"result":"done"} when the goal is substantively complete or only optional polish remains.
- {"result":"failed"} when the final message reports that the attempt failed, is infeasible, or is blocked. Treat this as terminal; do not demand hacky workarounds or a solution at any cost, especially when it would violate constraints.
- {"result":"need_work","instructions":"..."} only when concrete, feasible substantive work or verification remains. The instructions must name what is wrong, missing, or unproven and what the next assistant turn must do.
Do not request repeated audits, summaries, or restatements when no concrete feasible work remains.`;

const REVIEW_TOOLS: Tool[] = [
	{
		name: "verdict",
		description: "Return done when the goal is complete, failed when the attempt is terminally infeasible or blocked, or need_work with specific instructions for concrete feasible work or verification that remains. Never demand workarounds at any cost.",
		parameters: {
			type: "object",
			properties: {
				result: {
					type: "string",
					enum: ["done", "failed", "need_work"],
					description: "Terminal completion, terminal failure, or concrete feasible work that remains.",
				},
				instructions: {
					type: "string",
					minLength: 1,
					description: "Required only for need_work: what is wrong, missing, or unproven and what the next assistant turn must do. Omit for done and failed.",
				},
			},
			required: ["result"],
			additionalProperties: false,
		},
	},
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function parseModelReference(settings: unknown): ModelReference | undefined {
	if (!isRecord(settings) || typeof settings.supervisor !== "string") return undefined;
	const value = settings.supervisor.trim();
	const slash = value.indexOf("/");
	if (slash < 0) return undefined;
	const provider = value.slice(0, slash).trim();
	const modelId = value.slice(slash + 1).trim();
	return provider && modelId ? { provider, modelId } : undefined;
}

function lastAssistant(messages: readonly Message[]): AssistantMessage | undefined {
	return messages.findLast((message): message is AssistantMessage => message.role === "assistant");
}

function textOnlyAssistant(message: AssistantMessage, model: Model<Api>): AssistantMessage {
	const text = message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function parseVerdict(message: AssistantMessage): ReviewOutcome {
	const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
	if (calls.length !== 1) {
		return { status: "invalid", reason: "expected exactly one verdict tool call" };
	}
	const call = calls[0]!;
	if (call.name !== "verdict") {
		return { status: "invalid", reason: `unknown reviewer tool ${call.name}` };
	}
	if (call.argumentsError || !isRecord(call.arguments)) {
		return { status: "invalid", reason: "the reviewer tool arguments are malformed" };
	}
	const result = call.arguments.result;
	if (result !== "done" && result !== "failed" && result !== "need_work") {
		return {
			status: "invalid",
			reason: "verdict result must be done, failed, or need_work",
		};
	}
	const keys = Object.keys(call.arguments);
	if (result === "need_work") {
		const instructions = call.arguments.instructions;
		if (
			keys.length !== 2 ||
			typeof instructions !== "string" ||
			instructions.trim().length === 0
		) {
			return {
				status: "invalid",
				reason: "need_work requires exactly one nonempty instructions string",
			};
		}
		return { status: "need_work", instructions: instructions.trim() };
	}
	if (keys.length !== 1) {
		return {
			status: "invalid",
			reason: "done and failed accept only the result field",
		};
	}
	return { status: result };
}

export async function reviewGoal(
	ctx: ExtensionContext,
	goal: Goal,
	settings: unknown,
	messages: readonly Message[],
): Promise<ReviewOutcome> {
	if (ctx.signal?.aborted) return { status: "aborted" };
	const reference = parseModelReference(settings);
	if (!reference) {
		return {
			status: "skipped",
			warning: 'top-level setting "supervisor" must be a nonempty "provider/modelId" string; goal remains armed',
		};
	}
	const assistant = lastAssistant(messages);
	if (!assistant) {
		return {
			status: "skipped",
			warning: "no final assistant message was available; goal remains armed",
		};
	}
	try {
		const model = ctx.modelRegistry.find(reference.provider, reference.modelId);
		if (!model) {
			return {
				status: "error",
				reason: `model ${reference.provider}/${reference.modelId} is not registered`,
			};
		}
		const goalMessage: Message = {
			role: "user",
			content: JSON.stringify({
				goal: goal.goal,
				constraints: goal.constraints,
				definitionOfDone: goal.definitionOfDone,
			}),
			timestamp: Date.now(),
		};
		const decisionMessage: Message = {
			role: "user",
			content: "Review the assistant message above against the supplied goal. Call exactly one decision tool.",
			timestamp: Date.now(),
		};
		const context: Context = {
			systemPrompt: REVIEW_PROMPT,
			messages: [goalMessage, textOnlyAssistant(assistant, model), decisionMessage],
			tools: REVIEW_TOOLS,
		};
		// Pi defaults omitted reasoning to off, which RouterAI rejects for the
		// configured model. Request its supported low level explicitly.
		const message = await ctx.modelRegistry.streamSimple(model, context, {
			signal: ctx.signal,
			reasoning: "low",
		}).result();
		if (ctx.signal?.aborted || message.stopReason === "aborted") return { status: "aborted" };
		if (message.stopReason === "error" || message.errorMessage) {
			return {
				status: "error",
				reason: message.errorMessage ?? `reviewer stopped with ${message.stopReason}`,
			};
		}
		return parseVerdict(message);
	} catch (error) {
		return ctx.signal?.aborted
			? { status: "aborted" }
			: { status: "error", reason: errorText(error) };
	}
}
