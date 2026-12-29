import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { goalFilePath } from "../src/goal.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = join(root, ".scratch");
mkdirSync(scratch, { recursive: true });

export async function createSdkHarness(t) {
	const cwd = mkdtempSync(join(scratch, "supervisor-sdk-"));
	const agentDir = join(cwd, "agent");
	mkdirSync(agentDir, { recursive: true });
	let session;
	let modelRuntime;
	t.after(async () => {
		session?.dispose();
		await modelRuntime?.dispose();
		rmSync(cwd, { recursive: true, force: true });
	});

	modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({
		api: "faux-test",
		provider: "faux",
		models: [
			{ id: "main", reasoning: true },
			{ id: "reviewer", reasoning: true },
		],
	});
	const settingsManager = SettingsManager.inMemory({
		supervisor: "faux/reviewer",
		cacheWarming: "off",
	});
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		modelRuntime,
		resourceLoaderOptions: {
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [join(root, "src", "index.ts")],
			extensionFactories: [(pi) => pi.registerProvider(faux.provider)],
			systemPrompt: "SDK integration test",
		},
	});
	assert.deepEqual(services.diagnostics, []);
	assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
	const mainModel = services.modelRuntime.getModel("faux", "main");
	assert.ok(mainModel, "faux main model is registered");

	({ session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(cwd),
		model: mainModel,
		thinkingLevel: "low",
		noTools: "builtin",
	}));
	const notifications = [];
	const extensionErrors = [];
	await session.bindExtensions({
		uiContext: {
			notify(message, type = "info") {
				notifications.push({ message, type });
			},
		},
		onError(error) {
			extensionErrors.push(error);
		},
	});

	return {
		cwd,
		session,
		faux,
		notifications,
		extensionErrors,
		goalPath: goalFilePath(cwd),
		goalExists: () => existsSync(goalFilePath(cwd)),
		readGoal: () => JSON.parse(readFileSync(goalFilePath(cwd), "utf8")),
	};
}
