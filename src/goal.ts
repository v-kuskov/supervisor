import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

export interface Goal {
	version: 1;
	goal: string;
	constraints: string;
	definitionOfDone: string;
}

export type GoalRead =
	| { status: "missing" }
	| { status: "invalid"; reason: string }
	| { status: "valid"; goal: Goal };

const GOAL_KEYS = new Set(["version", "goal", "constraints", "definitionOfDone"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function goalFilePath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, "supervisor", "goal.json");
}

export function parseGoal(value: unknown): Goal | undefined {
	if (!isRecord(value)) return undefined;
	if (Object.keys(value).some((key) => !GOAL_KEYS.has(key))) return undefined;
	if (value.version !== 1) return undefined;
	if (typeof value.goal !== "string" || value.goal.trim().length === 0) return undefined;
	if (typeof value.constraints !== "string") return undefined;
	if (typeof value.definitionOfDone !== "string" || value.definitionOfDone.trim().length === 0) {
		return undefined;
	}
	return {
		version: 1,
		goal: value.goal,
		constraints: value.constraints,
		definitionOfDone: value.definitionOfDone,
	};
}

export async function readGoal(cwd: string): Promise<GoalRead> {
	const path = goalFilePath(cwd);
	let source: string;
	try {
		source = await readFile(path, "utf8");
	} catch (error) {
		if (isErrnoException(error) && error.code === "ENOENT") return { status: "missing" };
		return { status: "invalid", reason: `cannot read goal file: ${errorText(error)}` };
	}

	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch (error) {
		return { status: "invalid", reason: `invalid JSON: ${errorText(error)}` };
	}
	const goal = parseGoal(value);
	return goal
		? { status: "valid", goal }
		: {
				status: "invalid",
				reason: "expected {version:1, goal:string, constraints:string, definitionOfDone:string} with no extra fields",
			};
}

export async function writeGoal(cwd: string, goal: Goal): Promise<void> {
	const path = goalFilePath(cwd);
	await mkdir(dirname(path), { recursive: true });
	const temporaryPath = join(
		dirname(path),
		`.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
	);
	try {
		await writeFile(temporaryPath, `${JSON.stringify(goal, null, 2)}\n`, {
			encoding: "utf8",
			flag: "wx",
		});
		await rename(temporaryPath, path);
	} catch (error) {
		await unlink(temporaryPath).catch(() => undefined);
		throw error;
	}
}

/** Returns false when the goal was already absent. */
export async function deleteGoal(cwd: string): Promise<boolean> {
	try {
		await unlink(goalFilePath(cwd));
		return true;
	} catch (error) {
		if (isErrnoException(error) && error.code === "ENOENT") return false;
		throw error;
	}
}
