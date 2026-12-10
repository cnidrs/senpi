import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { AuthStorage } from "../core/auth-storage.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../core/agent-session-services.ts";
import { ModelRuntime } from "../core/model-runtime.ts";
import { SessionManager } from "../core/session-manager.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { serveReefLocalSession } from "./reef-local-session.ts";

const [optIn, state, launch, extension, ...extra] = process.argv.slice(2);
if (
	process.platform !== "win32" ||
	optIn !== "--enable-local-session" ||
	!state ||
	!isAbsolute(state) ||
	!launch ||
	extra.length ||
	(extension !== undefined && !isAbsolute(extension)) ||
	process.stdin.isTTY ||
	process.stdout.isTTY
) {
	throw new Error("Local session requires explicit opt-in and a supervisor-owned private pipe");
}
const sessionDir = join(state, "transcript");
const agentDir = join(state, "agent");
await mkdir(sessionDir);
await mkdir(agentDir);
const settingsManager = SettingsManager.inMemory();
const modelRuntime = await ModelRuntime.create({
	credentials: AuthStorage.inMemory(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
const services = await createAgentSessionServices({
	cwd: state,
	agentDir,
	settingsManager,
	modelRuntime,
	resourceLoaderOptions: {
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		...(extension === undefined ? {} : { additionalExtensionPaths: [extension] }),
	},
});
if (services.diagnostics.some((d) => d.type === "error") || services.resourceLoader.getExtensions().errors.length > 0) {
	throw new Error("Local session services could not load the requested resources");
}
const { session } = await createAgentSessionFromServices({
	services,
	sessionManager: SessionManager.create(state, sessionDir),
	noTools: "all",
	autoTitleSessions: false,
});
try {
	await session.bindExtensions({
		onError: () => {
			throw new Error("Local session extension failed");
		},
	});
	await session.sessionManager.persistHeaderNow();
	await serveReefLocalSession(session, JSON.parse(launch));
} finally {
	session.dispose();
	await session.whenToolChildClosed();
}
