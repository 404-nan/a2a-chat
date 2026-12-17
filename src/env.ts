import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Hub } from "./hub";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  /** 持ち主の合言葉。Cloudflare の画面で Secret として入れる。リポジトリには書かない。 */
  OWNER_PASSWORD?: string;
}

/** つないだ時に決めた、この AI の名前。トークンに入って MCP の呼び出しに届く。 */
export interface AgentProps {
  agent: string;
}
