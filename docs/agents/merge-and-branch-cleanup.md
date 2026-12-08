# Merge and branch cleanup

## Worktrees

Before selecting, switching or continuing on an implementation branch, identify the designated primary deployment checkout, the directory the running stack is deployed from, using reliable environment evidence. For example, inspect the running Compose project's `com.docker.compose.project.working_dir` container label, or use deployment configuration or owner confirmation that identifies the directory. Compare it with the current checkout and inspect the deployment checkout's branch. If its identity cannot be established reliably, report the uncertainty and obtain owner clarification before proceeding.

Reserve the designated deployment checkout for `main`. If it is unexpectedly on another branch, stop and report the condition; do not automatically switch or reset it. This check precedes implementation checkout selection and continuation on an existing topic branch, including in a separate worktree. Creating another worktree does not bypass it. Use separate worktrees for topic and integration branches.

Before creating or repurposing a worktree, state its path, branch and purpose. Reuse a suitable existing checkout from `git worktree list` when one is available. Name a long-lived integration checkout after its branch, such as `erp2-postgres-19` for `upgrade/postgres-19`, and a temporary implementation checkout after its ticket, such as `erp2-2071`.

Before live operator commands, confirm the deployment directory, the intended branch, no tracked changes (`git status --porcelain --untracked-files=no` prints nothing), and that `git rev-parse HEAD` is the approved deployment revision. When the procedure needs the current `main`, run `git fetch origin main` and require `HEAD` to equal `origin/main`. Intentional pinned-release and rollback procedures keep their pinned revision; compare against that instead. Stop on unexpected divergence or local changes. Never reset, force-switch or overwrite deployment work automatically.

When reporting remote branch existence during worktree discovery or other inspection, including retrospectives, follow [authoritative remote lookup](#report-remote-branch-existence).

### Check before removing a worktree

Run this before `git worktree remove`. A plain removal deletes ignored files without asking, and when it cannot delete an entry it can drop the worktree's registration and leave the directory behind. The check only reads and requires GNU `find`. Set `wt` to the absolute path of the worktree you intend to remove.

```bash
wt=/path/to/worktree
(
  stop() { printf 'STOP: %s\n' "$*" >&2; exit 1; }
  root=$(git -C "${wt:?Set the worktree path}" rev-parse --show-toplevel) || stop "$wt is not a Git checkout"
  changes=$(git -C "$root" status --porcelain --untracked-files=all --ignored=matching --ignore-submodules=none) \
    || stop "cannot read the status of $root"
  user_work=$(grep -v '^!! ' <<<"$changes" || true)
  ignored=$(grep '^!! ' <<<"$changes" || true)
  find_status=0
  blocked=$(find "$root" -type d \( ! -writable -o ! -executable \) ! -empty -prune -print) || find_status=$?
  found=0
  if [[ -n $user_work ]]; then
    printf 'USER WORK:\n%s\n' "$user_work"
    printf 'Remedy: have its owner commit it or move it out of the worktree.\n'
    found=1
  fi
  if [[ -n $blocked || $find_status != 0 ]]; then
    printf 'FILESYSTEM BLOCKERS (you cannot delete what these directories hold):\n%s\n' "$blocked"
    (( find_status == 0 )) || printf 'find could not inspect everything; see its errors.\n'
    printf 'Remedy: keep the worktree and ask the maintainer to restore your access to these paths.\n'
    found=1
  fi
  if [[ -n $ignored ]]; then
    printf 'IGNORED (removal deletes these):\n%s\n' "$ignored"
  fi
  (( found == 0 )) || stop "do not remove $root"
  if [[ -n $ignored ]]; then
    printf 'CONFIRM: inspect every ignored path above before removing %s\n' "$root"
    exit 2
  fi
  printf 'No blockers found in %s\n' "$root"
)
```

- **Exit 1, stop.** Either kind of blocker stops removal. Modified tracked files and untracked files are user work, whoever owns them and whether or not you can delete them. Filesystem blockers are non-empty directories you cannot write to or traverse; deleting an entry depends on the directory that holds it, not on who owns the entry. Resolve what the check printed, then rerun it. For prevention, see [containers that write into a worktree](docker-from-worktrees.md#containers-that-write-into-a-worktree).
- **Exit 2, confirm.** Ignored files are not disposable by default. Remove the worktree only after confirming that every listed path is regenerable, such as a dependency install or build output, or is temporary evidence confirmed disposable under the conditions below. Look inside a listed directory when its name does not settle that. Any other ignored path, such as a local environment file or notes, stops removal.

  Temporary `.scratch/<issue>/` evidence can be confirmed disposable only after all PRs associated with the evidence have merged and their durable review and verification records are complete under the [evidence lifecycle](skill-verification.md#hand-off-review-evidence). Inspect the actual contents; the directory name alone does not establish disposability. These disposal conditions also apply to evidence covering multiple issues or PRs. Evidence is disposable only when durable PR records do not depend on temporary local file references; if this cannot be established, preserve the evidence. Preserve unique required evidence, private evidence that must be retained, user work, and anything whose disposability cannot be established. Confirming evidence disposable does not waive any other pre-removal check, active-use check, commit-preservation requirement or owner-authorization requirement.
- **Exit 0.** No blockers or ignored paths were found.

The check does not detect two ways removal can lose work:

- Files marked `assume-unchanged` or `skip-worktree` can hide edits from `git status`, and removal deletes them.
- Commits made on a detached `HEAD` can be left without a ref. Before removing a detached worktree, confirm that an appropriate ref, such as a branch or tag, preserves its commits.

After exit 0, or exit 2 with every ignored path confirmed, and with those limitations considered, run `git worktree remove "$wt"` from another checkout. A clean result is a strong signal, not a guarantee: other conditions can still make removal fail. Do not answer a blocker or a failed removal with `sudo`, `chown`, `--force` or a recursive forced delete.

## Merge a PR into `main`

1. From the PR's topic branch, confirm the checkout is clean with `git status --short --branch --untracked-files=normal --ignore-submodules=none`. Confirm the PR targets `main` in the repository on `origin`, and that the local branch and its tip match the PR's head branch and commit. If either check fails, stop and report what needs attention.

   Before merging, check the repository's automatic branch deletion setting regardless of whether branch retention is required, using the existing read-only command `gh api repos/blur88/erp2 --jq '.delete_branch_on_merge'`. When the owner has restricted destructive cleanup, state whether GitHub will automatically delete the remote topic branch, or disclose that the setting could not be determined. Establish with the owner whether branch retention is required; resolve any ambiguity before merging.

   If branch retention is explicitly required beyond merge, stop and report the retention blocker before merge when automatic deletion is enabled or the setting cannot be established reliably. Obtain explicit owner approval for any necessary repository-setting change or other supported branch-retention mechanism. Approval alone does not establish retention: if disabling automatic deletion is approved, rerun the read-only check after the change and require `false` before merging; for another approved supported mechanism, require evidence that it actually protects the branch. Stop if retention cannot be established reliably. Skipping the cleanup script does not protect the branch from GitHub's automatic deletion; restoring a deleted branch afterwards is not the normal retention procedure.

   Immediately before merging, verify GitHub's current merge state and that every required check has passed on the exact head to be merged. Repeat this verification after a branch update, a PR description edit, a ready-for-review transition, or any other action that can change the merge state or checks. Report readiness as merge-ready, needing a branch update, or blocked by pending or failed checks or other merge blockers, identifying all applicable blockers. Merge only when the current head is merge-ready and its required checks have passed.

   After a branch update, determine which review conclusions still apply through the [review reassessment procedure](skill-verification.md#hand-off-review-evidence). Complete any applicable review reassessment successfully before merging.

   Follow the [integration-branch retention requirements](../../AGENTS.md#commit--pull-request-guidelines) and any longer issue-specific retention requirements. When branch retention is explicitly required, branch-deleting cleanup must not run until the retention requirement is satisfied and cleanup is authorized. This restriction covers every cleanup instruction below, including queued/already-merged PRs, other worktrees and subsequent cleanup retries. Continue applicable issue reconciliation in step 4, report `git worktree list`, and, after a final integration merge, perform [leftover ticket-worktree reconciliation](#reconcile-leftover-ticket-worktrees-after-a-final-integration-merge) even while branch deletion is deferred. Its inspection and reporting do not authorize cleanup.

2. Set `pr` to the PR number. When branch retention is required, after verifying retention in step 1, merge from that checkout using only this standalone command:

   ```bash
   gh pr merge "$pr" --merge --match-head-commit "$(git rev-parse HEAD)"
   ```

   For branches without deferred cleanup, merge and run cleanup from that checkout. Use a merge commit, the merge method enabled in this repository's GitHub settings.

   ```bash
   gh pr merge "$pr" --merge --match-head-commit "$(git rev-parse HEAD)" &&
     bash scripts/cleanup-merged-pr.sh "$pr"
   ```

   When `main` is checked out in another worktree, such as the primary deployment checkout, cleanup cannot switch to it from the topic worktree. Run only the `gh pr merge` command there. Once the PR has merged and the topic worktree is clean, run `git switch --detach` in it, then run the cleanup command from the `main` checkout. Cleanup fast-forwards that checkout, so wait while a live procedure or pinned release is using it.

   If the PR is queued, wait until GitHub reports it as merged and then run `bash scripts/cleanup-merged-pr.sh "$pr"` on its own. Use the cleanup command on its own for a PR that has already merged.

   Alternatively, clean up a merged topic worktree and local branch without fast-forwarding or otherwise moving the deployment checkout, regardless of its position relative to `origin/main`. Moving that checkout remains a separate operational decision; the script remains the other cleanup path. Existing owner authorization is required for each worktree removal and branch deletion; step 1 branch-retention requirements still apply. Run the commands below from another checkout of this repository, never the worktree being removed. Set `wt` to the topic worktree's absolute path and `branch` to its exact local branch name. At any failure below, stop, keep what remains and report the reason; forced removal or deletion is not permitted.

   1. Before removal, inspect and record the local branch tip (`git rev-parse --verify "refs/heads/$branch"`), the worktree HEAD (`git -C "$wt" rev-parse HEAD`), and any tracking ref's value (`git rev-parse --verify "refs/remotes/origin/$branch"`) as `expected_sha`. Use the [reconciliation refresh command and ancestry-check exit rules](#reconcile-leftover-ticket-worktrees-after-a-final-integration-merge) to refresh only `origin/main` and independently establish that **both** the local branch tip and worktree HEAD are ancestors of it. If either is unreadable or preservation is not established, keep everything and report. Apply the [pre-removal check](#check-before-removing-a-worktree), including its exit rules, limitations and linked `.scratch` evidence-disposability conditions, and follow the [reconciliation safeguards and applicable immediate pre-removal rechecks](#reconcile-leftover-ticket-worktrees-after-a-final-integration-merge), including active use, lock state and commit preservation.
   2. Run `git worktree remove "$wt"` without force. Continue only on success.
   3. Run `git branch -d -- "$branch"`. Success does **not** establish commit preservation in `main`: Git checks the branch's upstream or, without a usable upstream, the execution checkout's current HEAD, either of which may be stale or behind. Do not switch or advance the deployment checkout to make deletion succeed. If deletion refuses, retain the branch and its tracking ref, report Git's reason and stop; retaining the branch is an accepted outcome.
   4. Only after branch deletion succeeds, and with a valid, non-empty `expected_sha` recorded from the tracking ref during inspection, run `git ls-remote --exit-code --heads origin "refs/heads/$branch"` immediately before tracking-ref deletion, applying [remote-existence exit rules](#report-remote-branch-existence). Without that recorded SHA, retain the ref and skip deletion. Only exit 2 permits `git update-ref --no-deref -d "refs/remotes/origin/$branch" "$expected_sha"`. On exit 0, retain the ref and report that the remote branch exists; remote branch deletion is outside this path. On any other exit, retain the ref and report existence as unknown. If the expected-SHA guard fails, keep the ref and report its change.

3. Cleanup confirms the merge is on `origin/main`, switches to local `main` and fast-forwards it, then removes the PR's topic branch locally and on `origin`. If the checkout has no local `main`, cleanup creates it from `origin/main`. A branch GitHub already removed from `origin` counts as cleaned up.

4. If the merged PR implements multiple tickets, follow [post-merge issue reconciliation](issue-tracker.md#reconcile-after-a-multi-ticket-merge).

If cleanup reports a blocker, preserve the work and report the Git error or the branch state that prevented cleanup. Once resolved, rerun the cleanup command for the same PR. If it already switched to `main`, retry from there.

After a final integration PR merges into `main`, reconcile its leftover ticket worktrees using the steps below, including when branch cleanup is deferred. Once cleanup completes, report the worktree-to-branch mapping from `git worktree list`.

### Reconcile leftover ticket worktrees after a final integration merge

1. Identify the final integration PR and the ticket PRs merged into its integration branch. Read their merged state, base and head branch names, head SHAs and merge-commit SHAs from the issue tracker. Inspect Git's registered worktrees with `git worktree list --porcelain`. For a branch checkout, compare its branch and HEAD with that metadata and inspect subsequent history. For a detached checkout, compare its HEAD with the recorded ticket heads and integration merge commits, then inspect commit history to establish the connection to those PRs; the ticket procedure can leave it at an integration merge commit rather than its original ticket head. Directory names or ancestry alone do not establish a relationship. Keep uncertain matches, including detached worktrees without a reliable PR connection, in place and report the uncertainty.
2. Refresh the authoritative `main` reference with `git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main`. If fetching fails, stop reconciliation and report preservation as unknown. For each relevant registered worktree, read its current HEAD with `git -C "$wt" rev-parse HEAD` and run `git merge-base --is-ancestor "$head" refs/remotes/origin/main`, setting `wt` and `head` to that entry's absolute path and observed HEAD. Exit 0 establishes that HEAD is preserved in `origin/main`; exit 1 means it is not an ancestor; any other non-zero exit leaves preservation unknown. Keep worktrees whose preservation is not established. If a registered directory is missing or inaccessible, or its HEAD cannot be read reliably, preserve its registration and report HEAD and preservation as unknown; do not automatically prune or remove it.
3. Run the existing [pre-removal check](#check-before-removing-a-worktree) for each relevant worktree and apply its exit-status rules and limitations. Report each path, branch or detached state, HEAD, ancestry result and pre-removal check result, including blockers and ignored paths. Ancestry in `origin/main` alone does not establish that a worktree is safe to remove. Establish whether each worktree is still in use with its owner or active session. Preserve worktrees used by active sessions, locked worktrees (shown in the registered list), and any worktree whose active use cannot be ruled out. Preserve user work, private evidence and ignored files that are not demonstrably disposable; apply every applicable branch-retention requirement from the merge procedure above.
4. Discovery and inspection remain read-only apart from refreshing the remote reference: do not switch or detach worktrees, alter their files, or delete branches or worktrees. Present the inspection results and obtain explicit owner authorization for each identified leftover worktree before removing it. Authorization does not override blockers or retention requirements. Immediately before an authorized removal, recheck the PR relationship, active-use and lock state, applicable retention requirements and HEAD preservation, and run the linked pre-removal check again; remove only eligible worktrees from another checkout following that check's instructions. Report what was removed and what remains, with reasons.

### Report remote branch existence

Use an authoritative remote lookup when reporting whether a branch exists, including during deferred cleanup and retries. Local remote-tracking refs (`git branch -r`) can be stale and do not establish remote existence. With `branch` set to the exact branch name, run `git ls-remote --exit-code --heads origin "refs/heads/$branch"` and record its exit status:

- **Exit 0:** the branch exists; report the returned tip.
- **Exit 2:** the branch is absent. A branch GitHub already removed is absent, not pending deletion.
- **Any other non-zero exit:** the lookup failed; report existence as unknown and preserve the branch pending a successful lookup.

This lookup is read-only and does not authorize deletion or bypass branch-retention requirements.

## Ticket PRs into an integration branch

Use this procedure for a ticket PR merged into an [integration branch](../../AGENTS.md#commit--pull-request-guidelines). Run it from the ticket checkout after the merge. Set `pr` to the ticket PR number and `integ` to its integration base branch.

```bash
pr=2094
integ=upgrade/postgres-19
(
  stop() { printf 'STOP: %s\n' "$*" >&2; exit 1; }

  # 1. The PR merged into the intended integration branch, from this repository.
  meta=$(gh pr view "$pr" --json state,baseRefName,headRefName,headRefOid,isCrossRepository,mergeCommit \
    --jq '[.state,.baseRefName,.headRefName,.headRefOid,.isCrossRepository,.mergeCommit.oid]|@tsv') \
    || stop "cannot read PR $pr"
  IFS=$'\t' read -r state base topic head cross merge <<<"$meta"
  [[ $state == MERGED ]] || stop "PR $pr is $state, not MERGED"
  [[ $base == "$integ" ]] || stop "PR $pr targets $base, not $integ"
  [[ $cross == false ]] || stop "PR $pr comes from a fork"
  [[ -n $merge ]] || stop "PR $pr has no merge commit"
  [[ -n $topic && $topic != main && $topic != "$integ" ]] || stop "unexpected topic branch '$topic'"

  # 2. This checkout is clean, on the topic branch, and the topic still matches the merged PR head.
  [[ -z $(git status --porcelain --untracked-files=normal --ignore-submodules=none) ]] \
    || stop "this checkout has uncommitted or untracked changes"
  current=$(git symbolic-ref --quiet --short HEAD) || stop "this checkout is detached; run from the topic checkout"
  [[ $current == "$topic" ]] || stop "this checkout is on $current, not $topic"
  [[ $(git rev-parse --verify --quiet "refs/heads/$topic") == "$head" ]] \
    || stop "local $topic does not match the merged PR head $head"
  remote_tip=$(git ls-remote --refs origin "refs/heads/$topic") || stop "cannot read origin"
  remote_tip=${remote_tip%%[[:space:]]*}
  [[ -z $remote_tip || $remote_tip == "$head" ]] || stop "origin/$topic is $remote_tip, not the merged PR head $head"
  [[ $(git worktree list --porcelain | grep -cx "branch refs/heads/$topic") == 1 ]] \
    || stop "$topic is checked out in another worktree"

  # 3. The merge commit is on the remote integration branch.
  git fetch --no-tags origin "+refs/heads/$integ:refs/remotes/origin/$integ" || stop "cannot fetch $integ"
  git merge-base --is-ancestor "$merge" "refs/remotes/origin/$integ" || stop "merge $merge is not on origin/$integ"
  target=$(git rev-parse "refs/remotes/origin/$integ")

  # 4. Bring the integration branch to the remote tip, fast-forward only.
  integ_wt=$(git worktree list --porcelain \
    | awk -v want="branch refs/heads/$integ" '/^worktree /{path=substr($0, 10)} $0 == want {print path}')
  if [[ -n $integ_wt ]]; then
    # It lives in its own worktree: update it in place, and detach this checkout at the same commit.
    [[ -z $(git -C "$integ_wt" status --porcelain --untracked-files=normal --ignore-submodules=none) ]] \
      || stop "$integ_wt has uncommitted or untracked changes"
    git -C "$integ_wt" merge --ff-only --no-autostash "refs/remotes/origin/$integ" \
      || stop "$integ in $integ_wt cannot fast-forward to origin/$integ"
    [[ $(git -C "$integ_wt" rev-parse HEAD) == "$target" ]] || stop "$integ_wt is not at $target"
    git switch --detach "$target" || stop "cannot detach this checkout at $target"
  elif git show-ref --verify --quiet "refs/heads/$integ"; then
    git switch --no-overwrite-ignore "$integ" || stop "cannot switch to $integ"
    git merge --ff-only --no-autostash "refs/remotes/origin/$integ" || stop "$integ cannot fast-forward to origin/$integ"
  else
    git switch --no-overwrite-ignore -c "$integ" "refs/remotes/origin/$integ" || stop "cannot create $integ"
  fi
  [[ $(git rev-parse HEAD) == "$target" ]] || stop "this checkout is not at $target"

  # 5. Delete only this ticket's topic branch, now that every check has passed.
  git merge-base --is-ancestor "$head" HEAD || stop "$head is not contained in HEAD"
  if [[ -n $remote_tip ]]; then
    git push --force-with-lease="refs/heads/$topic:$head" origin ":refs/heads/$topic" \
      || stop "cannot delete origin/$topic"
  fi
  git branch -d -- "$topic" || stop "git branch -d refused $topic"

  # 6. Report what actually happened.
  printf 'merge %s on origin/%s; integration tip %s; deleted %s (was %s)\n' "$merge" "$integ" "$target" "$topic" "$head"
  checkout=$(git rev-parse --show-toplevel) || stop "cannot determine this checkout's path"
  checkout_branch=$(git symbolic-ref --quiet --short HEAD) || checkout_branch='detached HEAD'
  printf 'Checkout %s (%s) at %s\n' "$checkout" "$checkout_branch" "$(git rev-parse HEAD)"
  main_wt=$(git worktree list --porcelain \
    | awk '/^worktree /{path=substr($0, 10)} $0 == "branch refs/heads/main" {print path}')
  if [[ -n $main_wt && $main_wt != "$checkout" ]]; then
    printf 'To return to main, use %s\n' "$main_wt"
  elif [[ $checkout_branch != main ]]; then
    printf 'To return to main, run git switch main\n'
  fi
  git worktree list
)
```

Inspect the worktree list for leftover ticket checkouts. For each one, report its path, branch or detached state, HEAD, and any uncommitted or untracked changes. Use `git -C <path> status --short --branch --untracked-files=normal --ignore-submodules=none` and `git -C <path> rev-parse HEAD`. Keep leftover worktrees in place during cleanup; after the final integration PR merges into `main`, follow [leftover ticket-worktree reconciliation](#reconcile-leftover-ticket-worktrees-after-a-final-integration-merge). Get explicit authorization before removing any worktree that contains user work. Before any removal, run the [pre-removal check](#check-before-removing-a-worktree).

When syncing `main` into `upgrade/postgres-19`, follow the [integration sync guidance in #2062](https://github.com/blur88/erp2/issues/2062#issuecomment-7191860249).
