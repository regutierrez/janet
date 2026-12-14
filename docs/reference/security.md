# Security and trust

Janets act without asking first. That is the default on purpose, and it means a prompt injection
in something a Janet reads can use whatever that Janet can reach, including its connectors and a
paired computer. What limits the damage:

- **A few things ask first from the start**, because they cost money or give the Janet more
  reach: adding a machine to the workspace, adding or changing a connector, changing its own
  model and settings, and making another Janet. Each can be set to Allow under Permissions.
  Removing a machine asks every time, and a Janet can only remove one it added. Only a
  conversation with a person can do any of these: a sub-agent or a scheduled run cannot.
- **Secrets are typed into a form, not into the chat.** When a Janet needs an API key or a
  password it asks with its `request_secret` tool. A form appears above the message box, and what
  is typed is written to a dotenv file on the Janet's computer (or kept as a connector's access
  token) without passing through the conversation: the Janet is told which names were saved and
  nothing else. The file is on a computer the Janet works on, so this keeps a secret out of
  transcripts, search and the model's context, not out of reach of a command the Janet runs.
- **A Janet signs in to websites without seeing the password.** Where a workspace keeps
  [saved passwords](passwords.md), a Janet names a login and the computer's own program types it:
  only on the sites the login is for, only into a password box, after asking, and with nothing
  the Janet wrote running at the time. The password is in nothing the Janet is sent or keeps. It
  is closed to everyone but a deployment's admins unless `DC_SECRETS` says otherwise.

- **Permissions.** For each thing the Janet can do, each connector and each of your computers,
  choose Allow, Ask first or Never. With Ask first the Janet stops, a request with the exact
  command or arguments appears above the composer and as a notification, and nothing happens until
  you answer. A rule on one of your computers covers everything done there, reading included.
  A rule is about what happens, not which tool does it: "Create and change files" also governs
  commands, which can change files.
- **A workspace's machine is not yours.** The built-in shell has no real programs and reaches
  only the public internet. A remote one is a separate machine at a provider.
- **Janets on one machine are not walled off from each other.** Each has its own folder, and any
  of them can read and change the others' files and stop their programs. What a Janet
  remembers is not on a machine, so another Janet cannot change it there. Give a Janet whose
  permissions you have limited a machine that only it can use.
- **Secrets stay on the server.** Connector tokens and sign-in grants are never in the model's
  context or on the Janet's computer. With [Apps](apps.md), what you grant each service is kept
  by the household's Executor; the server keeps only Janet Prime's sign-in to it, and hands the
  household's other Janets short-lived access tokens of it.
- **The server will not be used to reach inside your network.** Connector addresses and skill
  installs must be https on a public host, re-checked on every redirect. The built-in computer
  runs inside the server, so what a Janet fetches with `curl` there goes through the same check:
  the public internet only, by http or https. On Node every host name is also looked up, so a
  public name pointing at a private address is refused too; a Worker cannot reach private
  networks to begin with. `DC_ALLOW_PRIVATE_HOSTS=1` lifts all of this for a deployment that
  wants services on its own network. The origin of `DC_EXECUTOR_URL` alone is let through
  without it, for an Executor on the household's own network.
- **A team's Janet is reachable by its members and nobody else.** Who is in a team is checked
  on every request, from the session and the database, never from what the client says.
- **Janets write only to the Janets beside them.** A Janet reaches the other Janets of its
  workspace, your own or a team's, and no others. That is looked up on the server each time a
  message or an answer is handed over, and a browser cannot send one in a Janet's name. A
  message from another Janet is marked as that Janet's and not yours, and the Janet that gets it
  is held to its own permissions. It does mean that what one Janet was talked into by something
  it read can be passed on to another.
- **Slack is a wider room.** What Slack sends is taken in only when it is signed with the Slack
  app's secret, and recently. The bot's token and that secret are kept on the server and never
  sent back to a browser. Anyone in the Slack workspace can then speak to the Janet, and it
  works for them as it does for its own people: its memory, its chats, its machines, its
  connectors and the computers you paired. Nothing is held back for someone because they have
  no account here; only the Janet's Permissions limit it. So a Janet that knows or can reach
  things not everyone in your Slack should have is not one to put there.
- **Asking for a computer changes nothing by itself.** A Janet can see which computers the
  people it works for have paired, by name, owner and whether they are online, and nothing else
  about them. It gets one only when someone the computer belongs to says yes.
- **Revocation.** Removing a computer cuts its daemon off at once, and disconnecting a Janet
  from one ends that Janet's access to it: which Janets may use a computer is looked up on the
  server before every use, not left to what the Janet remembers. Removing a connector deletes its
  credentials. Deleting a Janet deletes everything it stored, and offers to delete a machine
  that only it could use. Its files in the library are the workspace's, and stay.
