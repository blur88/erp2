# Verification at implementation and review entry points

## Risk levels

Scale process effort to risk, not the quality standard. Every applicable [Change-Scoped Verification](../../AGENTS.md#change-scoped-verification-required-before-pr) command runs at every level, and both Standards and Spec assessments run for every review (Spec is skipped only when no spec exists).

A change is **high-risk** when it can reasonably cause material harm to, for example:

- financial or accounting integrity: ledger entries, calculations, balances, payment allocation, reconciliation, financial reporting;
- inventory integrity: stock quantities, movements, valuation, costing;
- concurrency and transaction integrity: races, locking, duplicate processing, lost updates, transaction boundaries;
- security and access control: authentication, authorization, privilege boundaries, sensitive data exposure;
- data integrity and recovery: destructive operations, migrations, data loss, backup, rollback;
- release and deployment integrity: versioning, artifacts, deployment correctness, compatibility, recoverability;
- engineering controls: CI verification, required checks, rulesets, merge safeguards, review and verification procedures;
- critical operations: runbook steps or operational changes that affect availability or recoverability.

Judge the behavior affected, credible failure modes, and consequences, including interactions between small changes, not the module, file count, or size. A presentation-only change to an accounting page may be low-risk; a one-line change to a financial calculation or transaction boundary is high-risk. When material risk is uncertain, use the more rigorous level until it is resolved.

- **Low-risk:** lightweight planning, targeted verification, and the lightweight handoff in [Hand off review evidence](#hand-off-review-evidence).
- **Standard-risk:** scale planning, evidence, snapshot use, and re-review scope to the actual impact.
- **High-risk:** the full procedure below, including the evidence snapshot and independent reassessment.

Whoever runs the review states the level and a one-line reason in both reviewer briefs. Either reviewer may challenge it; a disagreement resolves to the higher level.

## Plan before editing

1. Identify the active skill and its owner from the loaded source path. See [Matt Pocock skill entry points](#matt-pocock-skill-entry-points) for that plugin. Read the issue or spec and, for an existing issue, follow [existing-work discovery](#discover-existing-issue-work) before planning implementation. Read the repository's [Testing Guidelines](../../AGENTS.md#testing-guidelines) and [Change-Scoped Verification](../../AGENTS.md#change-scoped-verification-required-before-pr).
2. Search for existing regression tests and map them to each acceptance criterion.
   - When planning tests for new or changed query behavior whose correctness depends on PostgreSQL semantics, apply the [PostgreSQL evidence requirement](../../CODING_STANDARDS.md#acceptance-criterion-evidence-in-reviews).
   - Record the test path and behavior it covers, any new or updated test needed, and any behavior that needs a real component to verify. For criteria with no applicable automated test, record the planned manual verification.
   - When planning a runbook rehearsal, read [Runbook rehearsal evidence](../../CODING_STANDARDS.md#runbook-rehearsal-evidence).
   - For a destructive operation, plan tests from its actual risks. For example, fail the final step of a multi-step transaction to show that earlier changes roll back, as the [incoming-FK case](https://github.com/blur88/erp2/blob/72457d1f7b0e172d297ce456713e80d49ffc2b7e/backend/test/drop-application-backup-tables.e2e-spec.ts#L49-L71) in PR #2069 does. Or apply a repeatable cleanup and repeat it as a no-op, as its [Redis cleanup test](https://github.com/blur88/erp2/blob/72457d1f7b0e172d297ce456713e80d49ffc2b7e/scripts/__tests__/redis-cleanup-guards.test.js#L107-L116) does.
   - In a delegated implementation, give each implementer the relevant criteria and plan, then have them confirm the plan in their worktree before editing. Each implementer follows [Worktrees](merge-and-branch-cleanup.md#worktrees) when creating or repurposing one.
   - For Dockerfile package upgrades, see [Alpine package upgrade evidence](../deployment/DOCKER_SCOUT_BASE_IMAGE_RECOMMENDATIONS.md#alpine-package-upgrade-evidence).
3. Scale this plan to the [risk level](#risk-levels). Record the focused commands to use during implementation and the applicable final commands selected from the planned file changes. Follow [Verification waits](verification-waits.md) to choose local or CI execution for each applicable full suite. Use focused checks while editing and collect final verification on the review candidate. Revisit the plan when the changed files or criteria change. For persistent evidence handoff between sessions before a PR exists, use `.scratch/<issue>/evidence-<sha>.md` in the relevant worktree as described in [Hand off review evidence](#hand-off-review-evidence).

## Discover existing issue work

Before giving issue-specific advice, starting implementation, or reviewing existing issue work:

1. Look for the issue's PRs (including closed and merged PRs), the current branch, matching local and remote branches, `git worktree list`, and the target branch the ticket documents. When reporting whether a remote branch exists, follow [authoritative remote lookup](merge-and-branch-cleanup.md#report-remote-branch-existence); local remote-tracking refs may be stale. A clean default-branch checkout does not establish that no work exists. Resolve refs and inspect work in place, preserving the current checkout and uncommitted work throughout discovery.
2. Confirm each candidate belongs to the issue by a head branch starting with the [issue-linked](../../AGENTS.md#commit--pull-request-guidelines) `<type>/<issue>-` prefix or a PR body reference that claims the work, such as `Closes #<issue>` or `Tracks #<issue>`. For a PR using `Refs #<issue>`, use the issue-linked branch prefix to confirm the claim. A number search or a passing mention alone also matches unrelated PRs.
3. Inspect the confirmed work's changes, PR and merge status, and available verification or review evidence to decide whether to continue implementation, review it, or treat its implementation as already complete. An explicitly requested review still proceeds when implementation is complete; follow the applicable review-range resolution requirements. Reuse suitable existing work instead of creating a duplicate branch or restarting completed implementation. Before repeating checks, inspect existing qualifying evidence in the PR or `.scratch/<issue>/evidence-<sha>.md` in the relevant worktree; see [Hand off review evidence](#hand-off-review-evidence).
4. Report ambiguous or conflicting matches without guessing or switching branches automatically. When no work is found, report that result before starting new implementation.

## Resolve an issue-only review

Use this convention for `/code-review <issue-number>` and equivalent requests. An explicit starting commit or comparison range from the maintainer takes precedence.

1. Read the issue and its acceptance criteria. For a parent spec, resolve the child tickets (sub-issues) whose work is under review, usually the open ones with a PR, in its place.
2. Follow [existing-work discovery](#discover-existing-issue-work) to find and confirm the ticket's work and existing evidence.
3. Take the target from the PR's `baseRefName`, or without a PR from the ticket's documented target, such as an [integration branch](../../AGENTS.md#commit--pull-request-guidelines). Use `main` only when it is the intended target. Review the PR's `headRefOid` (or the branch head) and, after refreshing `origin/<target>`, record its merge base with that head as the fixed base SHA. For a merged PR, compute the merge base against the merge commit's first parent instead. Record both SHAs in the [review evidence](#hand-off-review-evidence).
4. Report any ambiguity that remains, such as no match, several plausible matches or an unclear target, instead of guessing.

## Hand off review evidence

1. Find the delegation step in the loaded review skill. Before dispatch, collect the review evidence: the [risk level](#risk-levels) and its reason, the base and reviewed head SHAs, the issue or spec and its criteria, and the evidence required by [Acceptance-criterion evidence in reviews](../../CODING_STANDARDS.md#acceptance-criterion-evidence-in-reviews). Include each command's working directory and exit status or CI conclusion, plus any pending checks and gaps. Follow [Verification waits](verification-waits.md) to reuse the same completed runs.
   - For a high-risk review, or whenever a runbook rehearsal was performed, write the evidence as one Markdown snapshot in a temporary location both reviewers can access. Use a snapshot for a standard-risk review when its benefit justifies it.
   - Otherwise, put the evidence inline, identical in both reviewer briefs.
2. Before repeating verification commands, the delegating agent and each independent reviewer must locate existing evidence in the relevant worktree's `.scratch/<issue>/evidence-<sha>.md` or the PR's Verification section, check its applicability to the reviewed revision and required checks, and reuse qualifying evidence. For an initial independent assessment, the delegating agent locates and extracts the applicable requirements, reviewed changes and neutral verification evidence, excluding earlier review conclusions and the implementer's or delegator's own assessments, including per-criterion verdicts. Reviewers use this neutral handoff instead of independently locating the persistent evidence handoff or PR Verification section, while retaining responsibility for checking evidence applicability and sufficiency. Prior review conclusions serve only reassessment and carry-forward under step 4. Give each reviewer the same evidence (the same snapshot path when one is used) alongside their axis-specific brief and the linked evidence and review standards. Each axis-specific brief must apply [Acceptance-criterion evidence in reviews](../../CODING_STANDARDS.md#acceptance-criterion-evidence-in-reviews), including per-criterion verdicts and any issue-specific commit or Release requirements. Plugin output-length limits do not override those requirements. When using a snapshot, confirm both can read it before assessment and keep it unchanged throughout the review round.
3. If required evidence is pending or missing, defer the affected assessment or mark both assignments **preliminary, code-only**. Preserve each reviewer's per-criterion verdicts when reporting.
4. Run independent Standards and Spec assessments for the initial review. Each assessment runs in its own reviewer context, separate from the implementer and the other review axis; different models or providers are not required. When the reviewed head SHA changes, inspect `git diff <previous> <new>` and map the changes to prior findings and affected criteria. Verify clearly non-substantive changes, such as wording or formatting, directly. Use focused independent re-review on each axis where substantive changes affect its findings or criteria. Changes that meet the [high-risk](#risk-levels) definition require independent reassessment on the affected axes regardless of size. Repeat both full reviews if the changes invalidate substantial parts of the prior assessment or the risk cannot be bounded reliably.
   - Record each assessment's axis, reviewed range, conclusion and any carry-forward rationale in the PR's Verification section, using the existing evidence handoff before a PR exists. When a persistent local handoff is needed between separate implementation and review sessions before a PR exists, write the evidence collected in step 1, sanitized and SHA-specific with remaining gaps, to `.scratch/<issue>/evidence-<sha>.md` in the relevant worktree. Once a PR exists, its Verification section remains the durable review summary.
   - When the reviewed head SHA or evidence changes, recheck the risk level and refresh the evidence. When using a snapshot, write the refreshed one to a new file and use it for any reassessments. At every level, record which earlier conclusions still apply, which were reassessed, and why. Present SHA-specific execution evidence only for the revision it ran on. Follow [Plan before editing, step 3](#plan-before-editing) for final-candidate verification.

## Matt Pocock skill entry points

The installed plugin's `implement`, `implement-spec`, and `code-review` skills rely on the agent's repository instructions to reach this handoff. [AGENTS.md](../../AGENTS.md#workflow-entry-points) provides the entry points, and [CLAUDE.md](../../CLAUDE.md) imports AGENTS.md so Claude Code loads them. The local copies of these skills under `.agents/skills/` are untracked and Git-ignored, and an agent can still load them. Apply the repository instructions with whichever copy loads. Maintain the handoff here and leave shared plugin and upstream installations untouched.
