import { esc } from './pages.js';
import { style } from './styles.js';
import { LOGO } from './assets.js';

export const DEMO_STYLE = `
.demo-section{scroll-margin-top:24px}.demo-section h1{margin-top:12px}.demo-phone{margin:24px 0;padding:22px;border:1px solid var(--line);border-radius:18px;background:var(--soft)}.demo-phone h2{margin:0 0 12px}.demo-phone [hidden]{display:none!important}.demo-line{overflow-wrap:anywhere}.demo-browser{margin:24px 0}.demo-browser summary{cursor:pointer;font-weight:600}.chat{min-height:80px;max-height:360px;overflow-y:auto;margin:20px 0}.bubble{padding:14px 18px;border-radius:16px;margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--soft)}.bubble.user{margin-left:32px}.bubble.kin{margin-right:32px}.demo-section textarea{width:100%;min-height:90px;padding:14px;border-radius:12px;background:var(--raised);color:var(--ink);border:1px solid var(--line-strong);font:inherit}.demo-section .status{min-height:24px;color:var(--muted)}.own-kin{margin-top:32px;padding-top:24px;border-top:1px solid var(--line)}.own-kin>summary{font-size:23px;font-weight:600;cursor:pointer}.own-kin .step{margin-top:24px}.demo-section .btn:disabled{opacity:.55;cursor:not-allowed}.demo-section code{font-size:20px;letter-spacing:1px;overflow-wrap:anywhere}.demo-section .lead{margin-bottom:12px}@media(max-width:640px){.art{display:none}}
`;

export function demoSection(): string {
 return `<section class="demo-section" id="demo" aria-labelledby="demo-title"><p class="step">Try the shared demo</p><h1 id="demo-title">Your Kin, in Messages.</h1><p class="lead">Meet Leilani, Gary's test Kin. Text her in iMessage or talk over FaceTime Audio.</p><p class="hint">One shared conversation: Gary and later visitors may see or recall what you send. Don't share anything private.</p>
<section class="demo-phone" id="demo-phone" aria-labelledby="demo-phone-title"><h2 id="demo-phone-title">Text first. Then call.</h2><p class="hint">Send a short hello code from your iPhone to connect this demo. No Chert account needed. Calls use the available minutes on the demo line.</p><button class="btn primary" id="demo-phone-start" type="button" disabled>Get my hello code</button><div id="demo-phone-details" hidden><p class="hint">Send this exact message to <strong class="demo-line" id="demo-line"></strong>:</p><code id="demo-phrase"></code><p class="hint" id="demo-message-help" hidden>Copy the hello message, open iMessage, then paste it if the message is blank and send.</p><div class="actions"><button class="btn primary" id="demo-copy" type="button">1. Copy hello message</button><a class="btn" id="demo-text-link">2. Open iMessage</a></div><p class="hint" id="demo-copy-status" role="status"></p></div><div class="actions"><a class="btn primary" id="demo-call-link" hidden>Call Kin</a><button class="btn" id="demo-call-unavailable" type="button" disabled aria-describedby="demo-phone-status">Call Kin</button><button class="btn" id="demo-phone-check" type="button" hidden>I've sent it — check connection</button></div><button class="btn" id="demo-phone-end" type="button" hidden>End demo session</button><p class="hint" id="demo-phone-status" role="status">Checking the demo line…</p></section>
<details class="demo-browser"><summary>Or try a message here</summary><p class="hint">This uses the same shared Kin. Only this browser visit's messages are shown below.</p><div class="chat" id="chat" role="log" aria-live="polite" aria-label="Demo conversation"></div><form id="demo-chat"><label for="message">Your message</label><textarea id="message" maxlength="1000" required placeholder="Say hello to Leilani…"></textarea><div class="actions"><button class="btn primary" type="submit" id="send" disabled>Send message</button></div></form><p id="status" class="status" role="status">Checking demo availability…</p></details><p class="hint">Video through Tavus <span class="chip">Coming soon</span></p></section>`;
}

/** Kept as a renderer for isolated browser-script checks; /demo redirects to the unified page. */
export function demoPage(nonce:string):string {
 return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chat with Gary's Kin · Chert</title><style nonce="${esc(nonce)}">${style}${DEMO_STYLE}body{display:block;padding:24px}main{max-width:760px;margin:auto}</style></head><body><main><div class="brand"><img src="${esc(LOGO.src)}" alt="Chert"></div>${demoSection()}</main><script nonce="${esc(nonce)}">${DEMO_SCRIPT}</script></body></html>`;
}

export const DEMO_SCRIPT=`(()=>{
const form=document.querySelector('#demo-chat'),input=document.querySelector('#message'),send=document.querySelector('#send'),status=document.querySelector('#status'),chat=document.querySelector('#chat');
let busy=false,pending;
function bubble(text,who){const p=document.createElement('p');p.className='bubble '+who;p.textContent=text;chat.append(p);p.scrollIntoView({block:'nearest'});return p;}
fetch('/api/demo/status',{redirect:'error'}).then(r=>r.json()).then(s=>{send.disabled=!s.available;status.textContent=s.available?'Shared demo · messages are limited to keep it available for everyone.':'The live demo is not available right now. You can still connect your own Kin.';}).catch(()=>{status.textContent='The live demo is temporarily unavailable.';});
form.addEventListener('submit',async e=>{
e.preventDefault();if(busy||!input.value.trim())return;busy=true;send.disabled=true;
const message=input.value.trim();if(!pending||pending.message!==message)pending={requestId:crypto.randomUUID(),message,user:bubble(message,'user'),reply:bubble('…','kin')};
status.textContent='Waiting for Leilani…';let complete=false,started=false;
try{
const response=await fetch('/api/demo/chat',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:pending.requestId,message})});
if(!response.ok||!response.body){throw new Error(response.status===429?'The demo is busy or has reached its limit. Please try later.':'The demo could not accept this message. Please try later.');}
const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
while(true){const {done,value}=await reader.read();buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});let split;
while((split=buffer.indexOf('\\n\\n'))>=0){const block=buffer.slice(0,split);buffer=buffer.slice(split+2);const line=block.split('\\n').find(l=>l.startsWith('data:'));if(!line)continue;const event=JSON.parse(line.slice(5));event.type=block.split('\\n').find(l=>l.startsWith('event:'))?.slice(6).trim()||event.type;
if(event.type==='phrase'){if(!started){pending.reply.textContent='';started=true;}pending.reply.textContent+=(pending.reply.textContent?' ':'')+event.text;}
if(event.type==='complete')complete=true;
if(event.type==='error')throw new Error('This reply could not finish. Please try again later.');}
if(done)break;}
if(!complete)throw new Error('The connection ended before the reply finished. Retrying this message will not send it to the Kin twice.');
if(!started)pending.reply.textContent='No text reply was returned.';input.value='';pending=undefined;status.textContent='Reply received. This conversation is shared.';
}catch(error){status.textContent=error.message||'The demo is unavailable.';}finally{busy=false;send.disabled=false;}
});})();`;

export const DEMO_PHONE_SCRIPT=`(()=>{
const panel=document.querySelector('#demo-phone');if(!panel)return;
const start=document.querySelector('#demo-phone-start'),check=document.querySelector('#demo-phone-check'),details=document.querySelector('#demo-phone-details'),line=document.querySelector('#demo-line'),phrase=document.querySelector('#demo-phrase'),text=document.querySelector('#demo-text-link'),call=document.querySelector('#demo-call-link'),unavailable=document.querySelector('#demo-call-unavailable'),status=document.querySelector('#demo-phone-status'),copy=document.querySelector('#demo-copy'),copyStatus=document.querySelector('#demo-copy-status'),messageHelp=document.querySelector('#demo-message-help'),end=document.querySelector('#demo-phone-end');
const csrf=document.querySelector('meta[name="csrf-token"]').content;let busy=false,timer,lastPhrase='';
function render(s){
clearTimeout(timer);const valid=typeof s.line==='string'&&(/^\\+[1-9]\\d{7,14}$/.test(s.line)||/^[a-z\\d.!#$%*+/=?^_\x60{|}~-]+@[a-z\\d.-]+\\.[a-z]{2,}$/i.test(s.line));
end.hidden=!s.verified&&!s.phrase;start.hidden=!!s.verified||!!s.phrase;start.disabled=!s.available;
check.hidden=!s.phrase;details.hidden=!valid||(!s.phrase&&!s.verified);call.hidden=!(valid&&s.available&&s.verified&&s.canCall);unavailable.hidden=!call.hidden;
call.removeAttribute('href');text.removeAttribute('href');
const nextPhrase=s.phrase||'';if(nextPhrase!==lastPhrase){copyStatus.textContent='';copy.textContent='1. Copy hello message';lastPhrase=nextPhrase;}messageHelp.hidden=!s.phrase;text.textContent=s.phrase?'2. Open iMessage':'Open iMessage';
if(valid){line.textContent=s.line;phrase.textContent=s.phrase||'';phrase.hidden=!s.phrase;copy.hidden=!s.phrase;text.href='sms:'+(s.line.startsWith('+')?s.line:encodeURIComponent(s.line))+(s.phrase?'&body='+encodeURIComponent(s.phrase):'');if(s.available&&s.verified&&s.canCall)call.href='facetime-audio:'+encodeURIComponent(s.line);}
status.textContent=s.notice||(!s.available?'The demo phone line is not available yet. Try a message below.':s.verified?'Your phone is connected.':'Get a hello code to connect your iPhone.');
if(s.phrase||s.verified)timer=setTimeout(refresh,5000);
}
async function refresh(){if(busy||document.hidden){timer=setTimeout(refresh,5000);return;}try{const r=await fetch('/demo/phone/status',{credentials:'same-origin',redirect:'error'});if(!r.ok)throw new Error();render(await r.json());}catch{call.hidden=true;unavailable.hidden=false;call.removeAttribute('href');status.textContent='The phone connection could not be checked. Try again.';check.hidden=false;}}
start.addEventListener('click',async()=>{if(busy)return;busy=true;start.disabled=true;try{const r=await fetch('/demo/phone/start',{method:'POST',credentials:'same-origin',redirect:'error',headers:{'content-type':'application/json','x-csrf-token':csrf},body:'{}'});const s=await r.json();if(!r.ok)throw new Error('The demo phone line could not connect. Please try again shortly.');render(s);}catch(e){status.textContent=e.message;start.disabled=false;}finally{busy=false;}});
end.addEventListener('click',async()=>{if(busy)return;busy=true;end.disabled=true;try{const r=await fetch('/demo/phone/end',{method:'POST',credentials:'same-origin',redirect:'error',headers:{'content-type':'application/json','x-csrf-token':csrf},body:'{}'});if(!r.ok)throw new Error();render(await r.json());}catch{status.textContent='Your demo session could not be ended. Please try again.';}finally{busy=false;end.disabled=false;}});
check.addEventListener('click',refresh);copy.addEventListener('click',async()=>{const message=phrase.textContent;if(!message||phrase.hidden)return;try{await navigator.clipboard.writeText(message);if(phrase.textContent===message&&!phrase.hidden){copy.textContent='Copied';copyStatus.textContent='Open iMessage, paste the hello message if needed, then send.';}}catch{if(phrase.textContent===message&&!phrase.hidden)copyStatus.textContent='Touch and hold the hello message above to copy it, then paste it in iMessage and send.';}});
refresh();})();`;
