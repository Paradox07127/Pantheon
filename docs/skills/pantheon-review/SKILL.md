---
name: pantheon-review
description: Use when you finished committed changes in a project that is open in Pantheon and want a model from another vendor to review them, or when the user asks you to land a branch through the project gate. Runs `pantheon review` and `pantheon land` and reads their output and exit codes.
---

# Review and land with Pantheon

Pantheon must be running, and the repository must be open as a project in it. Run `pantheon` from the checkout. If `pantheon` is not on the PATH, run `pnpm cli` from the Pantheon source checkout instead.

## Review committed changes

1. Commit what you want reviewed. The review reads commits only; uncommitted changes are not in it.
2. Run `pantheon review`. In a linked worktree the base is the branch checked out in the main project directory. In the main checkout, pass the base: `pantheon review --base main`. A range also works: `pantheon review main..HEAD`.
3. Optional:
   - `--runtime NAME`, once per reviewer, for example `--runtime codex`.
   - `--fallback NAME` for the runtime that takes over when a reviewer hits its usage limit.
   - `--focus TEXT` for what the reviewers must look at closely.
   - `--paths A,B` to review only those paths.
4. The command waits for the result. Run it in the background if your harness stops foreground commands after a few minutes. Do not start a second review of the same range while one runs.

Exit codes:

| Code | Meaning                                                                         | What you do                                                                                       |
| ---- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 0    | Every reviewer passed.                                                          | Report the pass.                                                                                  |
| 1    | A blocking finding or a fail verdict.                                           | Fix each blocking finding, commit, and review again.                                              |
| 2    | The review failed, is incomplete, was refused, or the daemon could not be read. | Read the `no verdict (...)` and `incomplete:` lines and report them. Do not count this as a pass. |
| 64   | Usage error.                                                                    | Correct the arguments.                                                                            |

Each open finding prints as `file:line [mark] runtime: impact`, then its `id`, `quote` and `evidence`. Check the evidence in the code before you change anything; a reviewer can be wrong.

When you decide a finding, record the outcome:

```sh
pantheon review resolve REVIEW_ID FINDING_ID fixed|intentional|not_worth_it|wrong --note "why"
```

A large diff is split into parts. Each part prints `PART i/n` and its own result; the exit code is 1 when any part blocks.

## Land a branch

Land only when the user asks you to.

```sh
pantheon land [BRANCH] [--message "One commit title"]
```

Without `BRANCH` it lands the branch of the current directory onto the branch checked out in the project directory. Progress goes to stderr. Exit 0 means `landed ...` or `no changes: ...`. Exit 1 prints `blocked: REASON`:

- A failed gate prints its output. Fix the cause, commit, and land again.
- `conflicts:` lists the files. Merge the target branch into your branch, resolve, commit, and land again.
- `no_gate_commands`: the project has no gate yet. Tell the user and show the command it printed.
- `gate_files_changed` or `tests_dropped:...`: the change touches the gate or drops tests. Show the user what it printed. Do not add `--allow-gate-change` unless the user says so.

`pantheon land --cancel [BRANCH]` stops a queued or running landing before it moves the project directory.
