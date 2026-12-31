# Nightly conflict sessions

When the daily upstream merge conflicts, GMACKO Nightly aborts the CI merge and
starts a resolution thread in a worktree on gmacko-mini. The release stays
blocked until the resulting PR passes checks and merges. A clean merge follows
the existing release path.

The sync job runs on the Mini as the user who runs T3 Code there, so it starts
the thread with the desktop app's own `t3` command. That command signs in for
one call and signs out again. Do not replace it with a stored MCP token: those
expire after 30 days, and the sync then stays blocked until someone notices.

Register the T3 Code checkout as a project on gmacko-mini and keep the desktop
app running there. In the Forgejo `gmackie/t3code` repository's Actions
configuration, set:

- Variable `T3_CONFLICT_PROJECT_ID`: the registered T3 Code project ID.
- Optional variable `T3_CONFLICT_CLI`: the `t3` command, when it is not
  `/Users/mackieg/.t3-gmacko/bin/t3`.

The thread runs in `auto` mode. The failed sync log prints which thread it is. The title
names the upstream and lane commits, and a rerun for the same two commits
returns the existing thread unless it failed or was stopped. A different commit
on either side starts a new one. When no thread can be started, the log says
why and the conflicted release still does not proceed.

Run the handoff's tests with:

```sh
node --test scripts/nightly-conflict-session.test.mjs
```
