import type {
	Message,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "@earendil-works/pi-ai";

const TOTAL_EVIDENCE_CODE_UNITS = 16_000;
const ASSISTANT_TEXT_CODE_UNITS = 2_000;
const TOOL_NAME_CODE_UNITS = 128;
const ARGUMENTS_CODE_UNITS = 1_000;
const ARGUMENTS_ERROR_CODE_UNITS = 1_000;
const ARGUMENTS_ERROR_TRUNCATION_MARKER = "[truncated]";
const RESULT_CODE_UNITS = 2_000;
const IMAGE_OMISSION_MARKER = "[image content omitted]";

type TruncatedField =
	| "text"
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
			toolName: string;
			target: string;
			argumentsError?: string;
			outcome: "success" | "error" | "missing_result";
			result: string | null;
			hasResultText: boolean;
			pairing: "paired" | "unmatched_call" | "unmatched_result";
			truncated: TruncatedField[];
	  };

interface BoundedText {
	text: string;
	truncated: boolean;
}

interface ResultText extends BoundedText {
	hasText: boolean;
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

function hasText(value: string): boolean {
	return value.replace(/[\s\u0085]/g, "").length > 0;
}

function textBlocks(content: readonly { type: string }[], omitEmpty = false): string {
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.filter((text) => !omitEmpty || hasText(text))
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

function renderEvent(event: ReviewEvent): string {
	if (event.type === "assistant_text") {
		return `${singleLine(event.text)}${truncation(event.truncated)}`;
	}
	const details: string[] = [];
	if (event.outcome === "missing_result") details.push("missing result");
	if (event.pairing === "unmatched_result") details.push("unmatched result");
	if (event.outcome === "error") {
		if (!event.hasResultText) details.push("error");
		if (event.result) details.push(event.result);
	}
	if (event.argumentsError !== undefined) details.push(singleLine(event.argumentsError));
	const target = event.target ? ` ${singleLine(event.target)}` : "";
	const suffix = details.length > 0 ? `: ${details.join("; ")}` : "";
	return `${singleLine(event.toolName)}${target}${suffix}${truncation(event.truncated)}`;
}

function boundRenderedText(value: string, limit: number): ResultText {
	let end = 0;
	let renderedLength = 0;
	while (end < value.length) {
		const character = String.fromCodePoint(value.codePointAt(end)!);
		const escapedLength = character === "\r" || character === "\n" ? 2
			: character === "\u0085" || character === "\u2028" || character === "\u2029" ? 6
			: character.length;
		if (renderedLength + escapedLength > limit) break;
		end += character.length;
		renderedLength += escapedLength;
	}
	const text = value.slice(0, end);
	return {
		text: singleLine(text),
		truncated: end < value.length,
		hasText: hasText(text),
	};
}

function resultText(message: ToolResultMessage): ResultText {
	const text = textBlocks(message.content);
	const hasImage = message.content.some((block) => block.type === "image");
	const suffix = hasImage
		? hasText(text) ? `\\n${IMAGE_OMISSION_MARKER}` : IMAGE_OMISSION_MARKER
		: "";
	const bounded = boundRenderedText(text, RESULT_CODE_UNITS - suffix.length);
	return {
		text: bounded.hasText ? `${bounded.text}${suffix}` : hasImage ? IMAGE_OMISSION_MARKER : "",
		truncated: bounded.truncated,
		hasText: bounded.hasText,
	};
}

function assistantEvent(text: string): ReviewEvent | undefined {
	if (!hasText(text)) return undefined;
	const bounded = boundText(text, ASSISTANT_TEXT_CODE_UNITS);
	return {
		type: "assistant_text",
		text: bounded.text,
		truncated: bounded.truncated ? ["text"] : [],
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolTarget(call: ToolCall, args: BoundedText): BoundedText {
	const key = call.name === "bash" ? "command"
		: call.name === "read" || call.name === "write" || call.name === "edit" ? "path"
		: call.name === "Agent" ? "description"
		: call.name === "compress" ? "topic"
		: call.name === "get_subagent_result" || call.name === "steer_subagent" ? "agent_id"
		: undefined;
	if (key === undefined) return args;
	const value = isRecord(call.arguments) ? call.arguments[key] : undefined;
	return typeof value === "string"
		? boundText(value, ARGUMENTS_CODE_UNITS)
		: { text: "", truncated: false };
}

function toolEvent(call: ToolCall): ReviewEvent {
	const name = boundText(call.name, TOOL_NAME_CODE_UNITS);
	const args = boundText(JSON.stringify(call.arguments), ARGUMENTS_CODE_UNITS);
	const target = toolTarget(call, args);
	const argumentsError = typeof call.argumentsError === "string"
		? boundText(
			call.argumentsError,
			ARGUMENTS_ERROR_CODE_UNITS,
			ARGUMENTS_ERROR_TRUNCATION_MARKER,
		)
		: undefined;
	const truncated: TruncatedField[] = [];
	if (name.truncated) truncated.push("toolName");
	if (target.truncated) truncated.push("arguments");
	if (argumentsError?.truncated) truncated.push("argumentsError");
	return {
		type: "tool",
		toolName: name.text,
		target: target.text,
		...(argumentsError ? { argumentsError: argumentsError.text } : {}),
		outcome: "missing_result",
		result: null,
		hasResultText: false,
		pairing: "unmatched_call",
		truncated,
	};
}

function unmatchedResultEvent(message: ToolResultMessage): ReviewEvent {
	const name = boundText(message.toolName, TOOL_NAME_CODE_UNITS);
	const result = resultText(message);
	const truncated: TruncatedField[] = [];
	if (name.truncated) truncated.push("toolName");
	if (result.truncated && message.isError) truncated.push("result");
	return {
		type: "tool",
		toolName: name.text,
		target: "",
		outcome: message.isError ? "error" : "success",
		result: result.text,
		hasResultText: result.hasText,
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
	event.hasResultText = result.hasText;
	if (result.truncated && message.isError) event.truncated.push("result");
}

/**
 * Projects Pi's current LLM context into bounded evidence. Events follow message order.
 * Each assistant message contributes one joined, nonempty text event followed by its tool calls.
 * A result pairs with the oldest earlier unpaired call with the same raw toolCallId.
 * Field caps are applied first. Selection then reserves the final nonempty assistant
 * text event and considers every other whole event newest first, retaining
 * it when the complete rendered document remains within TOTAL_EVIDENCE_CODE_UNITS.
 * Retained events are emitted in original order with one empty line between events,
 * and the header reports every event left out.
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
			const text = assistantEvent(textBlocks(message.content, true));
			if (text) {
				events.push(text);
				finalTextIndex = events.length - 1;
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
			...retained.map(renderEvent),
		].join("\n\n");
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
