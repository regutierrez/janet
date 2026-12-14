/**
 * A stand-in for the household's Executor, for the pictures in `docs/apps.md`: its sign-in is one
 * page with Allow on it, and it offers the Executor's six tools with made-up answers.
 */
import { createServer } from "node:http"

const ACCESS_TOKEN = "guide-access-token"
const CODE = "guide-code"
const obj = (properties, required = []) => ({ type: "object", properties, required })
const TOOLS = [
  { name: "skills", description: "List the skills of your apps, or read one.", inputSchema: obj({ app: { type: "string" }, name: { type: "string" } }) },
  { name: "search", description: "Find app tools by words in their paths, descriptions and labels.", inputSchema: obj({ query: { type: "string" } }, ["query"]) },
  { name: "describe", description: "The full description and input and output types of up to 20 tool paths from search.", inputSchema: obj({ paths: { type: "array", items: { type: "string" } } }, ["paths"]) },
  { name: "call", description: "Call one tool, or several at once, by path.", inputSchema: obj({ calls: {} }, ["calls"]) },
  { name: "execute", description: "Run a JavaScript program over your apps' tools.", inputSchema: obj({ code: { type: "string" } }, ["code"]) },
  { name: "resume", description: "Carry on a call or program that paused for an approval or for input.", inputSchema: obj({ id: { type: "string" } }, ["id"]) },
]

export async function startStandIn(port) {
  const origin = `http://127.0.0.1:${port}`
  const send = (response, status, body, headers = {}) => {
    const html = typeof body === "string"
    response.writeHead(status, {
      "content-type": html ? "text/html; charset=utf-8" : "application/json",
      ...headers,
    })
    response.end(html ? body : JSON.stringify(body))
  }
  const read = async (request) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    return Buffer.concat(chunks).toString("utf8")
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", origin)
    const method = request.method ?? "GET"
    const path = url.pathname
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return send(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] })
    }
    if (path === "/.well-known/oauth-authorization-server") {
      return send(response, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp", "offline_access"],
      })
    }
    if (path === "/register" && method === "POST") {
      return send(response, 201, { ...JSON.parse(await read(request)), client_id: "guide", client_id_issued_at: 1 })
    }
    if (path === "/authorize") {
      const target = new URL(url.searchParams.get("redirect_uri") ?? origin)
      target.searchParams.set("state", url.searchParams.get("state") ?? "")
      target.searchParams.set("code", CODE)
      return send(response, 200, `<!doctype html><title>Stand-in</title><a href="${target.toString().replaceAll("&", "&amp;")}">Allow</a>`)
    }
    if (path === "/token" && method === "POST") {
      return send(response, 200, { access_token: ACCESS_TOKEN, token_type: "Bearer", expires_in: 36000, refresh_token: "guide-refresh" })
    }
    if (path !== "/mcp") return send(response, 404, { error: "not_found" })
    if (request.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
      return send(response, 401, { error: "unauthorized" }, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      })
    }
    if (method === "DELETE") return send(response, 200, {})
    if (method !== "POST") return send(response, 405, { error: "method_not_allowed" })
    const message = JSON.parse(await read(request))
    const result = (value) => send(response, 200, { jsonrpc: "2.0", id: message.id, result: value })
    switch (message.method) {
      case "initialize":
        return result({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "executor-stand-in", version: "2.0.0" },
        })
      case "notifications/initialized":
        response.writeHead(202)
        return response.end()
      case "ping":
        return result({})
      case "tools/list":
        return result({ tools: TOOLS })
      case "tools/call":
        return result({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] })
      default:
        return send(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not found" } })
    }
  })
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve))
  return { origin, close: () => new Promise((resolve) => server.close(() => resolve())) }
}
