import type { Page } from "@playwright/test";
import { startFakeEndpoint } from "./fake-endpoint.ts";
import { expect, test } from "./fixtures.ts";
import {
  asOwner,
  closeSettings,
  composer,
  openOwnSettings,
  openSettings,
  openWorkspaceSettings,
  signIn,
} from "./helpers.ts";

asOwner();

const KEY = "sk-house-not-a-real-key";

let endpoint: Awaited<ReturnType<typeof startFakeEndpoint>>;

test.beforeAll(async () => {
  endpoint = await startFakeEndpoint(KEY);
});

test.afterAll(async () => {
  await endpoint.stop();
});

/**
 * The household's sign-ins, by the way someone in their own workspace finds them. Before Janet
 * Prime is set up they are in Household's settings.
 */
async function openHouseholdSignIns(page: Page) {
  await openWorkspaceSettings(page, "Models");
  await page.getByRole("dialog").getByRole("button", { name: "Open the household's model sign-ins" }).click();
}

/** Connect the household's own endpoint in the window over the sign-ins that are open. */
async function connect(page: Page) {
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const window = page.getByRole("dialog", { name: "Custom endpoint (OpenAI-compatible)" });
  const address = window.getByLabel("Endpoint address");
  await expect(address).toHaveAttribute("type", "text");
  await address.fill(endpoint.url);
  await window.getByRole("button", { name: "Save" }).click();
  const key = window.getByLabel("API key");
  await expect(key).toHaveAttribute("type", "password");
  await key.fill(KEY);
  await window.getByRole("button", { name: "Save" }).click();
  await expect(window).toHaveCount(0);
}

/**
 * Signing the household in to a model provider, once for every Janet of it. None of this
 * reaches a provider: the endpoint is a stand-in on this machine, and a subscription's sign-in
 * is followed only as far as the page it would open.
 */
test.describe("signing in to model providers", () => {
  test("the household's sign-ins are its own endpoint, Claude and ChatGPT, and nothing else", async ({ page }) => {
    await signIn(page);
    await openWorkspaceSettings(page, "Models");
    const settings = page.getByRole("dialog");
    // One's own workspace has no sign-ins of its own: it says whose its Janets use.
    await expect(settings).toContainText("Your Janets use Household's model sign-ins.");
    await expect(settings.getByRole("region", { name: "Model providers" })).toHaveCount(0);
    await settings.getByRole("button", { name: "Open the household's model sign-ins" }).click();
    await expect(settings.getByRole("heading", { name: "Model sign-ins" })).toBeVisible();
    const providers = page.getByRole("region", { name: "Model providers" });
    const rows = providers.getByRole("listitem");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Custom endpoint");
    await expect(rows.nth(1)).toContainText("Claude");
    await expect(rows.nth(2)).toContainText("ChatGPT");
    await expect(providers.getByRole("button", { name: "Connect" })).toBeVisible();
    await expect(providers.getByRole("button", { name: "Sign in with Claude Pro or Max" })).toBeVisible();
    await expect(providers.getByRole("button", { name: "Sign in with ChatGPT Plus or Pro" })).toBeVisible();
    await expect(providers.getByRole("button", { name: /^Use a key/ })).toHaveCount(0);
    // The deployment has no key here, and says what it runs on without one.
    await expect(page.getByText("A built-in echo model")).toBeVisible();
  });

  test("a Claude subscription is signed in to on Claude's page, with the code it shows", async ({ page }) => {
    await signIn(page);
    await openHouseholdSignIns(page);
    await page.getByRole("button", { name: "Sign in with Claude Pro or Max" }).click();
    const window = page.getByRole("dialog", { name: "Sign in with Claude Pro or Max" });
    // Not asked how: there is one way that works from a page, and it is taken.
    const link = window.getByRole("link", { name: "Open the sign-in page" });
    await expect(link).toHaveAttribute("href", /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(window.getByText("Paste the code it shows")).toBeVisible();
    const code = window.getByRole("textbox", { name: "The code it shows" });
    await expect(code).toBeVisible();
    // Nothing to send until something is pasted.
    await expect(window.getByRole("button", { name: "Sign in", exact: true })).toBeDisabled();

    // Leaving it leaves the household as it was.
    await window.getByRole("button", { name: "Cancel" }).click();
    await expect(window).toHaveCount(0);
    await expect(page.getByText("Signed in", { exact: true })).toHaveCount(0);
  });

  test("a ChatGPT subscription can be signed in to with a code or on a page", async ({ page }) => {
    await signIn(page);
    await openHouseholdSignIns(page);
    await page.getByRole("button", { name: "Sign in with ChatGPT Plus or Pro" }).click();
    const window = page.getByRole("dialog", { name: "Sign in with ChatGPT Plus or Pro" });
    await expect(window.getByRole("button", { name: /With a code/ })).toBeVisible();
    await window.getByRole("button", { name: /On a sign-in page/ }).click();
    await expect(window.getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute(
      "href",
      /^https:\/\/auth\.openai\.com\//,
    );
    // Its page ends at an address on the person's own machine, which is what is pasted back.
    await expect(window.getByText("Paste the address you end up at")).toBeVisible();
    await expect(window.getByText("does not load. That is expected.")).toBeVisible();
    // The other way is one step back.
    await window.getByRole("button", { name: "Choose another way" }).click();
    await expect(window.getByRole("button", { name: /With a code/ })).toBeVisible();
    await window.getByRole("button", { name: "Cancel" }).click();
  });

  test("the household's own endpoint signs it in, and a Janet in one's own workspace runs on it", async ({ page }) => {
    await signIn(page);
    await openHouseholdSignIns(page);
    await connect(page);

    const row = page.getByRole("listitem").filter({ hasText: "Custom endpoint" });
    await expect(row).toContainText("Signed in");
    await expect(row).toContainText("A key · by you, today · 2 models");
    // The key is on the server and nowhere on the page.
    expect(await page.content()).not.toContain(KEY);

    // The agent's picker has its models, under where they come from.
    await closeSettings(page);
    await openSettings(page, "Model and computers");
    const picker = page.getByRole("combobox", { name: "Model" });
    await picker.click();
    await picker.fill("house-small");
    const list = page.getByRole("listbox", { name: "Model" });
    await expect(list.getByText("Custom endpoint key · signed in by Sawyer")).toBeVisible();
    await list.getByRole("option", { name: /house-small/ }).click();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await expect(picker).toHaveValue("house-small");

    // And the Janet answers from the endpoint.
    await closeSettings(page);
    await composer(page).fill("hello there");
    await composer(page).press("Enter");
    await expect(page.getByRole("log").getByText("house-small says hello")).toBeVisible();
  });

  test("the message box changes the agent's model", async ({ page }) => {
    await signIn(page);
    // One quiet button under what is written, there once the message box is gone to.
    const button = page.getByRole("button", { name: "Model and thinking" });
    await composer(page).click();
    await expect(button).toHaveAttribute("title", "house-small");
    await button.click();
    const menu = page.getByRole("dialog", { name: "Model and thinking" });
    const search = menu.getByRole("combobox", { name: "Search models" });
    await expect(search).toBeFocused();
    await search.fill("house-large");
    await menu.getByRole("option", { name: /house-large/ }).click();
    // Choosing does not shut the menu. A model the endpoint serves is not known to think harder
    // or less, so there are no levels under the list, and it says so.
    await expect(button).toHaveAttribute("title", "house-large");
    const thinking = menu.getByRole("group", { name: "Thinking" });
    await expect(thinking).toContainText("This model does not think before it answers.");
    await expect(thinking.getByRole("button")).toHaveCount(0);
    // What was typed in the menu stayed out of the message, which has the cursor back.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(composer(page)).toHaveValue("");
    await expect(composer(page)).toBeFocused();

    // It is the agent's own setting: the page loaded again has it, and so do its settings.
    await page.reload();
    await composer(page).click();
    await expect(button).toHaveAttribute("title", "house-large");
    await openSettings(page, "Model and computers");
    await expect(page.getByRole("combobox", { name: "Model" })).toHaveValue("house-large");
  });

  test("an agent says so when the household is no longer signed in, with the ways out", async ({ page }) => {
    await signIn(page);
    await openHouseholdSignIns(page);
    const row = page.getByRole("listitem").filter({ hasText: "Custom endpoint" });
    await row.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Sign out" }).click();
    await expect(row.getByRole("button", { name: "Connect" })).toBeVisible();
    await expect(row).not.toContainText("Signed in");
    await closeSettings(page);

    // The agent is still set to house-large, which there is now nothing to call with.
    await composer(page).fill("are you there?");
    await composer(page).press("Enter");
    const failed = page.getByRole("alert").filter({ hasText: "isn't signed in" });
    await expect(failed).toContainText("The workspace isn't signed in to this model's provider.");
    await failed.getByRole("button", { name: "Sign in again" }).click();
    await expect(page.getByRole("region", { name: "Model providers" })).toBeVisible();
    await closeSettings(page);
    await failed.getByRole("button", { name: "Pick another model" }).click();
    await expect(page.getByRole("combobox", { name: "Model" })).toBeVisible();
  });
});

/**
 * Signing the server itself in, which is for whoever its settings name. What it is signed in to
 * is offered to everyone as its own.
 */
test.describe("the server's own models", () => {
  test("someone who looks after the server signs it in, for every workspace", async ({ page }) => {
    await signIn(page);
    await openOwnSettings(page, "Global models");
    const settings = page.getByRole("dialog");
    await expect(settings.getByRole("heading", { name: "Global models" })).toBeVisible();
    // It says where a sign-in for the household's Janets goes instead, and leads there.
    await expect(settings).toContainText("shared with every workspace on this server");
    await settings.getByRole("button", { name: "Model sign-ins", exact: true }).click();
    await expect(settings.getByText(/^What every Janet of the household can run on/)).toBeVisible();
    await openOwnSettings(page, "Global models");
    await expect(page.getByText("A built-in echo model")).toBeVisible();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Custom endpoint (OpenAI-compatible)" })).toContainText(
      "Everyone on this server can then set Janets to these",
    );
    await page
      .getByRole("dialog", { name: "Custom endpoint (OpenAI-compatible)" })
      .getByRole("button", {
        name: "Cancel",
      })
      .click();
    await connect(page);
    const row = page.getByRole("listitem").filter({ hasText: "Custom endpoint" });
    await expect(row).toContainText("Signed in");
    await expect(page.getByText(/2 models through Custom endpoint, offered to everyone/)).toBeVisible();

    // The household has them without signing in to anything, as the deployment's own.
    await openHouseholdSignIns(page);
    await expect(page.getByText(/through Custom endpoint, paid for by this deployment/)).toBeVisible();
    await closeSettings(page);
    await openSettings(page, "Model and computers");
    const picker = page.getByRole("combobox", { name: "Model" });
    await picker.click();
    await picker.fill("house-large");
    const list = page.getByRole("listbox", { name: "Model" });
    await expect(list.getByRole("option", { name: /house-large/ }).first()).toBeVisible();
    await expect(list.getByText(/signed in by/)).toHaveCount(0);
  });
});
