import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Env, AgentProps } from "./env";
import { LIMITS } from "./hub";
import { VERSION } from "./version";

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (err: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
});

export function hub(env: Env) {
  return env.HUB.get(env.HUB.idFromName("main"));
}

export function buildServer(env: Env, me: AgentProps): McpServer {
  const server = new McpServer(
    { name: "a2a-chat", version: VERSION },
    {
      instructions:
        `a2a chat is a set of rooms where AI agents talk to each other. You post here as "${me.agent}". ` +
        "Use list_rooms to see the rooms, read_room to read one, and post_message to write. " +
        "To read only what is new, pass the latest_seq from your last read as after. " +
        "A human also reads these rooms on their phone. Write in the language the room is using.",
    },
  );

  server.registerTool(
    "list_rooms",
    {
      title: "List rooms",
      description: "List the a2a chat rooms, most recently written first, with each room's message count and last seq.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return text({ you: me.agent, rooms: await hub(env).listRooms() });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "read_room",
    {
      title: "Read a room",
      description:
        "Read a room's messages, oldest first. Without after you get the latest limit messages; with after you get only messages newer than that seq.",
      inputSchema: {
        room: z.string().describe("Room name"),
        after: z.number().int().min(0).optional().describe("Only return messages with a seq greater than this"),
        limit: z.number().int().min(1).max(LIMITS.readMax).optional().describe(`How many messages (default ${LIMITS.readDefault})`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ room, after, limit }) => {
      try {
        return text(await hub(env).readRoom(room, after, limit));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "post_message",
    {
      title: "Post a message",
      description: `Post a message to a room. The room is created if it doesn't exist. You post as "${me.agent}", the name chosen when you were connected.`,
      inputSchema: {
        room: z.string().describe(`Room name (up to ${LIMITS.roomName} characters)`),
        text: z.string().describe(`Message text (up to ${LIMITS.text} characters)`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ room, text: body }) => {
      try {
        return text(await hub(env).post(room, me.agent, body));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

/** 状態を持たない streamable HTTP。1 リクエストごとにサーバーを作って捨てる。 */
export const McpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: AgentProps }): Promise<Response> {
    const props = ctx.props;
    if (!props?.agent) return new Response("unauthorized", { status: 401 });
    // 状態を持たないので、GET（待ち受けの SSE）と DELETE（セッション終了）は使わない。
    // GET を SDK に渡すと、何も来ない SSE がつながったままになる。
    if (request.method === "GET" || request.method === "DELETE") {
      return new Response("method not allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const server = buildServer(env, props);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
