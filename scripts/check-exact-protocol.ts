import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { EMPTY_CHAT, reduceChat } from "../apps/do-exact/protocol/chat.ts";
import { AgentSocketMessage } from "../packages/protocol/src/requests.ts";

const message = {
  id: "1",
  role: "user",
  author: { id: "alex", name: "Alex" },
  parts: [{ type: "text", text: "The parcel came." }],
  status: "done",
};

const frame = Schema.decodeUnknownSync(AgentSocketMessage)({
  type: "chat",
  chat: "main",
  event: { type: "message", message },
});

assert.equal(frame.type, "chat");

assert.deepEqual(reduceChat(EMPTY_CHAT, frame.event), { ...EMPTY_CHAT, messages: [message] });
