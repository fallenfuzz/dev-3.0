# Task-scoped review in shared folders

## Context

A column agent (AI Review, or a custom column with an agent) gets `{baseBranch}` replaced by the compare ref and runs `git diff` against it. A task in a project with the git workflow off has no branch: it shares the project folder, and HEAD, with every other task. `git diff <ref>` there shows every task's committed and uncommitted work, so a review of task A reviews B's work too, and the default prompt then fixes it. The AI Review column is still hidden for such projects (`projectBoardColumns`), so this change only prepares the scope it would need; custom columns with agents already run there.

## Decision

`src/bun/task-review-scope.ts` resolves a scope at column-agent launch and `{reviewScope}` renders it:

- **Worktree task** (any folder `isDev3OwnedFolder` accepts): the branch, `git diff <ref>...HEAD` plus `git diff HEAD` and untracked files.
- **Shared folder** (`taskFolderIsShared`, the same test `task-sessions.ts` uses to decide whether to record session ids): parse only the task's own transcripts (`agent-sessions.json` plus pane session ids, as the conversation archive does), then
  - files: every path a `file.write`, `file.edit` or `file.patch` call named. In-folder paths are narrowed by git to those that still differ from HEAD (`git diff HEAD --name-only`) or are untracked and not ignored. Paths outside the folder are listed as is.
  - commits: a folder commit is the task's when its committer time falls inside the span of one of the task's own shell calls whose command names `commit`, `cherry-pick` or `revert` (call timestamp minus 2s to result timestamp plus 2s; merges excluded), or when git printed its id (`[branch abc1234] subject`) in such a call's output and HEAD reaches it.
- **Nothing attributable** (no recorded session, no edits, or nothing still differs): an explicit `NO REVIEW SCOPE` text that tells the agent not to review the folder's diff.

The built-in review prompt now opens with `{reviewScope}`. A prompt that names only `{baseBranch}` keeps its old behaviour in a worktree; in a shared folder the scope is appended, because its diff would cover other tasks. Prompts naming neither placeholder are untouched, since a custom column agent need not review anything.

## Why the transcript, and why time windows for commits

- **`diffs/` snapshots** (`saveDiffSnapshot`) run `git diff <ref>...HEAD` in the task folder: in a shared folder that is the whole folder. Not usable.
- **Commit id from `git commit` output** alone misses `git commit -q`, which agents use often. Checked on a live shared-folder board: one task with six commits printed no id at all.
- **Commit trailer or `(seq:N)` in the subject**: a protocol convention, not something dev3 can rely on for every agent and every project. It also needs a project-qualified id, since two boards can share one folder and number tasks from 1 each.
- **Commits since the task was created that touch its files**: shared files such as a project's status doc are edited by most tasks, so this takes in other tasks' commits.
- **Time windows**: deterministic given the transcript, independent of agent output flags. Measured on a live board with 30 shared-folder tasks whose commit subjects carry `(seq:N)`: 37 commits attributed, none to the wrong task.

## Risks

- Two tasks committing in the same seconds-wide window both claim both commits. Rare, and the review then over-covers rather than under-covers.
- Files changed only by shell commands (`sed -i`, heredocs, scripts) and never committed are invisible. The scope text says so.
- Another task may have edited the same file; the uncommitted diff of that file then mixes both. The scope text tells the agent to count a hunk only when it fits this task's description.
- Transcripts are parsed on the main process at launch. Measured 3 to 51 ms per task on a live board.

## Alternatives considered

- **A `dev3 task diff` CLI**: the agent would have to call it, and every prompt would need to know to. A placeholder keeps prompts worktree-agnostic and can still be backed by a CLI later.
- **Recording HEAD before and after each tool call in a hook**: precise for commits, but adds a git call to every tool call of every shared-folder agent.
