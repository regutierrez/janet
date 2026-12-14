# Apps

[The guide to Apps](../apps.md) is for whoever uses it: what they get, and how to connect,
with pictures. It is linked from the app, beside the button. What follows is how it works.

Apps is a connector to the household's [Executor](https://executor.sh), an MCP server you host
yourself that keeps the household's connected accounts: Gmail, Google Calendar, Drive, Outlook,
Slack, Notion, GitHub, Linear and whatever else is added to it. The deployment is told where it
is with `DC_EXECUTOR_URL` (see [Configuration](configuration.md)), for example
`https://executor.example.com/mcp`. Without it there is no Apps, and **Connect apps** is not
offered.

- **Janet Prime signs in.** In Janet Prime's Connectors, a Household admin presses **Connect
  apps**. That adds a connector called Apps at the Executor's address and sends them to the
  Executor to sign in (OAuth with dynamic client registration and PKCE). There they choose an
  organization, which apps it may reach (all of them or a scoped connection) and how it asks
  for approvals. Janet Prime alone holds that sign-in.
- **The household's other Janets use it.** A Janet in Household, or one of a Household member's
  own, offers **Connect apps** too, and so does its `connectors` tool (`add_apps`). That adds
  the same connector without a sign-in: each request carries an access token the Janet asks
  Janet Prime for, through the server, which checks every time that the Janet is the
  household's. A token the Executor refuses is handed back for a fresh one, and the request is
  tried once more. Until Janet Prime is signed in, adding it fails with a message that a
  Household admin must connect apps in Janet Prime's settings. A Janet in any other team has
  no Apps.
- **One refresher.** The Executor hands out a new refresh token with each refresh and ends the
  old one. Janet Prime refreshes its tokens one at a time, for its own calls and for every
  other Janet's, and a request that finds the token already replaced takes the new one. No
  other Janet ever refreshes.
- **How a Janet uses it.** The Executor has six tools. `search` finds the tools of its apps,
  `describe` says what they take, `call` runs one or several, `execute` runs a short
  program over them, `skills` reads the guides of its apps, and `resume` carries on a call
  that stopped for an approval or a sign-in. A Janet is told to work in that order, and to show
  the person any link a stopped call gives.
- **It asks first.** Apps starts on Ask first: `skills`, `search` and `describe` go ahead,
  and `call`, `execute` and `resume` wait for an answer, with what would be run in front of
  the person. Permissions can set it to Allow. The Executor's own approval mode applies too.
- **Its network.** An Executor on a private network, such as a tailnet, is reached: the
  Executor's origin, and only that origin, is exempt from the check that keeps connectors off
  private networks. Its redirects and sign-in endpoints on the same origin pass; any other
  address is checked as usual. `DC_ALLOW_PRIVATE_HOSTS` is not needed for it.
- **What the Executor holds.** The grants for each account are kept by the Executor, on the
  household's server, and every call a Janet makes in one passes through it. You see and
  disconnect them in its dashboard, which **Manage your accounts** on the Apps card opens.
  Removing Apps from Janet Prime takes away the server's sign-in, and the other Janets' Apps
  stop working until it is connected again.
- **Before.** Apps used to be a hosted service each person signed in to. A connector to that
  service is removed, with its sign-in, the next time its Janet opens.
