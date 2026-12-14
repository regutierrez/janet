# Models

There are two places a Janet's model can come from: the deployment, which offers its models to
everyone, and the household, whose model sign-ins every Janet of the household runs on.

**The deployment's models.** A deployment with `OPENROUTER_API_KEY` offers every OpenRouter model
that can call tools, and pays for them. It can also be signed in to any provider, in any of the
ways a workspace can be (below): someone named in `DC_ADMIN_EMAILS` finds **Server → Global
models** in the settings, and what they sign the server in to there is offered to every
workspace as the deployment's own. An account meant for the household's Janets is signed in to
under **Model sign-ins** instead. Where anyone can sign up (`DC_SIGNUP=open`), an admin's
address also has to be one a Google or GitHub sign-in vouches for.

`DC_MODELS` narrows what the deployment offers to the models it names, for example

```sh
DC_MODELS=meta/muse-spark-1.3-contributor,anthropic/claude-haiku-5.5,openai/gpt-6-luna
```

Each is a model's whole id (`anthropic/claude-haiku-5-5` for Anthropic's own) or its OpenRouter
id. They are offered in that order, and new Janets start on the first unless `DC_DEFAULT_MODEL`
names another of them. The deployment's key and sign-ins are then used for those models and for
no other, whatever a Janet was set to before. The small models the server itself uses for web
search, notes and dictation are not chosen by anyone and are not narrowed.

**The household's own.** Model sign-ins are made once, for the whole household, in Household.
Every Janet of a Household member runs on them: the Janets in Household, and the Janets in each
member's personal workspace. Their Janets can then be set to any model of a provider the
household is signed in to, whatever `DC_MODELS` says. There are three ways to sign in:

- **Custom endpoint**: the address of a server that answers as OpenAI's API does, such as
  [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), and its API key. The server asks
  the endpoint for its models (`GET <address>/models`) when it is connected, and offers those.
  The address is one the Janet server reaches, so an address on a private network works.
- **Claude**, with a Claude Pro or Max subscription, through Anthropic's own sign-in.
- **ChatGPT**, with a ChatGPT Plus or Pro subscription, through OpenAI's own sign-in.

Only Household's owner and admins sign in and out. Everyone in Household sees what it is signed
in to, and what their Janets use counts against whoever signed in. That holds for a model the
deployment offers too: where the household is signed in to its provider, it runs on the
household's account. Someone who leaves Household takes their sign-ins along. Keys and tokens
are kept on the server and are never sent to a browser or shown to a Janet.

It is under **Model sign-ins** in Janet Prime's settings, or under **Models** in Household's
settings before Janet Prime is set up. Members who are not admins see it there too, and cannot
change it. A subscription is signed in to on the provider's own page, which ends with a code to
paste back or asks for a short code shown in the app; nothing is installed and no address has to
be registered with the provider. A Janet's model picker then lists those models under where they
come from.

No other workspace has sign-ins of its own. A personal workspace of someone outside Household,
and a team other than Household, run on what the deployment offers. A sign-in such a workspace
kept from before is deleted the next time it is opened, and the Node server deletes them all
when it starts. A sign-in there is refused. On Cloudflare there is no sweep at start: each
workspace's are deleted when it is next opened.

Someone new is asked in the first run what their Janet should think with: what the deployment
includes, which is the model it starts Janets on unless they change it there, or, for Household's
owner and admins, a Claude or ChatGPT subscription or the household's own endpoint, which they
can sign in to there and then.

A Janet set to a model the deployment has since stopped offering goes on with the model new
Janets start on. One whose household signed out of its model's provider says so in the chat
until it is signed in again or set to another model.

**A model that is not in the list.** The models of a provider are those pi lists for it.
`DC_EXTRA_MODELS` adds models that are not yet in pi's list to their provider's, by name:

```sh
DC_EXTRA_MODELS=anthropic/claude-new-1[1m]
```

Each is `provider/model`, comma-separated. `[1m]` after one asks for its long context, the way
Claude Code writes it: the model is taken to hold a million tokens, and every request to
Anthropic for it asks for that. `=model` after that names the model of the same provider it is
treated as, for how it thinks, what it takes and what it is priced at
(`anthropic/claude-new-1[1m]=claude-opus-5-5`). Without one that is the model suggested first
for the provider, which for Anthropic is Claude Sonnet 5.5. An entry that names a provider there
is not, or a model its provider lists already, is passed over.

A model added this way is offered where the household is signed in to its provider, and only
while everyone in Household is named in `DC_ADMIN_EMAILS`. The deployment's own key and sign-ins
do not offer it, whatever `DC_MODELS` says. On Cloudflare it is set as a Worker secret
(`wrangler secret put DC_EXTRA_MODELS`): the deploy does not carry it.

**Web search.** Every Janet has `web_search`. A search is made from the server with the first
of: a ChatGPT subscription (`gpt-6-luna` with OpenAI's web search), a Claude subscription
(`claude-haiku-5-5` with Anthropic's web search), the deployment's `OPENROUTER_API_KEY` (read
by `DC_SEARCH_MODEL`), and Exa's free search, which needs no key and is rate limited. The
subscription is the household's, or else the deployment's where it offers that model. When
one fails the next is tried. A search with a subscription costs nothing beyond the plan; a key
signed in with, rather than a subscription, is not searched with.

## Limits worth knowing

Every call to one of the deployment's models is paid from the one deployment key and there are
no per-user limits yet, which is why sign-up is by invitation unless you open it. `DC_MODELS`
keeps what it can be spent on to the models you name. Everyone
invited to a team spends on that key too. So do Janets that write to each other, and an exchange between them runs until they stop
answering or someone stops the conversation.

Every Janet asks its provider for the longest prompt cache it keeps. On Claude that is an hour
where five minutes is usual: writing to it costs twice the input price and not 1.25 times, and
reading it a tenth. A chat picked up again within the hour is then read from the cache.
