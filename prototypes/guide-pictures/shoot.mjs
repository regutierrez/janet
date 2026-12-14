/**
 * Takes the pictures that `docs/apps.md` shows, from the built app. `README.md` says how to run it.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { startStandIn } from "./standin.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const web = join(root, "apps/web")
const { chromium } = createRequire(join(web, "package.json"))("@playwright/test")
const out = resolve(process.argv[2] ?? join(root, "docs/images"))
mkdirSync(out, { recursive: true })

const account = { name: "Sam", email: "sam@example.com", password: "correct horse battery" }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The built server on a data directory of its own, with the household's Executor where it is told. */
async function serve(port, executorUrl) {
  const url = `http://127.0.0.1:${port}`
  const data = mkdtempSync(join(tmpdir(), "dc-guide-pictures-"))
  const child = spawn("node", ["server.node.mjs"], {
    cwd: web,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      PORT: String(port),
      DC_BASE_URL: url,
      DC_DATA_DIR: data,
      OPENROUTER_API_KEY: "",
      DC_EXECUTOR_URL: executorUrl,
    },
  })
  const stop = () => {
    child.kill("SIGKILL")
    rmSync(data, { recursive: true, force: true })
  }
  process.once("exit", stop)
  for (let tries = 0; ; tries++) {
    const up = await fetch(`${url}/api/health`).then(
      (response) => response.ok,
      () => false,
    )
    if (up) return { url, stop }
    if (tries > 200) throw new Error(`The server did not come up at ${url}. Is it built?`)
    await pause(100)
  }
}

/** A window on the app, signed in as the household's first member, with Janet Prime set up. */
async function signedIn(browser, base) {
  const context = await browser.newContext({
    baseURL: base,
    viewport: { width: 1280, height: 860 },
    deviceScaleFactor: 2,
    colorScheme: "light",
  })
  const page = await context.newPage()
  await page.request.post("/api/auth/sign-up/email", { data: account })
  // Household is made the first time someone's workspaces are looked at.
  await page.request.get("/api/workspaces")
  const prime = await page.request.post("/api/agents", { data: { workspaceId: "household", prime: true } })
  if (!prime.ok()) throw new Error(`Janet Prime was not set up: ${await prime.text()}`)
  return page
}

/** Janet Prime's settings, on Connectors. */
async function connectors(page) {
  await page.goto("/a/janet-prime/connectors")
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("heading", { name: "Connectors", exact: true }).waitFor()
  await pause(1000)
  return dialog
}

/** The top of the settings window, down to under its second card. */
async function top(page, dialog, name) {
  const box = await dialog.boundingBox()
  await page.screenshot({
    path: join(out, name),
    clip: { x: box.x, y: box.y, width: box.width, height: 524 },
  })
}

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined,
})
const standIn = await startStandIn(3253)
const server = await serve(3252, `${standIn.origin}/mcp`)
const page = await signedIn(browser, server.url)

// The card that offers Apps in Janet Prime, then the sign-in, and the card once it is connected.
let dialog = await connectors(page)
await page.getByRole("button", { name: "Connect apps" }).waitFor()
await top(page, dialog, "apps-connect.png")
await page.getByRole("button", { name: "Connect apps" }).click()
await page.getByRole("link", { name: "Allow" }).click()
await page.getByRole("status").filter({ hasText: "Apps is connected." }).waitFor()
// Opened again, the page is as it is on any later day, without word of what just happened.
dialog = await connectors(page)
await top(page, dialog, "apps-connected.png")

await page.context().close()
server.stop()
await standIn.close()
await browser.close()
console.log(`The pictures are in ${out}`)
