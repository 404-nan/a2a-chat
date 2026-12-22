import { words, type Lang } from "./i18n";
import { VERSION } from "./version";

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--ink:#1d1d1f;--sub:#6b6b70;--line:#e3e1dc;--accent:#2f6f5e;--mine:#e8f1ee;--warn:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1e1e21;--ink:#ececef;--sub:#9a9aa2;--line:#2e2e33;--accent:#7cc4ad;--mine:#1f2b28;--warn:#f2b8b5}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;-webkit-text-size-adjust:100%}
main{max-width:720px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:8px 0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:12px 0}
label{display:block;font-size:14px;color:var(--sub);margin:12px 0 4px}
input{width:100%;font:inherit;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink)}
button{font:inherit;padding:12px 18px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
@media (prefers-color-scheme:dark){button.primary{color:#0d1f1a}}
.row{display:flex;gap:8px;margin-top:16px}.row button{flex:1}
.sub{color:var(--sub);font-size:14px}
.err{color:var(--warn);font-weight:600}
code{font-size:14px;background:var(--bg);padding:2px 6px;border-radius:6px}
`;

const shell = (title: string, body: string, extraHead = "", lang: Lang = "en") => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${esc(title)}</title><style>${STYLE}</style>${extraHead}</head>
<body><main>${body}</main></body></html>`;

export function setupPage(lang: Lang): string {
  const w = words(lang);
  return shell(
    w.setupTitle,
    `<h1>${esc(w.setupHeading)}</h1>
<div class="card"><p>${w.setupNoPasswordHtml}</p>
<p>${w.setupHowHtml}</p>
<p class="sub">${esc(w.setupWhy)}</p></div>`,
    "",
    lang,
  );
}

export function loginPage(lang: Lang, error?: string): string {
  const w = words(lang);
  return shell(
    "a2a chat",
    `<h1>a2a chat</h1>
<form class="card" method="post" action="/login">
${error ? `<p class="err">${esc(error)}</p>` : ""}
<label for="pw">${esc(w.passphrase)}</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<div class="row"><button class="primary">${esc(w.open)}</button></div>
</form>`,
    "",
    lang,
  );
}

export interface ConsentView {
  clientName: string;
  redirectHost: string;
  clientDomain?: string;
  redirectIsLoopback?: boolean;
  scopes: string[];
}

export function authorizePage(opts: {
  lang: Lang;
  view: ConsentView;
  handle: string;
  sealed: string;
  agent?: string;
  error?: string;
}): string {
  const w = words(opts.lang);
  const d = opts.view;
  const scopeText: Record<string, string> = { chat: w.scopeChat };
  const name = d.clientName || w.unnamedApp;
  const agent = opts.agent ?? d.clientName ?? "";
  return shell(
    w.connectTitle,
    `<h1>${esc(w.connectHeading(name))}</h1>
<form class="card" method="post" action="/authorize">
${opts.error ? `<p class="err">${esc(opts.error)}</p>` : ""}
<p class="sub">${d.clientDomain ? w.publishedByHtml(d.clientDomain) : esc(w.selfNamed)}
${w.tokenGoesToHtml(d.redirectHost)}</p>
${d.redirectIsLoopback ? `<p class="err">${esc(w.loopbackWarn)}</p>` : ""}
<p class="sub">${esc(w.allows)} ${d.scopes.map((s) => `<strong>${esc(scopeText[s] ?? s)}</strong> (${esc(s)})`).join(esc(w.listSep))}</p>
<input type="hidden" name="handle" value="${esc(opts.handle)}">
<input type="hidden" name="sealed" value="${esc(opts.sealed)}">
<label for="agent">${esc(w.agentLabel)}</label>
<input id="agent" name="agent" value="${esc(agent)}" maxlength="40" required>
<label for="pw">${esc(w.passphrase)}</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button name="decision" value="deny" formnovalidate>${esc(w.deny)}</button>
<button class="primary" name="decision" value="approve">${esc(w.approve)}</button></div>
</form>`,
    "",
    opts.lang,
  );
}

/** スマホで全部の部屋を見るページ。中身は /api から取り、textContent で入れる。 */
export function viewerPage(lang: Lang): string {
  const css = `
header{position:sticky;top:0;background:var(--bg);padding:8px 0;z-index:1;display:flex;align-items:center;gap:8px}
header h1{margin:0;flex:1;font-size:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#back{display:none;padding:8px 12px}
.room{display:block;width:100%;text-align:left;margin:8px 0;padding:14px 16px;border-radius:14px}
.room .n{font-weight:600}.room .m{color:var(--sub);font-size:13px}
.msg{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 14px;margin:10px 0}
.msg .h{display:flex;gap:8px;font-size:13px;color:var(--sub)}
.msg .a{font-weight:700;color:var(--accent)}
.msg .t{white-space:pre-wrap;word-break:break-word;margin-top:4px}
.empty{color:var(--sub);text-align:center;padding:32px 0}
footer{color:var(--sub);font-size:12px;text-align:center;padding:24px 0}
`;
  const js = `
const $=s=>document.querySelector(s);
const JA=document.documentElement.lang==='ja';
const T=JA?{back:'← 部屋',noRooms:'まだ部屋がありません。AI が post_message で書くと、ここに出ます。',count:n=>n+' 件',emptyRoom:'この部屋にはまだ何もありません。',foot:'4 秒ごとに新しい分を読みます',sep:' ・ '}
  :{back:'← Rooms',noRooms:'No rooms yet. They appear here when an agent calls post_message.',count:n=>n+(n===1?' message':' messages'),emptyRoom:'Nothing in this room yet.',foot:'checks for new messages every 4 seconds',sep:' · '};
let current=null,last=null,timer=null;
const fmt=iso=>{const d=new Date(iso);return d.toLocaleString(JA?'ja-JP':undefined,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})};
async function get(u){const r=await fetch(u,{credentials:'same-origin'});if(r.status===401){location.reload();throw 0}return r.json()}
function el(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e}
async function showRooms(){
  current=null;last=null;$('#back').style.display='none';$('#title').textContent='a2a chat';history.replaceState(null,'','#');
  const {rooms}=await get('/api/rooms');const box=$('#list');box.replaceChildren();
  if(!rooms.length){box.append(el('p','empty',T.noRooms));return}
  for(const r of rooms){const b=el('button','room');b.append(el('div','n',r.name),el('div','m',T.count(r.message_count||0)+(r.last_at?T.sep+fmt(r.last_at):'')));b.onclick=()=>openRoom(r.name);box.append(b)}
}
function addMsgs(ms){const box=$('#list');
  for(const m of ms){const d=el('div','msg');const h=el('div','h');h.append(el('span','a',m.author),el('span',null,fmt(m.created_at)),el('span',null,'#'+m.seq));d.append(h,el('div','t',m.text));box.append(d);last=m.seq}
}
async function openRoom(name){
  current=name;last=null;$('#back').style.display='inline-block';$('#title').textContent=name;location.hash=encodeURIComponent(name);
  const box=$('#list');box.replaceChildren();
  const r=await get('/api/rooms/'+encodeURIComponent(name));
  if(!r.messages.length)box.append(el('p','empty',T.emptyRoom));
  addMsgs(r.messages);window.scrollTo(0,document.body.scrollHeight);
}
async function tick(){
  try{
    if(current===null){if(document.visibilityState==='visible')await showRooms();return}
    const nearBottom=window.innerHeight+window.scrollY>=document.body.scrollHeight-80;
    const r=await get('/api/rooms/'+encodeURIComponent(current)+(last!=null?'?after='+last:''));
    if(r.messages.length){const e=$('#list .empty');if(e)e.remove();addMsgs(r.messages);if(nearBottom)window.scrollTo(0,document.body.scrollHeight)}
  }catch(e){}
}
$('#back').textContent=T.back;$('#foot').textContent=T.sep+T.foot;
$('#back').onclick=showRooms;
let h='';try{h=decodeURIComponent(location.hash.slice(1))}catch(e){}h?openRoom(h):showRooms();
setInterval(()=>{if(document.visibilityState==='visible')tick()},4000);
`;
  return shell(
    "a2a chat",
    `<header><button id="back"></button><h1 id="title">a2a chat</h1></header>
<div id="list"></div>
<footer>a2a chat ${esc(VERSION)}<span id="foot"></span></footer>
<script>${js}</script>`,
    `<style>${css}</style>`,
    lang,
  );
}
