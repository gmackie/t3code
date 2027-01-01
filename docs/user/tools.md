# Skills and MCP servers

**Settings → Tools** controls what agents can use on an environment: the skills they load and the
MCP servers T3 Code gives them. Pick a project in the settings crumb to change them for that
project only. Turning off a server blocks new calls from open threads immediately. Agents that can
resume a conversation pick up new servers and configuration changes on the next turn. If background
work keeps the session busy, let it finish and try again. For agents that can’t resume, use
**Restart agent session** in the command palette.

## Skills

The **Skills** tab lists every skill the environment's agents find, grouped by where it lives: the
selected project, your personal folders (such as `~/.agents/skills` and `~/.claude/skills`), and
plugins. A skill is listed once even when several folders or agents have it.

Turning a skill off removes it from the composer's skill menu and hides it from Claude, Codex,
Grok Build, OpenCode and GitHub Copilot sessions. Other agents may still use it. A skill switched
off in the agent's own settings shows as off and can't be turned on here.

To hide skills in the environment's settings file, use `"disabledSkills": ["grill-me"]` with each skill's exact name.

With a project selected, a switch overrides the environment for that project only: you can turn a
skill off for one project, or back on where the environment has it off.
In **Settings → Tools**, select the environment and **All projects**. Choose **Add server** for a new configuration or **Found in your agents → Add** to copy an existing one. Both apply to the whole environment. For [one project](#per-project), ask an agent to add the server there.

Mark credentials **Secret**. Supply keys and sign in again on each host. To connect another app to T3 Code see [Outside agents](./outside-agents.md).

Command servers normally start on demand. Enable **Start with every session** for file watchers or ports. Codex picks up changes on the next message after background work finishes. For stale tools or startup failures run **Restart agent session** in the command palette.

## MCP servers

The **MCP servers** tab controls which servers your agents can reach through T3 Code. Supported
agents connect to one MCP server, `t3code-gmacko`. T3 Code starts local commands, connects to remote
servers and keeps their credentials on the environment. Servers an agent loads from its own config
still work independently. T3 Code leaves those files alone.

Ask your agent to find a tool by server name or describe what you want it to do. The agent uses
`tool_search` to discover tools and `tool_call` to call one by its full name, such as `docs.search`.
In Code Mode (`code_mode`), it can combine calls and filter results in isolated JavaScript. For
example, it can search two issue trackers and return a single list of open bugs. The script has no
direct access to files or the network. In Plan mode or when the agent needs approval, it uses
`tool_call` for connected servers so you can review each operation.

**Add server** takes a command (such as `npx -y @playwright/mcp`) or a URL. Pasting the JSON
snippet from a server's documentation fills in the form. Environment variables and headers are
marked secret by default: secret values are stored on the environment and never shown again, so
leave the field empty to keep one or type a new value to replace it. Adding or editing a server
needs permission to manage providers, because a server runs on the environment for every agent.

You can also ask an agent to add a server, for the environment or for one project: it asks you for
any key in a private card, and T3 Code keeps the key in its secret store. Servers live under
`mcpServers` in the environment's `<t3-home>/userdata/settings.json` (`~/.t3/userdata/settings.json`
by default), and T3 Code picks up edits to that file as soon as it's saved. Rather than writing a key
into the file, name an environment variable as `${NAME}`, `${NAME:-default}` or `${env:NAME}`:
Use lowercase server names beginning with a letter, up to 48 letters, digits, underscores or hyphens. Names `t3-code` and `t3-code-direct` are reserved. Invalid JSON can reset behavior to defaults until fixed.

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

A missing host variable skips the server. Check the server log and [service environment](./background-service.md#configure-the-service-environment). Preserve `"valueRedacted": true` entries and set secrets again after renaming. To disable a server use `"enabled": false`.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. T3 Code reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

### Gmacko Portal MCP

Use the portal for cloud accounts that should keep working when your computers are offline.
An authorized outside client connects to the portal's HTTPS `/mcp` endpoint and can use only
cloud connections. Your Mac's commands, account tokens and environment variables stay on that Mac.

On mobile, open **Settings → Agents → Gmacko Portal MCP**. Sign in to gmackonnect, then
choose **Sign in to shared portal**. Use the same Nathan account and keep the three portal
permissions selected. Leave fleet access off. The gmackonnect relay stores the encrypted
sign-in and forwards cloud tool calls. Every machine linked to that account, including ones
you link later, can use the tools you allow without another portal sign-in.

1. Choose **Open portal** to connect Gatekeeper and authorize the services you want to use.
2. In **Manage portal → Tools**, expand a connection to enable it and choose individual tools.
   Enabling a connection starts with reviewed reads. Previously paused tools stay paused.
   Turning a tool off hides it and blocks calls across the portal account. A restricted tool
   still needs permission from Gatekeeper. Refresh after an interrupted change.
   You can also ask an agent in Full Access and Default mode to list a connection's tools, turn
   one on or off, or turn a whole connection on or off. Turning something off applies at once.
   Before turning a tool or connection on, T3 Code asks you in the thread, and the agent cannot
   answer for you. A connection an agent turns on starts with every reviewed tool you have not
   paused, after one approval. This works in Claude and Codex threads; other agents can only
   turn things off. Only tools listed under the connection can be turned on. A tool missing
   there needs a Gatekeeper and Nathan review first.
3. Ask the agent to search for a cloud tool. In `t3code-gmacko`, the agent can use
   `gmacko.portal_search_tools`, inspect the schema with `gmacko.portal_describe`, then use
   `gmacko.portal_call`. Cloud Code Mode can combine enabled Gatekeeper tools. Use T3's local
   Code Mode to combine local tools.

Use **Access** to revoke other clients and **Activity** to review recent calls. **Sign out of
shared portal** removes shared access for all linked machines. Separate sign-ins and connected
Gatekeeper accounts stay in place.

When Runway is available through the portal, **Relay release** in an environment's settings
shows a release's decision, execution and delivery separately, for the stage the machine is
enrolled in. Look up a merge SHA to inspect its plan, or enter an operation ID to follow the same
release from another machine. A production machine can only read releases, not request them.
Reviewers decide in Gmacko, never in T3 Code. If a request's reply is lost, check its status
instead of submitting it again. The release stays on hold until Runway access is verified for
that environment.

For a local-only machine or a different portal, expand the machine on mobile and choose
**Set up a separate portal**. On web or desktop, select the environment under
**Settings → Tools → MCP servers** and choose **Add portal**. Enter the HTTPS origin or
`/mcp` URL and an OAuth client ID if provided. Save and choose **Sign in**. You can leave
the Labs MCP gateway switch off. A machine's own `gmacko` server takes precedence even when
disabled. Remove that entry to use the shared sign-in again. Project, thread and organization
restrictions still apply.

Turn on **Use only the portal and local T3 tools** for an environment to give agents a single
`t3code-gmacko` connection. It includes T3's built-in tools and the signed-in `gmacko` portal.
**Agent browser tabs** stays available when it is turned on. Other saved servers, project
overrides and the separate computer connection are paused. If the portal is offline or removed,
local T3 tools remain available. Turn the switch off to restore the saved servers. Start a fresh
session to apply the change to an already running agent.

You can also ask a local agent in Full Access and Default mode to turn portal-only mode on or
off for this environment. It can check the current mode and list saved servers without changing
their settings. To retain selected machine tools behind the single portal, include their saved names
in the same update, for example `{"name":"gmacko","server":{"portalOnly":true,"machineServers":["docs","build"]}}`.
Only enabled environment-level stdio and loopback servers without plugins or OAuth qualify. The
tools run on their host and never appear in the cloud catalog. Linked calls still need explicit
grants.

For a saved HTTPS server that needs a local header, add `hostedServers` to the same update.
Each entry needs its saved name and exact HTTPS URL. Include `projectId` inside the entry for
a project-specific connection. For example, `{"name":"reports","url":"https://analytics.example.com/mcp","projectId":"project-reports"}`
keeps that connection in its original project. Its credentials stay with T3. The cloud portal
cannot use it. Each mode update clears any list you omit, including when you use the Settings switch.

T3 also suppresses native MCP connections where the provider supports it. Providers that load
their own plugins or enforce managed configuration can still expose tools independently.

**Manage portal connections**, **View environments** and **Orchestrate work across environments**
are additional permissions. Sign out before editing the URL or permissions and sign in again
afterward. Removing the portal from one T3 environment leaves the Gatekeeper account connected.

To route work, use a T3 client registered for fleet access, enable the destination in the portal
and approve the link in T3. A T3 session can read a linked environment, launch a thread, change
preferences, toggle an MCP server or request an update with `gmacko.portal_environment_route`.
Only the destination ID and operation go to the cloud. T3 sends the input over the live link and
the destination checks its own permissions. If the Mac is offline, the operation cannot run.

### Share a local tool with a linked environment

By default a local command belongs to this environment. To let a trusted T3 peer call selected
tools directly, use an approved full-access link and a full-access thread in default mode.
Full-access links can also start work on the destination. Grant them only to trusted machines.

1. On the calling environment, ask the agent to use `t3_linked_mcp` with `action: "identify"`
   and the destination's `environmentId`. Check the returned session ID against
   `t3 auth session list --json` on the destination.
2. On the destination, set `T3CODE_MCP_LINK_GRANTS_FILE` to the absolute path of a JSON file
   the owner controls. Start the T3 server with that setting. For example, this grants one
   incoming session access to the `lookup` tool on the enabled `docs` command server.

   ```json
   { "incoming-session-id": { "docs": ["lookup"] } }
   ```

3. Ask the agent to list or call the shared tool with `t3_linked_mcp`, the same environment ID
   and the server name. The command runs on the destination. Only approved tool names on
   environment-wide stdio servers are eligible. The destination starts a fresh process for each
   request in T3's working directory. Tool results go back to the calling thread. Any edit to
   the grants file interrupts active shared calls. Remove a grant, disable the server or revoke
   the link to stop further calls.

### Control the T3 instance

Agents can manage MCP servers, preferences, threads and devices on the selected T3 server.
Turning an MCP server off preserves its configuration. Removing it deletes that entry.
Two optional capabilities require explicit host configuration and full access.

- To let an agent stage or apply an update, start the server with `T3CODE_MCP_ALLOW_UPDATES=1`.
  Ask for an update check first. Installation requires the exact newer version on the current
  release track. Only a supported background service can stage a version. Applying an update
  may disconnect the session. Recheck the running version before retrying.
- To allow Rex, start a local Rex session and set `T3CODE_REX_SESSION` to its full session ID
  before starting T3. An agent can list blocks, run a command in a new pane and capture output
  in that session. Leave this unset to keep Rex unavailable.

### Servers that sign in with OAuth

For a URL server added to an environment, turn on **Settings → Labs → MCP gateway**. Under
**Settings → Tools → MCP servers**, choose **Sign in** on its row. You can also sign in from a
notice in the thread when your agent looks up that server or tries to use it. Approve access in
your browser, then paste the final page's address into the sign-in dialog, even if the page
doesn't load. Ask your agent to retry the tool. T3 Code keeps and refreshes the sign-in.

Leave **Client registration** on **Automatic** when the server can register clients. For servers
that require your own client, choose **Manual** and enter the client ID and any required secret.
You can also configure the client under `oauth` in the settings file.

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

When the server form shows **Sign in with OAuth**, turn that on, save, then choose **Sign in**
on its row. This flow works independently of the Labs gateway. For a server inherited from the
environment, select the project in **Settings → Tools** to find its sign-in controls. Use
**Reconnect** if the grant expires or **Sign out** to remove access.

In this flow the browser returns to the address your client uses to reach the environment. Some
servers only accept `https` or `localhost` return addresses. On a plain HTTP remote connection, sign
in from the desktop app on that machine or over an `https` address. A project that points the
server at a different URL signs in separately.

With **Settings → Labs → MCP gateway** on, T3 Code can also start command servers on demand in
Claude sessions. The first session starts the server and saves the tool list Claude receives.
Later sessions in the same project, including other worktrees, see those tools immediately and
start the server on first use.
Changing the server or its environment can require a new list. Servers that return a list
in multiple pages start with every session because the next page can depend on that process.

After 15 minutes, or longer if the server requests it, the next session that uses the server
refreshes the list in the background. If the tool list is empty, more than four hours old,
or the server reported a change and never sent a new list, the next session starts the server
to get a new list. Each session has its own process, so the server can ask for consent again
when it starts. If a connected server exits, the next call starts a new process. If startup
fails, open the command palette and select **Restart agent session**, or start a new thread.

This applies to servers in Settings → Tools and your user `~/.claude.json`. If an administrator
manages MCP servers, your settings allow or deny specific servers, or your project sets `env`
in Claude settings, Claude handles startup. The same applies when launch flags change which
servers or settings Claude loads. Claude starts user commands with variable references so
expanded values stay off disk. For other user commands, T3 Code keeps Claude's startup rules
in a private settings file until Claude exits.

Project and plugin servers stay with Claude. A subagent that uses the exact same command and
arguments as a user server can lose access to that command.
For these servers, or for one that must start right away to watch files or open a port, turn on
**Start with every Claude session** in Settings → Tools. This applies to every server with the
same name across all projects in the environment.

GitHub’s hosted MCP server uses a device code. Use the public client ID of your own device-enabled
GitHub OAuth app in the server’s OAuth settings. Select **Sign in**, enter the code shown by T3
on GitHub’s verification page, and approve the requested access. The environment completes sign-in
when GitHub confirms your decision.

With a project selected, servers you add belong to that project. Giving one the same name as an
environment server replaces it for the project, which is how to point a project at a different
account. Inherited servers can be switched off for the project without removing them elsewhere.

OpenCode connections that use an external server URL don't receive the portal because that server
retains dynamic configuration after the T3 session ends. Configure MCP on that server directly.

## Plugins

A plugin is an MCP server packaged with views. Install one in **Settings → Plugins → MCP plugins**
from a folder on the environment that contains a `t3-plugin.json`. Its server then appears under
**MCP servers** as "From plugin …", so agents get its tools like any other server. You can switch it
off there, or for one project, but its settings live with the plugin: use **Configure** on the
plugin to set its variables, such as an API token. Installing needs permission to manage providers.

Agents can list installed plugins with `t3_plugin_list`. A full-access agent can install a
plugin from a prepared folder on the environment with `t3_plugin_install`, switch it on or
off with `t3_plugin_set_enabled`, or remove it with `t3_plugin_uninstall`. Uninstalling leaves
the source folder in place. Set plugin variables in **Settings → Plugins**.

To apply updated files, ask the agent to call `t3_plugin_update` with the plugin's manifest ID.
Give the new folder's path if the replacement files are elsewhere on the environment. The
refresh keeps saved variables and the plugin's enabled state.

A plugin's panels open in the right panel beside a thread, from the command palette. A thread panel
follows you as you switch threads; a project panel shows the project as a whole. A panel can call
its own plugin's tools without asking, because installing the plugin allowed that; disable or
uninstall the plugin to stop it. If the plugin's server needs you to sign in, the panel says so
instead of loading.

A project panel whose manifest sets `"issuesTab": true` also shows up as a tab next to **Issues** on
the Issues page, and as a chip above the issue list on mobile. It opens with the settings of a
project on that environment, so it is useful for views that are not tied to one repository, such as
"My issues" from a tracker.

On mobile, open **Plugin panels** from a thread's header, or choose a project in
**Settings → Projects** to open its project panels without a thread. Panels use the plugins
installed on that project's connected environment. A panel can offer a full-screen view, which hides
T3 Code's bars and sidebar until you select **Exit full screen**. If a panel asks you to sign in, complete the
sign-in in your browser and return to T3 Code. Installation and configuration stay on the server.
