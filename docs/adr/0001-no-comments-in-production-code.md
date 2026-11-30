# 0001 No comments in production code

Status: accepted, 2026-11-30

## Context

Code under `apps/` and `packages/` held about 7,400 comments. Most restated the symbol name or the next statement. Some described code that had changed. Some excused a shortcut, and agents that read the code copied the shortcut. The comments that held real knowledge (a unit, what `null` means, an ordering constraint) were spread across hundreds of files.

## Decision

- Code under `apps/` and `packages/` takes no comments. Compiler, bundler and formatter directives (`@ts-expect-error`, `@vite-ignore`, `#__PURE__`, `prettier-ignore` and similar) are not comments for this rule.
- Knowledge that the code cannot show goes into an ADR in this directory. The area files `0002`–`0010` hold the decisions that were in comments, grouped by package and source file.
- A shortcut goes into an issue with a fix, not into a comment that accepts it.
- `node scripts/check-comments.mjs` runs in CI. It counts comments per file and fails when a file has more than `scripts/comment-baseline.json` allows. A third-party licence credit stays as a comment and is counted in the baseline. The baseline only falls: after a change deletes comments, `--update` lowers it, and a stale baseline also fails the check. Files that still hold comments are listed in the baseline.

## Consequences

- A reader of a symbol looks in the area ADR for its constraints. Names and types carry what they can; a unit or a null meaning belongs in the type or the name when that is possible.
- `tests/` and `scripts/` are outside this rule.
