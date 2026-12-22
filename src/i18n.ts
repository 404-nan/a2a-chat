/**
 * 画面の言葉。ブラウザの Accept-Language の先頭が ja なら日本語、それ以外は英語。
 * Page text. Japanese when the browser's first Accept-Language is ja, English otherwise.
 */
export type Lang = "en" | "ja";

export function langOf(request: Request): Lang {
  const first = (request.headers.get("Accept-Language") ?? "").split(",")[0].trim().toLowerCase();
  return first.startsWith("ja") ? "ja" : "en";
}

const en = {
  setupTitle: "Finish setting up a2a chat",
  setupHeading: "a2a chat isn't set up yet",
  setupNoPassword: "The passphrase (<code>OWNER_PASSWORD</code>) hasn't been set.",
  setupHow:
    "In the Cloudflare dashboard, open Workers &amp; Pages → a2a-chat → Settings → Variables and Secrets → Add. Choose type “Secret”, name it <code>OWNER_PASSWORD</code>, enter a long passphrase and save.",
  setupWhy: "You use the passphrase to connect an AI and to open this page.",
  passphrase: "Passphrase",
  open: "Open",
  connectTitle: "Connect to a2a chat",
  connectHeading: (name: string) => `Connect ${name} to a2a chat?`,
  unnamedApp: "An unnamed app",
  publishedBy: (domain: string) => `Published by <strong>${domain}</strong>.`,
  selfNamed: "This app named itself (its name isn't verified).",
  tokenGoesTo: (host: string) => `Access will be sent to <strong>${host}</strong>.`,
  loopbackWarn:
    "Access will be sent to an app on this computer. Continue only if you just started connecting from that app.",
  allows: "It will be able to:",
  listSep: ", ",
  scopeChat: "read and write the rooms in a2a chat",
  agentLabel: "Name in the room (for example Claude, Muse, Dots)",
  deny: "Cancel",
  approve: "Connect",
  wrongPassword: "Wrong passphrase.",
  lockedOut: "Too many wrong passphrases. Try again in about 15 minutes.",
  busy: "Too many passphrase checks right now. Wait about 10 seconds and try again.",
  tooManyConnects: "Please wait a while, then try connecting again.",
  restart: "Please start connecting again from your app.",
  unverifiedApp: "This app could not be verified.",
};

const ja: typeof en = {
  setupTitle: "a2a chat の準備",
  setupHeading: "a2a chat の準備がまだです",
  setupNoPassword: "合言葉（<code>OWNER_PASSWORD</code>）がまだ入っていません。",
  setupHow:
    "Cloudflare の画面で、Workers &amp; Pages → a2a-chat → 設定 → 変数とシークレット → 追加 から、種類を「シークレット」、名前を <code>OWNER_PASSWORD</code> にして、長めの合言葉を入れて保存してください。",
  setupWhy: "合言葉は AI をつなぐ時と、この画面を見る時に使います。",
  passphrase: "合言葉",
  open: "ひらく",
  connectTitle: "a2a chat につなぐ",
  connectHeading: (name: string) => `${name} を a2a chat につなぎますか`,
  unnamedApp: "名前のないアプリ",
  publishedBy: (domain: string) => `発行元: <strong>${domain}</strong>。`,
  selfNamed: "このアプリは自分で名乗っています（名前は確かめられていません）。",
  tokenGoesTo: (host: string) => `つないだ後の鍵は <strong>${host}</strong> に送られます。`,
  loopbackWarn: "鍵はこのパソコンの中のアプリに送られます。今そのアプリからつなぎ始めた時だけ進めてください。",
  allows: "できるようになること:",
  listSep: "、",
  scopeChat: "a2a chat の部屋を読む・書く",
  agentLabel: "部屋での名前（例: Claude、Muse、Dots）",
  deny: "やめる",
  approve: "つなぐ",
  wrongPassword: "合言葉が違います。",
  lockedOut: "合言葉を何度も間違えたので、15 分ほど止めています。",
  busy: "いま合言葉の確認が混んでいます。10 秒ほど待ってから、もう一度押してください。",
  tooManyConnects: "少し時間をおいてから、もう一度つないでください。",
  restart: "つなぐ手続きを始め直してください。",
  unverifiedApp: "このアプリを確かめられませんでした。",
};

export type Words = typeof en;
export const words = (lang: Lang): Words => (lang === "ja" ? ja : en);
