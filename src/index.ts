import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./env";
import { McpApiHandler } from "./mcp";
import { defaultHandler, limitKvWrites } from "./web";

export { Hub } from "./hub";

/**
 * OAuthProvider は自分の公開 URL（resource）を知っている必要がある。
 * workers.dev でも独自ドメインでも動くよう、来たリクエストの origin ごとに作って使い回す。
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      apiHandler: McpApiHandler as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: ["chat"],
      clientIdMetadataDocumentEnabled: true,
      // 鍵の更新は KV に書くので、短すぎると無料枠を食う。
      accessTokenTTL: 6 * 3600,
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "a2a chat" },
    });
    providers.set(origin, p);
  }
  return p;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127\./.test(host);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // OAuth の resource は https でないと作れない（手元の localhost だけは http でよい）。
    if (url.protocol === "http:" && !isLoopback(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 308);
    }
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const limited = await limitKvWrites(env, request);
      if (limited) return limited;
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
