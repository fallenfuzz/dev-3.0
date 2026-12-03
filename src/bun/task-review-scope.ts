import { isAbsolute, relative, resolve } from "node:path";
import type { Project, Task } from "../shared/types";
import { conversationEvents, type ParsedConversation } from "../shared/conversation-model";
import { quoteIfUnsafe } from "../shared/agent-adapters/shell";
import { parseWorktreeConversations } from "./conversation-parse";
import { taskFolderIsShared, taskSessionIds } from "./task-sessions";
import * as git from "./git";
import { createLogger } from "./logger";

/**
 * `{reviewScope}`: a worktree task reviews its branch; a task in a shared folder
 * reviews only what its own sessions changed. decisions/2026/12/03/task-scoped-review-in-shared-folders.md
 */

const log = createLogger("task-review-scope");
const GIT_TIMEOUT_MS = 30_000;
const MAX_LISTED_OUTSIDE = 50;

/** What a task's own transcripts say it changed. */
export interface TaskEdits {
	/** Paths the agent wrote, edited or patched, as the transcript names them. */
	paths: string[];
	/** Commit ids git printed (`[branch abc1234] subject`) after a commit command. */
	commitIds: string[];
	/** Epoch-ms spans in which one of the task's commit commands ran. */
	commitWindows: Array<{ from: number; to: number }>;
}

export interface SharedFolderCommit {
	id: string;
	subject: string;
}

export type ReviewScope =
	| { kind: "branch"; compareRef: string }
	| {
		kind: "shared";
		/** False when the folder is not a git repository: files are listed, not diffed. */
		git: boolean;
		commits: SharedFolderCommit[];
		/** Folder-relative paths with changes not yet committed. */
		changed: string[];
		/** Folder-relative paths git does not track yet. */
		untracked: string[];
		/** Absolute paths outside the folder, which no folder diff covers. */
		outside: string[];
	}
	| { kind: "none"; reason: "no-sessions" | "no-edits" | "no-changes" };

const COMMIT_LINE = /^\[(?:[^\]\n]* )?([0-9a-f]{7,40})\] /gm;
/** Commands that write commits of the task's own; pull, merge and rebase bring in others'. */
const COMMIT_COMMAND = /\b(commit|cherry-pick|revert)\b/;
/** Git stores whole seconds, and a call's timestamp may trail the process start. */
const WINDOW_SLACK_MS = 2_000;
/** A call whose result never arrived: assume it ended within this long. */
const OPEN_CALL_MS = 120_000;

function epochMs(timestamp: string | null | undefined): number | null {
	if (!timestamp) return null;
	const ms = Date.parse(timestamp);
	return Number.isNaN(ms) ? null : ms;
}

/** Collect the files and commits a task's own conversations record. Pure. */
export function collectTaskEdits(conversations: readonly ParsedConversation[]): TaskEdits {
	const paths = new Set<string>();
	const commitIds = new Set<string>();
	const commitWindows: TaskEdits["commitWindows"] = [];
	for (const conversation of conversations) {
		const openCalls = new Map<string, { from: number; to: number } | null>();
		for (const event of conversationEvents(conversation)) {
			const tool = event.tool;
			if (!tool) continue;
			const call = tool.canonical;
			if (event.kind === "tool-call" && call) {
				if ((call.op === "file.write" || call.op === "file.edit") && call.path) paths.add(call.path);
				if (call.op === "file.patch") {
					const patched = call.extra?.paths;
					if (Array.isArray(patched)) for (const p of patched) if (typeof p === "string") paths.add(p);
				}
				if (call.op === "shell.run" && tool.callId && COMMIT_COMMAND.test(call.command ?? "")) {
					const at = epochMs(event.timestamp);
					const window = at === null ? null : { from: at - WINDOW_SLACK_MS, to: at + OPEN_CALL_MS };
					if (window) commitWindows.push(window);
					openCalls.set(tool.callId, window);
				}
				continue;
			}
			if (event.kind !== "tool-result" || !tool.callId || !openCalls.has(tool.callId)) continue;
			const window = openCalls.get(tool.callId);
			const at = epochMs(event.timestamp);
			if (window && at !== null && at >= window.from) window.to = at + WINDOW_SLACK_MS;
			for (const match of (tool.output ?? "").matchAll(COMMIT_LINE)) commitIds.add(match[1]);
		}
	}
	return { paths: [...paths], commitIds: [...commitIds], commitWindows };
}

function splitNul(stdout: string): string[] {
	return stdout.split("\0").filter(Boolean);
}

/**
 * The task's commits on HEAD: ids git printed, plus commits whose committer time
 * falls in one of its commit-command windows (catches `git commit -q`).
 */
async function taskCommits(folder: string, edits: TaskEdits): Promise<SharedFolderCommit[]> {
	const opts = { timeoutMs: GIT_TIMEOUT_MS };
	const found = new Map<string, { at: number; subject: string }>();
	if (edits.commitWindows.length > 0) {
		const since = Math.floor(Math.min(...edits.commitWindows.map((w) => w.from)) / 1000);
		const logged = await git.run(["git", "log", `--since=@${since}`, "--no-merges", "--max-count=5000", "--format=%H%x09%ct%x09%s", "HEAD"], folder, opts);
		for (const line of logged.ok ? logged.stdout.split("\n") : []) {
			const [id, ct, ...subject] = line.split("\t");
			const at = Number(ct) * 1000;
			if (id && edits.commitWindows.some((w) => at >= w.from && at <= w.to)) found.set(id, { at, subject: subject.join("\t") });
		}
	}
	for (const id of edits.commitIds) {
		const shown = await git.run(["git", "show", "-s", "--format=%H%x09%ct%x09%s", `${id}^{commit}`, "--"], folder, opts);
		const [full, ct, ...subject] = shown.ok ? shown.stdout.split("\t") : [];
		if (!full || found.has(full)) continue;
		const reachable = await git.run(["git", "merge-base", "--is-ancestor", full, "HEAD"], folder, opts);
		if (reachable.ok) found.set(full, { at: Number(ct) * 1000, subject: subject.join("\t") });
	}
	return [...found.entries()]
		.sort((a, b) => a[1].at - b[1].at)
		.map(([id, { subject }]) => ({ id: id.slice(0, 12), subject }));
}

/** Narrow a task's edits to what still differs in `folder`, plus its commits on HEAD. */
export async function resolveSharedFolderScope(folder: string, edits: TaskEdits): Promise<ReviewScope> {
	const inside: string[] = [];
	const outside: string[] = [];
	for (const p of edits.paths) {
		const abs = resolve(folder, p);
		const rel = relative(folder, abs);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) inside.push(rel);
		else if (rel) outside.push(abs);
	}
	const uniqueInside = [...new Set(inside)].sort();
	const uniqueOutside = [...new Set(outside)].sort();

	const opts = { timeoutMs: GIT_TIMEOUT_MS };
	const isRepo = (await git.run(["git", "rev-parse", "--is-inside-work-tree"], folder, opts)).stdout === "true";
	if (!isRepo) {
		if (uniqueInside.length === 0 && uniqueOutside.length === 0) return { kind: "none", reason: "no-changes" };
		return { kind: "shared", git: false, commits: [], changed: uniqueInside, untracked: [], outside: uniqueOutside };
	}

	const commits = await taskCommits(folder, edits);

	let changed: string[] = [];
	let untracked: string[] = [];
	if (uniqueInside.length > 0) {
		const pathspec = ["--", ...uniqueInside];
		const diff = await git.run(["git", "--literal-pathspecs", "diff", "HEAD", "--name-only", "-z", ...pathspec], folder, opts);
		const others = await git.run(["git", "--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", ...pathspec], folder, opts);
		changed = diff.ok ? splitNul(diff.stdout).sort() : [];
		untracked = others.ok ? splitNul(others.stdout).sort() : [];
	}

	if (commits.length === 0 && changed.length === 0 && untracked.length === 0 && uniqueOutside.length === 0) {
		return { kind: "none", reason: "no-changes" };
	}
	return { kind: "shared", git: true, commits, changed, untracked, outside: uniqueOutside };
}

/** Resolve the review scope for a column agent about to run on `task`. */
export async function resolveTaskReviewScope(
	project: Project,
	task: Task,
	compareRef: string,
	options: { home?: string } = {},
): Promise<ReviewScope> {
	const folder = task.worktreePath;
	if (!folder || !taskFolderIsShared(folder)) return { kind: "branch", compareRef };
	const sessionIds = taskSessionIds(project, task, folder) ?? [];
	if (sessionIds.length === 0) return { kind: "none", reason: "no-sessions" };
	try {
		const parsed = parseWorktreeConversations(folder, { sessionIds, home: options.home });
		const edits = collectTaskEdits(parsed.map((p) => p.conversation));
		if (edits.paths.length === 0 && edits.commitIds.length === 0 && edits.commitWindows.length === 0) return { kind: "none", reason: "no-edits" };
		return await resolveSharedFolderScope(folder, edits);
	} catch (err) {
		log.warn("Could not resolve the task's review scope", { taskId: task.id.slice(0, 8), error: String(err) });
		return { kind: "none", reason: "no-edits" };
	}
}

function pathList(paths: readonly string[]): string {
	return paths.map((p) => `  ${quoteIfUnsafe(p)}`).join("\n");
}

const NONE_REASON: Record<Extract<ReviewScope, { kind: "none" }>["reason"], string> = {
	"no-sessions": "dev3 has no record of this task's agent sessions",
	"no-edits": "this task's transcripts show no file edits or commits",
	"no-changes": "the files this task edited no longer differ, and it made no commit that is still on HEAD",
};

/** The text `{reviewScope}` becomes. Agent-facing, so English like the default prompts. */
export function renderReviewScope(scope: ReviewScope): string {
	if (scope.kind === "branch") {
		const ref = quoteIfUnsafe(scope.compareRef);
		return [
			"Scope: every change on this task's branch.",
			`- Committed: \`git diff ${ref}...HEAD\``,
			"- Not committed yet: `git diff HEAD`, plus untracked files in `git status`",
		].join("\n");
	}
	if (scope.kind === "none") {
		return [
			`NO REVIEW SCOPE: this task shares its folder with other tasks, and ${NONE_REASON[scope.reason]}.`,
			"Do not review the folder's diff or history: it is other tasks' work. Review nothing, and say so when you hand the task back.",
		].join("\n");
	}
	const lines = [
		"Scope: this task shares its folder with other tasks, so the folder's own `git diff` and `git log` show their work too.",
		"Review only the changes below, which come from this task's own sessions.",
	];
	if (scope.commits.length > 0) {
		lines.push("", "Commits this task made (read each with `git show <id>`):");
		for (const commit of scope.commits) lines.push(`  ${commit.id} ${commit.subject}`.trimEnd());
	}
	if (scope.git && scope.changed.length > 0) {
		lines.push("", "Files this task edited that have uncommitted changes (`git diff HEAD -- <path>`):", pathList(scope.changed));
	}
	if (!scope.git && scope.changed.length > 0) {
		lines.push("", "Files this task edited (the folder is not a git repository, so read them whole):", pathList(scope.changed));
	}
	if (scope.untracked.length > 0) {
		lines.push("", "New files this task created that git does not track yet (read them whole):", pathList(scope.untracked));
	}
	if (scope.outside.length > 0) {
		const listed = scope.outside.slice(0, MAX_LISTED_OUTSIDE);
		lines.push("", "Files this task edited outside this folder (no folder diff covers them):", pathList(listed));
		if (scope.outside.length > listed.length) lines.push(`  ...and ${scope.outside.length - listed.length} more`);
	}
	lines.push(
		"",
		"Another task may have edited the same files: count a hunk as this task's only when it fits this task's description.",
		"Files changed only through shell commands and never committed are not listed.",
	);
	return lines.join("\n");
}

/** True when the prompt names either placeholder, so resolving a scope can matter. */
export function needsReviewScope(prompt: string): boolean {
	return prompt.includes("{reviewScope}") || prompt.includes("{baseBranch}");
}

/**
 * Substitute `{reviewScope}` in a column prompt. A shared-folder prompt that only
 * names `{baseBranch}` gets the scope appended, since its diff would cover other tasks.
 */
export function applyReviewScope(prompt: string, scope: ReviewScope): string {
	if (prompt.includes("{reviewScope}")) return prompt.replace(/\{reviewScope\}/g, () => renderReviewScope(scope));
	if (scope.kind !== "branch" && prompt.includes("{baseBranch}")) return `${prompt}\n\n${renderReviewScope(scope)}`;
	return prompt;
}
