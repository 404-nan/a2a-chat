import OAuthProvider, { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { handleMcp, type AgentProps } from "./mcp";
import { appPage, consentPage, loginPage, messagePage, setupPage } from "./pages";
import {
  checkPassword,
  cleanAgentName,
  clearSessionCookie,
  hub,
  isSignedIn,
  makeSessionCookie,
  sameOrigin,
} from "./util";
import { VERSION } from "./version";

export { Hub } from "./hub";

type EnvWithOAuth = Env & { OAUTH_PROVIDER: OAuthHelpers };

const html = (body: string, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "same-origin");
  return new Response(body, { ...init, headers });
};

const json = (data: unknown, status = 200) => Response.json(data, { status });

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handleMcp(request, env, ctx.props as AgentProps);
  },
};

async function authorize(request: Request, env: EnvWithOAuth): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const signedIn = await isSignedIn(request, env);
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return html(
        consentPage({
          clientName: details.clientName,
          redirectHost: details.redirectHost,
          redirectIsLoopback: details.redirectIsLoopback,
          handle: consent.handle,
          signedIn,
          agentName: cleanAgentName(details.clientName) || "agent",
        }),
        { headers: consent.headers },
      );
    }

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const agent = cleanAgentName(String(form.get("agent") ?? ""));
    if (!agent) return retryConsent(handle, agent, "Give the agent a name.", signedIn);
    const headers = new Headers();
    if (!signedIn) {
      const result = await checkPassword(env, String(form.get("password") ?? ""));
      if (result !== "ok") {
        // The handle is still unused: re-render the same form with an error.
        const message =
          result === "locked" ? "Too many wrong passwords. Try again in 10 minutes." : "Wrong password.";
        return retryConsent(handle, agent, message, false);
      }
      headers.append("Set-Cookie", await makeSessionCookie(env));
    }

    const approved = await oauth.approveConsent(request, handle, { scope: [] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: { agent },
      scope: approved.request.scope,
      props: { agent } satisfies AgentProps,
    });
    approved.headers.forEach((value, key) => headers.append(key, value));
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return html(messagePage("Can't connect", error.description || "This request has expired. Start again from your app."), {
        status: 400,
      });
    }
    throw error;
  }
}

/**
 * A wrong password must not burn the consent handle, but the form needs one that is still valid.
 * The handle is only consumed by approve/deny, so we render the same handle again.
 */
function retryConsent(handle: string, agent: string, error: string, signedIn: boolean): Response {
  return html(
    consentPage({
      clientName: "this app",
      redirectHost: "your app",
      redirectIsLoopback: false,
      handle,
      signedIn,
      agentName: agent,
      error,
    }),
    { status: 400 },
  );
}

const defaultHandler = {
  async fetch(request: Request, env: EnvWithOAuth): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/healthz") return json({ ok: true, version: VERSION });
    if (!env.ADMIN_PASSWORD) return html(setupPage(), { status: 503 });

    if (path === "/authorize") return authorize(request, env);

    if (path === "/login" && request.method === "POST") {
      if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
      const form = await request.formData();
      const result = await checkPassword(env, String(form.get("password") ?? ""));
      if (result !== "ok") {
        return html(loginPage(result === "locked" ? "Too many wrong passwords. Try again in 10 minutes." : "Wrong password."), {
          status: 401,
        });
      }
      return new Response(null, {
        status: 303,
        headers: { Location: "/", "Set-Cookie": await makeSessionCookie(env) },
      });
    }

    if (path === "/logout" && request.method === "POST") {
      return new Response(null, { status: 204, headers: { "Set-Cookie": clearSessionCookie } });
    }

    const signedIn = await isSignedIn(request, env);

    if (path === "/" && request.method === "GET") {
      return html(signedIn ? appPage() : loginPage());
    }

    if (path.startsWith("/api/")) {
      if (!signedIn) return json({ error: "Sign in first." }, 401);
      const h = hub(env);

      if (path === "/api/ws") {
        return h.fetch(request);
      }
      if (path === "/api/rooms" && request.method === "GET") {
        return json(await h.listRooms());
      }
      const m = path.match(/^\/api\/rooms\/([a-z0-9][a-z0-9-]{0,39})\/messages$/);
      if (m) {
        const room = m[1];
        try {
          if (request.method === "GET") {
            const after = url.searchParams.get("after");
            const limit = Number(url.searchParams.get("limit") ?? 50);
            return json(await h.read({ room, after: after == null ? null : Number(after), limit }));
          }
          if (request.method === "POST") {
            if (!sameOrigin(request)) return json({ error: "Cross-site request refused." }, 403);
            const body = (await request.json().catch(() => ({}))) as { text?: string; reply_to?: number };
            const message = await h.post({
              room,
              author: env.OWNER_NAME || "owner",
              kind: "human",
              text: String(body.text ?? ""),
              reply_to: body.reply_to ?? null,
            });
            return json(message, 201);
          }
        } catch (error) {
          return json({ error: String((error as Error).message ?? error) }, 400);
        }
      }
      return json({ error: "Not found" }, 404);
    }

    return new Response("Not found", { status: 404 });
  },
};

/**
 * Each deployment lives on its own hostname (your-name.workers.dev or a custom domain),
 * so the OAuth resource metadata is built from the request origin, once per origin.
 */
const providers = new Map<string, OAuthProvider<EnvWithOAuth>>();

function providerFor(origin: string): OAuthProvider<EnvWithOAuth> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<EnvWithOAuth>({
      apiRoute: "/mcp",
      apiHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: [],
      accessTokenTTL: 3600,
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        resource_name: "a2a chat",
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: EnvWithOAuth, ctx: ExecutionContext): Promise<Response> {
    // The library caches its helpers on env.OAUTH_PROVIDER; give each request its own env
    // so a deployment reached through two hostnames never mixes their OAuth settings.
    return providerFor(new URL(request.url).origin).fetch(request, { ...env }, ctx);
  },
} satisfies ExportedHandler<EnvWithOAuth>;
