import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = join(root, ".scratch", "loader-smoke");
mkdirSync(scratch, { recursive: true });

try {
	const result = await discoverAndLoadExtensions(
		[join(root, "src", "index.ts")],
		scratch,
		join(scratch, "agent"),
	);
	assert.deepEqual(result.errors, []);
	assert.equal(result.extensions.length, 1);
	const extension = result.extensions[0];
	assert.deepEqual([...extension.tools.keys()], ["goal"]);
	assert.deepEqual([...extension.commands.keys()], ["supervisor"]);
	assert.ok(extension.handlers.get("agent_before_settle")?.length === 1);
	assert.ok(extension.handlers.get("session_start")?.length === 1);
	console.log("Pi loader smoke passed: goal tool, /supervisor, and lifecycle handlers registered.");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
