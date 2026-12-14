# Connect your apps

Let your Janet work in your own accounts: Gmail, Google Calendar, Drive, Slack, Notion, GitHub and whatever else you connect to your household's Executor. A Household admin connects it once, in Janet Prime, and every Janet of the household can use it. Your Janet asks before it does anything in an account of yours.

> **If you are an agent** in Janet and someone gave you this page: add Apps with your `connectors` tool (`add_apps`). It uses Janet Prime's sign-in, so nobody signs in. Never ask for a password or a key in the chat.

## What you get

On its own, your Janet has a computer and a memory, and nothing of yours. With Apps it reads and acts where your work already is:

- **Mail.** "Find the invoice Dana sent last week and tell me what it comes to." "Email Dana that I am running ten minutes late."
- **Calendar.** "What do I have tomorrow?" "Move my 2 o'clock to Friday and tell the others."
- **Documents.** "Summarize the launch plan in Notion." "Add last month's numbers to the budget sheet."
- **Chat and code.** "What did I miss in #design today?" "Which issues are assigned to me?"

[Executor](https://executor.sh) is the service that holds the connections. It runs on the household's own server. You connect each account in its dashboard, and Janet reaches all of them through it.

## Why connect them

- **One sign-in covers everything.** Any other service is a connector of its own, with an address to find and a sign-in to do. Apps is one connector for all of them, and one sign-in for the whole household.
- **No keys.** You connect each account on the Executor's own pages. Your Janet never sees a password or a token.
- **It asks first.** Nothing is read, sent or changed in an account of yours until you say yes, with what it is about to do in front of you.
- **You can take it back.** Disconnect one account in the Executor, or remove Apps from a Janet, whenever you like.

## Set it up

You need a deployment that knows where your Executor is (`DC_EXECUTOR_URL`, see the [configuration reference](https://github.com/regutierrez/janet/blob/main/docs/reference/configuration.md)), and Janet Prime set up in Household.

1. **Open Janet Prime's Connectors.** As a Household admin, open Janet Prime's settings and choose **Connectors**. Under **Your apps**, press **Connect apps**.

   ![Janet Prime's settings open on Connectors. The Your apps card says connecting signs Janet Prime in to your Executor, and has a Connect apps button.](images/apps-connect.png)

2. **Sign in to your Executor.** The page that opens is your Executor's. Sign in, then choose:
   - the **organization** whose apps Janet may reach,
   - the **access**: all apps, or a scoped connection,
   - how it asks for **approvals**.

3. **Come back.** When you are done there, the Executor sends you back to Janet.

   ![The same Connectors page. The card is now called Apps, says Your apps, powered by your Executor, and is marked Connected.](images/apps-connected.png)

   Check: the card is called **Apps** and says **Connected**.

4. **Connect apps in each Janet.** In any other Janet of the household, open its settings, choose **Connectors** and press **Connect apps**. There is no sign-in: it uses Janet Prime's connection, and the card says **Connected** at once.

5. **Ask for something.** Go back to the chat and ask for something in one of your accounts. If an account is not connected in the Executor yet, your Janet gives you a link to connect it. Tell your Janet when you are done, and it carries on.

## Or ask your Janet

You can skip the settings in every Janet but Janet Prime. Say "Connect my apps", or just ask for something in one of your accounts. Your Janet asks to add a connector. Allow it, and it is connected at once. If Janet Prime is not connected yet, your Janet tells you that a Household admin must connect apps in Janet Prime's settings first.

## It asks before it acts

Apps starts on **Ask first**. Finding tools, reading what they take and reading the guides of your apps go ahead. Everything else waits for your answer, reading your data included, and you see exactly what would be run.

- **Allow once** lets this one thing go ahead.
- **Always allow** stops your Janet asking about Apps from then on.
- **Don't allow** tells your Janet no, and it carries on without it.

To change it later, open your Janet's settings and choose **Permissions**: the row **Use Apps** is set to **Ask first** or **Allow**. An automation follows the same rule and waits the same way, so one that should use your accounts while you are away needs Apps on Allow.

The Executor can ask too, with the approval mode chosen at sign-in. Then a call stops and your Janet gives you a link, or asks you in the chat. When you have answered, it carries the call on.

## Who sees what

- **The accounts you connect.** The Executor keeps them, on the household's server. Janet keeps only Janet Prime's sign-in to the Executor.
- **One sign-in for the household.** Every Janet that uses Apps reaches the same organization and the same accounts, with what Janet Prime was allowed at sign-in. Connect only accounts that are fine for everyone in the household to use through their Janets.
- **Which Janets.** Janets in Household, and the personal Janets of Household members. A Janet in another team has no Apps.
- **Nothing of your passwords.** You type them on the service's own page, not in Janet and not in the chat.

## Disconnect

- **One account.** Open your Executor's dashboard, with **Manage your accounts** on the Apps card, and disconnect it there.
- **For a while.** Switch **In use** off on the Apps card. That Janet no longer has it until you switch it on.
- **From one Janet.** Press **Remove** on its Apps card. The other Janets keep theirs.
- **For everyone.** Press **Remove** on Janet Prime's Apps card. That takes away Janet's sign-in to your Executor, and the other Janets can no longer use theirs. Your accounts in the Executor stay as they were.

## When something goes wrong

- **Connect apps is not offered.** The deployment has no Executor, or the Janet is not the household's.
- **Janet Prime is not connected.** A Household admin connects apps in Janet Prime's settings.
- **Janet Prime's card says Needs sign-in.** The sign-in was not finished, or has run out. Press **Sign in** on the card.
- **The card says Not connected.** The Executor could not be reached, or Janet Prime is not signed in. Press **Try again**.
- **It asks about everything.** That is Ask first. Press **Always allow** on a request, or set Apps to **Allow** under Permissions.
- **A scheduled run did nothing.** It is waiting for your OK. Answer it in the chat, or set Apps to **Allow**.
