import { readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { authorizeSkillPath, type SkillAllowedSet, type SkillProvenance } from "./skill-access.ts";

/**
 * Which parts of a project skill an untrusted project may not bring (senpi#8324 ruling): a skill that can run code or
 * widen tools needs the person's trust; a skill that is only instruction text loads anyway, like the project's
 * context files.
 */

/** Frontmatter keys that start a server, name a hook, or grant tools or permissions. */
const CODE_OR_PERMISSION_KEYS = ["mcp", "hooks", "allowed-tools", "allowedTools", "permission", "permissions"] as const;
/** Files a skill folder may hold and still be only text. */
const TEXT_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".txt"]);
/** The ignore files skill discovery itself reads (senpi#5060). */
const IGNORE_FILES = new Set([".gitignore", ".ignore", ".fdignore"]);

/**
 * The first file under `dir` that is not instruction text, relative to `dir`; undefined when there is none. `recurse`
 * false looks only at the files directly in `dir`: its folders are other skills, judged on their own.
 */
function firstNonTextFile(
	dir: string,
	recurse: boolean,
	authorize: (path: string) => string,
	root = dir,
): string | undefined {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (!recurse && entry.isSymbolicLink() && statSync(authorize(path)).isDirectory()) continue;
		if (entry.isDirectory()) {
			if (!recurse) continue;
			const found = firstNonTextFile(path, recurse, authorize, root);
			if (found !== undefined) return found;
			continue;
		}
		if (IGNORE_FILES.has(entry.name) || TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
		return relative(root, path);
	}
	return undefined;
}

/**
 * Why a checked, parsed skill may not load from an untrusted project. The containing folder is independently
 * authorized: a grant to read one file does not grant permission to inspect its siblings.
 */
export function untrustedProjectSkillDiagnostic(
	skillFile: string,
	frontmatter: Readonly<Record<string, unknown>>,
	provenance: SkillProvenance,
	allowedSet: SkillAllowedSet | undefined,
): ResourceDiagnostic | undefined {
	const reasons = CODE_OR_PERMISSION_KEYS.filter((key) => frontmatter[key] !== undefined).map(
		(key) => `${key} frontmatter`,
	);
	// Every skill form reads its MCP sidecar from its own directory (skills.ts `join(baseDir, "mcp.json")`), so that
	// directory is checked for every form (senpi#8433). A SKILL.md owns its whole folder; a root or other markdown skill
	// shares its directory with sibling skills, so only the files directly beside it count, never sibling folders.
	try {
		const authorize = (path: string) => authorizeSkillPath(path, provenance, allowedSet);
		const bundled = firstNonTextFile(authorize(dirname(skillFile)), basename(skillFile) === "SKILL.md", authorize);
		if (bundled === "mcp.json") reasons.push("mcp.json");
		else if (bundled !== undefined) reasons.push(`bundled file ${bundled}`);
	} catch {
		reasons.push("unreadable skill folder");
	}
	if (reasons.length === 0) return undefined;
	return {
		type: "warning",
		category: "skill-untrusted",
		path: skillFile,
		message: `Skill not loaded: ${basename(skillFile) === "SKILL.md" ? dirname(skillFile) : skillFile} can run code or widen tools (${reasons.join(", ")}) and this project is not trusted. Trust the project with /trust (or start with --approve) to load it.`,
	};
}
