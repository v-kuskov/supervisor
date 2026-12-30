import type {
	Message,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "@earendil-works/pi-ai";

const TOTAL_EVIDENCE_CODE_UNITS = 16_000;
const ASSISTANT_TEXT_CODE_UNITS = 2_000;
const TOOL_CALL_ID_CODE_UNITS = 128;
const TOOL_NAME_CODE_UNITS = 128;
const ARGUMENTS_CODE_UNITS = 1_000;
const ARGUMENTS_ERROR_CODE_UNITS = 1_000;
const ARGUMENTS_ERROR_TRUNCATION_MARKER = "[truncated]";
const RESULT_CODE_UNITS = 2_000;
const IMAGE_OMISSION_MARKER = "[image content omitted]";

type TruncatedField =
	| "text"
	| "toolCallId"
	| "toolName"
	| "arguments"
	| "argumentsError"
	| "result";

type ReviewEvent =
	| {
			type: "assistant_text";
			text: string;
			truncated: TruncatedField[];
	  }
	| {
			type: "tool";
			toolCallId: string;
			toolName: string;
			arguments: string | null;
			argumentsError?: string;
			outcome: "success" | "error" | "missing_result";
			result: string | null;
			pairing: "paired" | "unmatched_call" | "unmatched_result";
			truncated: TruncatedField[];
	  };

interface BoundedText {
	text: string;
	truncated: boolean;
}

function boundText(value: string, limit: number, truncationMarker = ""): BoundedText {
	if (value.length <= limit) return { text: value, truncated: false };
	let end = limit - truncationMarker.length;
	if (end > 0) {
		const last = value.charCodeAt(end - 1);
		const next = value.charCodeAt(end);
		if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			end -= 1;
		}
	}
	return { text: value.slice(0, end) + truncationMarker, truncated: true };
}

function textBlocks(content: readonly { type: string }[]): string {
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function singleLine(value: string): string {
	return value
		.replace(/\r/g, "\\r")
		.replace(/\n/g, "\\n")
		.replace(/\u0085/g, "\\u0085")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export function quoteReviewText(value: string): string {
	return singleLine(JSON.stringify(value));
}

function truncation(fields: readonly TruncatedField[]): string {
	return fields.length > 0 ? ` [truncated: ${fields.join(",")}]` : "";
}

function renderEvent(event: ReviewEvent): string[] {
	if (event.type === "assistant_text") {
		return [`Assistant: ${quoteReviewText(event.text)}${truncation(event.truncated)}`];
	}
	const lines = [
		`Tool: ${quoteReviewText(event.toolName)} ${quoteReviewText(event.toolCallId)} ${event.pairing} ${event.outcome}${truncation(event.truncated)}`,
	];
	if (event.arguments !== null) lines.push(`Arguments: ${singleLine(event.arguments)}`);
	if (event.argumentsError !== undefined) {
		lines.push(`Arguments error: ${quoteReviewText(event.argumentsError)}`);
	}
	if (event.result !== null) lines.push(`Result: ${quoteReviewText(event.result)}`);
	return lines;
}

function resultText(message: ToolResultMessage): BoundedText {
	const text = textBlocks(message.content);
	if (!message.content.some((block) => block.type === "image")) {
		return boundText(text, RESULT_CODE_UNITS);
	}
	const suffix = text ? `\n${IMAGE_OMISSION_MARKER}` : IMAGE_OMISSION_MARKER;
	const bounded = boundText(text, RESULT_CODE_UNITS - suffix.length);
	return {
		text: `${bounded.text}${suffix}`,
		truncated: bounded.truncated,
	};
}

function assistantEvent(text: string): ReviewEvent | undefined {
	if (!text) return undefined;
	const bounded = boundText(text, ASSISTANT_TEXT_CODE_UNITS);
	return {
		type: "assistant_text",
		text: bounded.text,
		truncated: bounded.truncated ? ["text"] : [],
	};
}

function toolEvent(call: ToolCall): ReviewEvent {
	const id = boundText(call.id, TOOL_CALL_ID_CODE_UNITS);
	const name = boundText(call.name, TOOL_NAME_CODE_UNITS);
	const args = boundText(JSON.stringify(call.arguments), ARGUMENTS_CODE_UNITS);
	const argumentsError = typeof call.argumentsError === "string"
		? boundText(
			call.argumentsError,
			ARGUMENTS_ERROR_CODE_UNITS,
			ARGUMENTS_ERROR_TRUNCATION_MARKER,
		)
		: undefined;
	const truncated: TruncatedField[] = [];
	if (id.truncated) truncated.push("toolCallId");
	if (name.truncated) truncated.push("toolName");
	if (args.truncated) truncated.push("arguments");
	if (argumentsError?.truncated) truncated.push("argumentsError");
	return {
		type: "tool",
		toolCallId: id.text,
		toolName: name.text,
		arguments: args.text,
		...(argumentsError ? { argumentsError: argumentsError.text } : {}),
		outcome: "missing_result",
		result: null,
		pairing: "unmatched_call",
		truncated,
	};
}

function unmatchedResultEvent(message: ToolResultMessage): ReviewEvent {
	const id = boundText(message.toolCallId, TOOL_CALL_ID_CODE_UNITS);
	const name = boundText(message.toolName, TOOL_NAME_CODE_UNITS);
	const result = resultText(message);
	const truncated: TruncatedField[] = [];
	if (id.truncated) truncated.push("toolCallId");
	if (name.truncated) truncated.push("toolName");
	if (result.truncated) truncated.push("result");
	return {
		type: "tool",
		toolCallId: id.text,
		toolName: name.text,
		arguments: null,
		outcome: message.isError ? "error" : "success",
		result: result.text,
		pairing: "unmatched_result",
		truncated,
	};
}

function attachResult(event: ReviewEvent, message: ToolResultMessage): void {
	if (event.type !== "tool" || event.pairing !== "unmatched_call") return;
	const result = resultText(message);
	event.pairing = "paired";
	event.outcome = message.isError ? "error" : "success";
	event.result = result.text;
	if (result.truncated) event.truncated.push("result");
}

/**
 * Projects Pi's current LLM context into bounded evidence. Events follow message order.
 * Each assistant message contributes one joined text event followed by its tool calls.
 * A result pairs with the oldest earlier unpaired call with the same toolCallId.
 * Field caps are applied first. Selection then reserves the last assistant message's
 * text event and considers every other whole event newest first, retaining it when the
 * complete rendered document remains within TOTAL_EVIDENCE_CODE_UNITS. Retained events
 * are emitted in original order, and the header reports every event left out.
 */
export function projectReviewEvidence(messages: readonly Message[]): string | undefined {
	const lastAssistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	if (lastAssistantIndex < 0) return undefined;

	const events: ReviewEvent[] = [];
	const pendingCalls = new Map<string, ReviewEvent[]>();
	let finalTextIndex = -1;

	for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
		const message = messages[messageIndex]!;
		if (message.role === "assistant") {
			const text = assistantEvent(textBlocks(message.content));
			if (text) {
				events.push(text);
				if (messageIndex === lastAssistantIndex) finalTextIndex = events.length - 1;
			}
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const event = toolEvent(block);
				events.push(event);
				const pending = pendingCalls.get(block.id) ?? [];
				pending.push(event);
				pendingCalls.set(block.id, pending);
			}
		} else if (message.role === "toolResult") {
			const pending = pendingCalls.get(message.toolCallId);
			const call = pending?.shift();
			if (call) {
				attachResult(call, message);
				if (pending?.length === 0) pendingCalls.delete(message.toolCallId);
			} else {
				events.push(unmatchedResultEvent(message));
			}
		}
	}

	const selected = events.map((_, index) => index === finalTextIndex);
	function serialize(): string {
		const retained = events.filter((_, index) => selected[index]);
		const omitted = events.length - retained.length;
		return [
			`Work evidence: ${events.length} events, ${omitted} omitted`,
			...retained.flatMap(renderEvent),
		].join("\n");
	}

	let serialized = serialize();
	for (let index = events.length - 1; index >= 0; index -= 1) {
		if (selected[index]) continue;
		selected[index] = true;
		const candidate = serialize();
		if (candidate.length <= TOTAL_EVIDENCE_CODE_UNITS) {
			serialized = candidate;
		} else {
			selected[index] = false;
		}
	}
	return serialized;
}
