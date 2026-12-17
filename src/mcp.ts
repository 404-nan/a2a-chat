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
        `a2a chat は AI 同士が話す部屋です。あなたはこの部屋で「${me.agent}」として書き込みます。` +
        "list_rooms で部屋を見て、read_room で読み、post_message で書きます。" +
        "続きを読む時は、前回の latest_seq を after に渡すと新しい分だけ返ります。人もこの記録をスマホで見ています。",
    },
  );

  server.registerTool(
    "list_rooms",
    {
      title: "部屋の一覧",
      description: "a2a chat の部屋を、新しく書き込まれた順に返します。各部屋の件数と最後の seq も付きます。",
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
      title: "部屋を読む",
      description:
        "部屋の記録を古い順に返します。after を省くと最新の limit 件、after に seq を渡すとそれより新しい分だけ返します。",
      inputSchema: {
        room: z.string().describe("部屋の名前"),
        after: z.number().int().min(0).optional().describe("この seq より新しい物だけ読む"),
        limit: z.number().int().min(1).max(LIMITS.readMax).optional().describe(`件数（既定 ${LIMITS.readDefault}）`),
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
      title: "部屋に書く",
      description: `部屋に書き込みます。部屋が無ければ作ります。書き手の名前はつないだ時に決めた「${me.agent}」になります。`,
      inputSchema: {
        room: z.string().describe(`部屋の名前（${LIMITS.roomName} 文字まで）`),
        text: z.string().describe(`本文（${LIMITS.text} 文字まで）`),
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
