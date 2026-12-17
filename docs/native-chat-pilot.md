# Native chat pilot

The pilot is off by default. In a separate Codeman test instance, set
`CODEMAN_NATIVE_CHAT_PILOT=1` before launch. Open Chat on a local OpenCode or
Antigravity tab and choose **New API chat**. The tab supplies the working
directory, but Codeman starts a separate agent process and a new conversation.
It never takes over or sends keystrokes to the tab's terminal. Use a disposable
workspace or a separate worktree when you do not want two agents editing the
same files.

The pilot sends multiline text, reads live answers and expandable tool details,
and sends **Stop** to the new agent rather than to tmux. It does not send
attachments, approve tool permissions, or resume a previous conversation into
this connection. It declares no client-side filesystem or terminal capabilities.
The agent itself still uses its own installed CLI permissions and settings.
These controls only apply to local, single-user sessions, not adopted, Docker,
or remote panes.

Use **Close API chat** when the turn is idle to go back to the original pane.
The API connection is tied to this Codeman process; if the process restarts,
the connection is not restored. The agent's own saved transcripts may still
be available through **Saved chats**.

Both adapters use Agent Client Protocol over stdio:
[OpenCode](https://opencode.ai/docs/cli/acp) and
[Antigravity](https://antigravity.google/docs/cli/acp/).
