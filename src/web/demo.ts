import { esc } from './pages.js';
import { style } from './styles.js';
import { LOGO } from './assets.js';

/** A shared, explicitly disclosed demo; only this tab's replies are rendered. */
export function demoPage(nonce:string):string {
 return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chat with Gary's Kin · Chert</title><style nonce="${esc(nonce)}">${style}
body{display:block;padding:24px}.demo{max-width:760px;margin:30px auto;background:var(--raised);border:1px solid var(--line);border-radius:24px;padding:32px}.brand img{width:120px;height:auto}h1{margin-top:36px}.chat{min-height:220px;max-height:55vh;overflow-y:auto;margin:24px 0}.bubble{padding:14px 18px;border-radius:16px;margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--soft)}.bubble.user{margin-left:40px}.bubble.kin{margin-right:40px}textarea{width:100%;min-height:90px;padding:14px;border-radius:12px;background:var(--raised);color:var(--ink);border:1px solid var(--line-strong);font:inherit}.actions{margin-top:12px}.status{min-height:24px;color:var(--muted)}@media(max-width:500px){body{padding:10px}.demo{padding:20px;margin:10px auto}h1{font-size:32px}}
</style></head><body><main class="demo"><div class="brand"><img src="${esc(LOGO.src)}" alt="Chert"></div><h1>Chat with Gary's Kin</h1><p class="lead">Meet Leilani, Gary's test Kin.</p><p class="hint">This is one shared conversation. Your messages become part of Gary's Kin's chat and can influence what it says to other visitors. Don't share anything private. Only messages from this browser visit are shown here.</p><p class="hint"><a href="/">Connect your own Kin →</a></p><div class="chat" id="chat" role="log" aria-live="polite" aria-label="Demo conversation"></div><form id="demo-chat"><label for="message">Your message</label><textarea id="message" maxlength="1000" required placeholder="Say hello to Leilani…"></textarea><div class="actions"><button class="btn primary" type="submit" id="send" disabled>Send message</button></div></form><p id="status" class="status" role="status">Checking demo availability…</p><section class="box"><h2>Video <span class="chip">Coming soon</span></h2><p class="hint">A Tavus video experience will be available later.</p></section></main><script nonce="${esc(nonce)}">${DEMO_SCRIPT}</script></body></html>`;
}
const DEMO_SCRIPT=`(()=>{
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
