/**
 * `{reviewScope}`: a column agent in a folder other tasks share must see only
 * its own task's changes, and never fall back to the folder's diff.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, Task } from "../../shared/types";
import { DEFAULT_REVIEW_PROMPT } from "../../shared/types";
import { claudeEncodePath } from "../../shared/conversation-search-core";

const taskDirs = new Map<string, string>();

// The test setup stubs Bun.spawn, so git runs for real through execFileSync here.
vi.mock("../git", async (importOriginal) => ({
	...await importOriginal<typeof import("../git")>(),
	taskDir: (_project: Project, task: Task) => taskDirs.get(task.id)!,
	run: async (cmd: string[], cwd: string) => {
		try {
			const stdout = execFileSync(cmd[0], cmd.slice(1), { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
			return { ok: true, stdout: stdout.trim(), stderr: "" };
		} catch (err) {
			return { ok: false, stdout: "", stderr: String(err) };
		}
	},
}));

import { applyReviewScope, renderReviewScope, resolveTaskReviewScope } from "../task-review-scope";
import { _resetTaskSessionsCacheForTests } from "../task-sessions";

const SESSION_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SESSION_B = "bbbbbbbb-2222-4222-8222-222222222222";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");

let home: string;
let folder: string;
let originalHome: string | undefined;
let originalDev3Home: string | undefined;

function sh(args: string[], env: Record<string, string> = {}): string {
	return execFileSync("git", args, { cwd: folder, env: { ...process.env, ...env }, encoding: "utf-8" }).trim();
}

/** Commit `files` with a fixed committer time, the way `git commit -q` would. */
function commitAt(ms: number, message: string, files: string[]): void {
	sh(["add", "--", ...files]);
	const date = `@${Math.floor(ms / 1000)} +0000`;
	sh(["commit", "-q", "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

type Step =
	| { tool: "Edit" | "Write"; path: string; at: number }
	| { tool: "Bash"; command: string; at: number; output: string; doneAt: number };

function seedSession(sessionId: string, steps: Step[]): void {
	const dir = join(home, ".claude", "projects", claudeEncodePath(folder));
	mkdirSync(dir, { recursive: true });
	const lines: string[] = [JSON.stringify({
		type: "user", sessionId, uuid: `${sessionId}-u0`, cwd: folder,
		timestamp: new Date(T0).toISOString(),
		message: { role: "user", content: [{ type: "text", text: "do the work" }] },
	})];
	steps.forEach((step, i) => {
		const id = `toolu_${sessionId.slice(0, 4)}_${i}`;
		const input = step.tool === "Bash" ? { command: step.command } : { file_path: step.path, old_string: "", new_string: "x", content: "x" };
		lines.push(JSON.stringify({
			type: "assistant", sessionId, uuid: `${sessionId}-a${i}`, cwd: folder,
			timestamp: new Date(step.at).toISOString(),
			message: { role: "assistant", content: [{ type: "tool_use", id, name: step.tool, input }] },
		}));
		lines.push(JSON.stringify({
			type: "user", sessionId, uuid: `${sessionId}-r${i}`, cwd: folder,
			timestamp: new Date(step.tool === "Bash" ? step.doneAt : step.at + 500).toISOString(),
			message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: step.tool === "Bash" ? step.output : "ok" }] },
		}));
	});
	writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
}

function makeTask(id: string, sessionIds: string[]): Task {
	const dir = join(home, "task-data", id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "agent-sessions.json"), JSON.stringify({ sessionIds }));
	taskDirs.set(id, dir);
	return { id, worktreePath: folder } as Task;
}

const PROJECT = { id: "p1", path: "/unused", kind: "git", gitWorkflow: false } as Project;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "review-scope-"));
	folder = join(home, "shared-folder");
	mkdirSync(folder, { recursive: true });
	originalHome = process.env.HOME;
	originalDev3Home = process.env.DEV3_HOME;
	process.env.HOME = home;
	delete process.env.DEV3_HOME;
	_resetTaskSessionsCacheForTests();
	taskDirs.clear();
	sh(["init", "-q", "-b", "main"]);
	sh(["config", "user.email", "t@example.com"]);
	sh(["config", "user.name", "T"]);
	writeFileSync(join(folder, "base.md"), "base\n");
	commitAt(T0 - 3_600_000, "base", ["base.md"]);
});

afterEach(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalDev3Home !== undefined) process.env.DEV3_HOME = originalDev3Home;
	rmSync(home, { recursive: true, force: true });
});

describe("resolveTaskReviewScope in a shared folder", () => {
	it("gives task A only A's commits and edits when B works in the same folder", async () => {
		// A commits a.md quietly, then leaves notes.md edited; B commits b.md and leaves wip.md.
		writeFileSync(join(folder, "a.md"), "a\n");
		commitAt(T0 + 10_000, "A: add a.md", ["a.md"]);
		writeFileSync(join(folder, "b.md"), "b\n");
		commitAt(T0 + 20_000, "B: add b.md", ["b.md"]);
		writeFileSync(join(folder, "base.md"), "base\nA's line\n");
		writeFileSync(join(folder, "wip.md"), "B's draft\n");
		writeFileSync(join(folder, "new-by-a.md"), "new\n");

		seedSession(SESSION_A, [
			{ tool: "Write", path: join(folder, "a.md"), at: T0 + 5_000 },
			{ tool: "Bash", command: "git add a.md && git commit -q -m 'A: add a.md'", at: T0 + 9_500, output: "", doneAt: T0 + 10_500 },
			{ tool: "Edit", path: "base.md", at: T0 + 30_000 },
			{ tool: "Write", path: join(folder, "new-by-a.md"), at: T0 + 31_000 },
			{ tool: "Edit", path: join(home, "elsewhere", "other-repo.ts"), at: T0 + 32_000 },
		]);
		seedSession(SESSION_B, [
			{ tool: "Write", path: join(folder, "b.md"), at: T0 + 15_000 },
			{ tool: "Bash", command: "git add b.md && git commit -m 'B: add b.md'", at: T0 + 19_500, output: "[main 1234abc] B: add b.md", doneAt: T0 + 20_500 },
			{ tool: "Write", path: join(folder, "wip.md"), at: T0 + 25_000 },
		]);

		const scope = await resolveTaskReviewScope(PROJECT, makeTask("task-a", [SESSION_A]), "origin/main");

		expect(scope.kind).toBe("shared");
		if (scope.kind !== "shared") return;
		expect(scope.commits.map((c) => c.subject)).toEqual(["A: add a.md"]);
		expect(scope.changed).toEqual(["base.md"]);
		expect(scope.untracked).toEqual(["new-by-a.md"]);
		expect(scope.outside).toEqual([join(home, "elsewhere", "other-repo.ts")]);

		const text = renderReviewScope(scope);
		expect(text).not.toContain("b.md");
		expect(text).not.toContain("wip.md");
		expect(text).not.toContain("git diff origin/main");
	});

	it("takes a commit id git printed even outside any timing window", async () => {
		writeFileSync(join(folder, "a.md"), "a\n");
		commitAt(T0 + 500_000, "A: late clock", ["a.md"]);
		const id = sh(["rev-parse", "--short", "HEAD"]);
		seedSession(SESSION_A, [
			{ tool: "Bash", command: "git commit -m 'A: late clock'", at: T0, output: `[main ${id}] A: late clock\n 1 file changed`, doneAt: T0 + 1_000 },
		]);

		const scope = await resolveTaskReviewScope(PROJECT, makeTask("task-a", [SESSION_A]), "main");

		expect(scope.kind === "shared" && scope.commits.map((c) => c.subject)).toEqual(["A: late clock"]);
	});

	it("drops gitignored files and edits that were reverted", async () => {
		writeFileSync(join(folder, ".gitignore"), ".scratch/\n");
		commitAt(T0 - 1_000, "ignore", [".gitignore"]);
		mkdirSync(join(folder, ".scratch"));
		writeFileSync(join(folder, ".scratch", "probe.ts"), "x\n");
		seedSession(SESSION_A, [
			{ tool: "Write", path: join(folder, ".scratch", "probe.ts"), at: T0 + 1_000 },
			{ tool: "Edit", path: join(folder, "base.md"), at: T0 + 2_000 },
		]);

		const scope = await resolveTaskReviewScope(PROJECT, makeTask("task-a", [SESSION_A]), "main");

		expect(scope).toEqual({ kind: "none", reason: "no-changes" });
	});

	it("signals no scope when the task has no recorded session", async () => {
		const scope = await resolveTaskReviewScope(PROJECT, makeTask("task-a", []), "main");

		expect(scope).toEqual({ kind: "none", reason: "no-sessions" });
		expect(renderReviewScope(scope)).toMatch(/^NO REVIEW SCOPE: .*\nDo not review the folder's diff/);
	});

	it("lists edited files without git commands when the folder is not a repository", async () => {
		rmSync(join(folder, ".git"), { recursive: true, force: true });
		seedSession(SESSION_A, [{ tool: "Write", path: join(folder, "notes with space.md"), at: T0 }]);

		const scope = await resolveTaskReviewScope(PROJECT, makeTask("task-a", [SESSION_A]), "main");

		expect(scope).toMatchObject({ kind: "shared", git: false, changed: ["notes with space.md"] });
		const text = renderReviewScope(scope);
		expect(text).toContain("not a git repository");
		expect(text).toContain("'notes with space.md'");
	});
});

describe("resolveTaskReviewScope in a worktree", () => {
	it("keeps the branch diff for a task in a dev3-owned worktree", async () => {
		const worktree = join(home, ".dev3.0", "worktrees", "proj", "abcd1234", "worktree");
		const scope = await resolveTaskReviewScope(PROJECT, { id: "wt", worktreePath: worktree } as Task, "origin/main");

		expect(scope).toEqual({ kind: "branch", compareRef: "origin/main" });
		expect(renderReviewScope(scope)).toContain("`git diff origin/main...HEAD`");
	});
});

describe("applyReviewScope", () => {
	const none = { kind: "none", reason: "no-edits" } as const;

	it("fills the default review prompt's placeholder", () => {
		const prompt = applyReviewScope(DEFAULT_REVIEW_PROMPT, { kind: "branch", compareRef: "main" });

		expect(prompt).not.toContain("{reviewScope}");
		expect(prompt).toContain("`git diff main...HEAD`");
	});

	it("appends the scope to a shared-folder prompt that only names {baseBranch}", () => {
		const prompt = applyReviewScope("Review git diff {baseBranch}.", none);

		expect(prompt.startsWith("Review git diff {baseBranch}.\n\nNO REVIEW SCOPE")).toBe(true);
	});

	it("leaves a worktree prompt without the placeholder untouched", () => {
		expect(applyReviewScope("Review git diff {baseBranch}.", { kind: "branch", compareRef: "main" })).toBe("Review git diff {baseBranch}.");
	});

	it("leaves prompts that name neither placeholder alone", () => {
		expect(applyReviewScope("Deploy the docs.", none)).toBe("Deploy the docs.");
	});
});
