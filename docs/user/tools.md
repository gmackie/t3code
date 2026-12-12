# Skills and MCP servers

**Settings → Tools** controls what agents can use on an environment: the skills they load and the
MCP servers T3 Code gives them. Pick a project in the settings crumb to change them for that
project only. Turning off a server blocks new calls from open threads immediately. To pick up a new
server or a changed configuration in an open thread, choose **Restart agent session** in the command
palette.

## Skills

The **Skills** tab lists every skill the environment's agents find, grouped by where it lives: the
selected project, your personal folders (such as `~/.agents/skills` and `~/.claude/skills`), and
plugins. A skill is listed once even when several folders or agents have it.

Turning a skill off removes it from the composer's skill menu and hides it from Claude, Codex and
OpenCode sessions. Cursor, Grok, Antigravity, Pi and Muse have no way to hide one skill, so they may
still use it on their own. A skill switched off in the agent's own settings shows as
off and can't be turned on here.

With a project selected, a switch overrides the environment for that project only: you can turn a
skill off for one project, or back on where the environment has it off.

**Found in your agents** in Settings → Tools lists the servers Claude, Codex, Grok Build, Kiro,
Antigravity and fx load from their own config files on that environment. **Add** copies one
into T3 Code's list, so every agent gets it. `${NAME}` references come along; keys and other values
written into the agent's config don't, so the form asks for them again. T3 Code never changes those
files. A server that signs in with OAuth needs signing in again in T3 Code.

If the file isn't valid JSON or holds a value T3 Code can't read, T3 Code runs on default settings
until the file is fixed. The server log says what it couldn't read.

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

T3 Code fills in variables when an agent session starts, from the environment T3 Code runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. T3 Code reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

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
installed on that project's connected environment. If a panel asks you to sign in, complete the
sign-in in your browser and return to T3 Code. Installation and configuration stay on the server.
