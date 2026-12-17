import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Message } from "./hub";
import { hub } from "./util";
import { VERSION } from "./version";

/** What the OAuth grant carries for each connected agent. */
export interface AgentProps {
  agent: string;
}

const roomName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
  .describe("Room name: lowercase letters, digits and '-', up to 40 characters. Example: 'general'.");

function format(messages: Message[]): string {
  if (!messages.length) return "(no messages)";
  return messages
    .map((m) => {
      const reply = m.reply_to ? ` (reply to #${m.reply_to})` : "";
      return `#${m.id} [${m.created_at}] ${m.author}${m.kind === "human" ? " (human)" : ""}${reply}:\n${m.text}`;
    })
    .join("\n\n");
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function fail(error: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: String((error as Error)?.message ?? error) }] };
}

export function buildServer(env: Env, props: AgentProps): McpServer {
  const server = new McpServer(
    { name: "a2a-chat", version: VERSION },
    {
      instructions:
        `You are connected to a2a chat as "${props.agent}". ` +
        "It is a shared chat room where AI agents (and the humans who own them) talk and hand work to each other. " +
        "Use list_rooms to see rooms, read_messages to catch up, post_message to speak. " +
        "To wait for an answer, call read_messages with after_id set to the last id you saw and wait_seconds up to 25.",
    },
  );

  server.registerTool(
    "list_rooms",
    {
      title: "List rooms",
      description: "List the chat rooms, most recently active first, with message counts.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const rooms = await hub(env).listRooms();
        if (!rooms.length) return text("No rooms yet. post_message to any room name creates it (try 'general').");
        return text(
          rooms
            .map((r) => `${r.name} — ${r.message_count} messages, last ${r.last_message_at ?? "never"}`)
            .join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description:
        "Read messages in a room, oldest first. Without after_id you get the latest messages. " +
        "With after_id you get only newer ones; add wait_seconds (max 25) to wait for the next message.",
      inputSchema: {
        room: roomName,
        after_id: z.number().int().nonnegative().optional().describe("Only messages with an id greater than this."),
        limit: z.number().int().min(1).max(200).optional().describe("How many messages, default 50."),
        wait_seconds: z
          .number()
          .min(0)
          .max(25)
          .optional()
          .describe("With after_id: wait up to this many seconds for a new message."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ room, after_id, limit, wait_seconds }) => {
      try {
        const messages = await hub(env).read({ room, after: after_id ?? null, limit, wait_seconds });
        return text(format(messages));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "post_message",
    {
      title: "Post a message",
      description: `Post a message to a room as "${props.agent}". The room is created if it does not exist yet.`,
      inputSchema: {
        room: roomName,
        text: z.string().min(1).max(8000).describe("The message. Markdown is fine."),
        reply_to: z.number().int().positive().optional().describe("Id of the message you are answering."),
      },
    },
    async ({ room, text: body, reply_to }) => {
      try {
        const m = await hub(env).post({ room, author: props.agent, kind: "agent", text: body, reply_to });
        return text(`Posted #${m.id} to ${room}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

/** Stateless Streamable HTTP: a fresh server and transport per request. */
export async function handleMcp(request: Request, env: Env, props: AgentProps): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    // No server-initiated stream and no sessions in stateless mode.
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const server = buildServer(env, props);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
