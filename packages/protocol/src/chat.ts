import type {
  ToolStatus,
  TextPart,
  ThinkingPart,
  ToolPart,
  ImagePart,
  NoticePart,
  MessagePart,
  ChatMessage,
  QueuedInput,
  ChatUsage,
  ChatState,
  ChatEvent,
} from "./requests.ts";

export type {
  ToolStatus,
  TextPart,
  ThinkingPart,
  ToolPart,
  ImagePart,
  NoticePart,
  MessagePart,
  ChatMessage,
  QueuedInput,
  ChatUsage,
  ChatState,
  ChatEvent,
};

/** JSON as it travels between server and clients. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const EMPTY_CHAT: ChatState = {
  messages: [],
  busy: false,
  queued: [],
  usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
};

function findTool(messages: ChatMessage[], toolCallId: string): { message: number; part: number } | undefined {
  for (let m = messages.length - 1; m >= 0; m--) {
    const parts = messages[m]!.parts;
    for (let p = parts.length - 1; p >= 0; p--) {
      const part = parts[p]!;
      if (part.type === "tool" && part.toolCallId === toolCallId) return { message: m, part: p };
    }
  }
  return undefined;
}

function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  const next = items.slice();
  next[index] = item;
  return next;
}

/**
 * Apply one event. Returns a new state and never mutates `state`, so it works as a React reducer.
 * An event that refers to something the state does not have is ignored: the next snapshot repairs it.
 */
export function reduceChat(state: ChatState, event: ChatEvent): ChatState {
  switch (event.type) {
    case "snapshot":
      return event.state;
    case "busy":
      return { ...state, busy: event.busy };
    case "queued":
      return { ...state, queued: event.queued };
    case "usage":
      return { ...state, usage: event.usage };
    case "message": {
      let messages = state.messages;
      if (event.replaces !== undefined && event.replaces !== event.message.id) {
        messages = messages.filter((message) => message.id !== event.replaces);
      }
      const index = messages.findIndex((message) => message.id === event.message.id);
      return {
        ...state,
        messages: index === -1 ? [...messages, event.message] : replaceAt(messages, index, event.message),
      };
    }
    case "delta": {
      const index = state.messages.findIndex((message) => message.id === event.messageId);
      const message = state.messages[index];
      const part = message?.parts[event.index];
      if (message === undefined || (part?.type !== "text" && part?.type !== "thinking")) {
        return state;
      }
      const parts = replaceAt(message.parts, event.index, {
        ...part,
        text: part.text + event.text,
      });
      return { ...state, messages: replaceAt(state.messages, index, { ...message, parts }) };
    }
    case "part": {
      const index = state.messages.findIndex((message) => message.id === event.messageId);
      const message = state.messages[index];
      if (message === undefined || event.index > message.parts.length) return state;
      const parts = replaceAt(message.parts, event.index, event.part);
      return { ...state, messages: replaceAt(state.messages, index, { ...message, parts }) };
    }
    case "tool": {
      const found = findTool(state.messages, event.toolCallId);
      if (found === undefined) return state;
      const message = state.messages[found.message]!;
      const part = message.parts[found.part] as ToolPart;
      let output = part.output;
      if (event.output !== undefined) {
        if ("set" in event.output) output = event.output.set;
        else output = (output ?? "").slice(event.output.trimStart ?? 0) + (event.output.append ?? "");
      }
      const next: ToolPart = {
        ...part,
        status: event.status ?? part.status,
        output,
        details: event.details === undefined ? part.details : event.details,
      };
      const parts = replaceAt(message.parts, found.part, next);
      return { ...state, messages: replaceAt(state.messages, found.message, { ...message, parts }) };
    }
  }
}

/** A page of a chat's earlier messages: what came before the transcript a client already has. */
export type ChatHistoryPage = {
  /** Oldest first. */
  messages: ChatMessage[];
  /** Pass as `before` to get the page before this one. Null when this is the beginning. */
  before: string | null;
};

/**
 * Where files go with a message, the app (and Slack) says so in a last line of its text,
 * "Attached: a.jpg, b.txt": that is how the agent knows to look for them in its library.
 */
const ATTACHED_LINE = /(?:^|\n\n)Attached: ([^\n]+)$/;

const PICTURE_NAME = /\.(?:png|jpe?g|gif|webp|heic|heif|avif|bmp)$/i;

/**
 * A message's words as a person reads them: without the line that names its files for the
 * agent. The files it named are given back to be shown as files, all but the pictures where the
 * message carries pictures, which are shown as themselves already.
 */
export function sentWords(text: string, pictures: boolean): { text: string; files: string[] } {
  const found = ATTACHED_LINE.exec(text);
  if (found === null) return { text, files: [] };
  const files = found[1]!
    .split(", ")
    .map((name) => name.trim())
    .filter((name) => name !== "" && !(pictures && PICTURE_NAME.test(name)));
  return { text: text.slice(0, found.index).trimEnd(), files };
}

/**
 * A sent message as its agent's latest line has it: its words, or what it sent where it said
 * nothing, and not the line that names its files for the agent.
 */
export function latestOfSent(text: string): string {
  const shown = sentWords(text, false);
  if (shown.text !== "" || shown.files.length === 0) return shown.text;
  return shown.files.length === 1 ? `Sent ${shown.files[0]}` : `Sent ${shown.files.length} files`;
}
