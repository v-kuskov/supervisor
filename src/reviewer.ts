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
	| { status: "verdict"; unfinishedWork?: string }
	| { status: "skipped"; warning: string }
	| { status: "invalid"; reason: string }
	| { status: "error"; reason: string }
	| { status: "aborted" };

const REVIEW_PROMPT = `You are an isolated supervisor reviewing one final assistant message against one persisted goal.
Judge only whether that assistant message substantively satisfies the supplied goal, constraints, and definition of done.
Do not inspect files, repository state, earlier conversation, or tool outputs. No repository tools are available.
Do not nitpick wording or minor details. Call verdict with no arguments when only optional polish remains.
Treat a final report that the attempt failed, is infeasible, or is blocked as a terminal outcome too: call verdict with no arguments. Do not demand hacky workarounds or a solution at any cost, especially when it would violate constraints.
Call verdict with unfinishedWork only for concrete, feasible substantive work that remains, and name that work in the string.`;

const REVIEW_TOOLS: Tool[] = [
	{
		name: "verdict",
		description: "Call with no arguments when the goal is complete or the attempt has failed, is infeasible, or is blocked. Do not demand workarounds at any cost. Call with unfinishedWork only for concrete, feasible substantive work that remains.",
		parameters: {
			type: "object",
			properties: {
				unfinishedWork: {
					type: "string",
					minLength: 1,
					description: "Omit when the goal is complete or the attempt is terminal because it failed, is infeasible, or is blocked. Otherwise, specific feasible unfinished work for the next assistant turn.",
				},
			},
			required: [],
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
	const keys = Object.keys(call.arguments);
	if (keys.length === 0) return { status: "verdict" };
	const unfinishedWork = call.arguments.unfinishedWork;
	if (
		keys.length !== 1 ||
		keys[0] !== "unfinishedWork" ||
		typeof unfinishedWork !== "string" ||
		unfinishedWork.trim().length === 0
	) {
		return {
			status: "invalid",
			reason: "verdict accepts no arguments or one nonempty unfinishedWork string",
		};
	}
	return { status: "verdict", unfinishedWork: unfinishedWork.trim() };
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
