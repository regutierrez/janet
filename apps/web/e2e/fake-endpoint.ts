import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

type Asked = {
  model?: string;
  messages?: { role?: string }[];
  tools?: { function?: { name?: string } }[];
};

const read = async (request: IncomingMessage): Promise<string> => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
};

/**
 * A server of the household's own that answers as OpenAI's API does, as CLIProxyAPI would, on
 * this machine: two models, and only with `key`. Its answer names the model it was asked for.
 * Where it is offered the tool a Janet talks to a person with, it says it with that, once.
 */
export async function startFakeEndpoint(key: string) {
  const server = createServer((request, response) => {
    void (async () => {
      const text = await read(request);
      if (request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "house-small" }, { id: "house-large" }] }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const asked = JSON.parse(text) as Asked;
      const words = `${asked.model} says hello`;
      const sends =
        asked.tools?.some((tool) => tool.function?.name === "send") === true && asked.messages?.at(-1)?.role !== "tool";
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "reply",
          object: "chat.completion.chunk",
          created: 0,
          model: asked.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        (sends
          ? chunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call-send",
                    type: "function",
                    function: { name: "send", arguments: JSON.stringify({ text: words, done: true }) },
                  },
                ],
              },
              null,
            ) + chunk({}, "tool_calls")
          : chunk({ role: "assistant", content: words }, null) + chunk({}, "stop")) + "data: [DONE]\n\n",
      );
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}
