# The pictures in the guides

`shoot.mjs` takes the two pictures that [`docs/apps.md`](../../docs/apps.md) shows, from the
built app, and puts them in `docs/images`. Run it again when the app's look has changed. Nothing
here is imported by the app.

```sh
cd apps/web && pnpm build:node
node ../../prototypes/guide-pictures/shoot.mjs
```

A folder given after the script's name gets the pictures in place of `docs/images`. Set
`PLAYWRIGHT_CHROMIUM_PATH` to use a Chromium that is already installed. It uses ports 3252 and
3253. It needs no model key: both pictures are of settings, not of a chat.

It starts the app with `DC_EXECUTOR_URL` at a stand-in for the household's Executor
(`standin.mjs`), which can be signed in to with one press and offers the Executor's six tools
(`skills`, `search`, `describe`, `call`, `execute`, `resume`). It signs up the household's first
member, sets up Janet Prime, and takes Janet Prime's Connectors: once with the card that offers
Apps, and once connected.
