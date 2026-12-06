import { LOGO, PREVIEW, PREVIEW_SIZE } from './assets.js';
import { style } from './styles.js';
import type { WebView } from './app.js';
import {demoSection, DEMO_STYLE, DEMO_SCRIPT, DEMO_PHONE_SCRIPT} from './demo.js';

export const esc = (value: string): string => value.replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function dialable(value: string | undefined): value is string {
  return Boolean(value && (/^\+[1-9]\d{7,14}$/.test(value) ||
    /^[a-z\d.!#$%*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(value)));
}
export const callLink = (line: string): string => `facetime-audio:${encodeURIComponent(line)}`;
const button = (label: string, primary = true) => `<button class="btn ${primary ? 'primary' : ''}" type="submit">${esc(label)}</button>`;
const form = (action: string, body: string) => `<form method="post" action="${action}">${body}</form>`;
const submit = (label: string, primary = true) => `<div class="actions">${button(label, primary)}</div>`;
const external = (href: string, label: string) => `<a class="btn" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
const STEP: Partial<Record<WebView['step'], string>> = {
  start: '1 of 3 · Connect Chert', signin: '1 of 3 · Connect Chert',
  kin: '2 of 3 · Connect your Kin', pair: '2 of 3 · Connect your Kin', ready: '3 of 3 · Try FaceTime Audio',
};

const extraStyle = `
input[type=text],input[type=time],input[type=password],input[type=number],select{width:100%;min-height:44px;border-radius:12px;padding:10px 14px;border:1px solid var(--line-strong);background:var(--raised);color:var(--ink);font:16px system-ui}
.fields{display:grid;grid-template-columns:1fr 1fr;gap:12px}.fields .field{margin-top:14px}.check{display:flex;align-items:flex-start;gap:10px;margin-top:16px;font-weight:400}.check input{width:18px;height:18px;flex:none;margin-top:3px;accent-color:var(--primary)}.voice-option{display:flex;align-items:flex-start;gap:10px;margin:12px 0;font-weight:400}.voice-option input{margin-top:5px;accent-color:var(--primary)}.voice-option strong{display:block}.voice-option small{display:block;color:var(--muted)}.pair-token{font-family:ui-monospace,monospace!important}.copy{margin-top:10px}.setup-list{padding-left:20px;margin:16px 0}.setup-list li{margin-top:12px}.facts{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:20px 0 0}.facts dt{color:var(--muted);font-size:12px}.facts dd{margin:4px 0 0;overflow-wrap:anywhere}.chip{display:inline-block;background:var(--soft);padding:5px 10px;border-radius:999px;font-size:13px;margin-top:10px}.danger{border-color:#b83a2d;color:#b83a2d}.error:empty{display:none}audio{width:100%;margin-top:12px}.voice-preview{margin-top:16px}.caption p{max-width:300px}.hint code{display:inline;font-size:inherit;letter-spacing:normal;overflow-wrap:anywhere}.status-line{margin-top:12px}.notice{overflow-wrap:anywhere}.limits{margin-top:18px}.kin-name{overflow-wrap:anywhere}.btn[aria-disabled=true]{opacity:.5;pointer-events:none}
.setup-list code{display:inline;font-size:inherit;letter-spacing:normal;margin:0;overflow-wrap:anywhere}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]) .error,:root:not([data-theme=light]) .danger{color:#ff9a8f}}:root[data-theme=dark] .error,:root[data-theme=dark] .danger{color:#ff9a8f}
@media(max-width:380px){.fields,.facts{grid-template-columns:1fr}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

function voicePicker(view: WebView): string {
  return `<fieldset><legend>Voice on your calls</legend>
<label class="voice-option"><input type="radio" name="voice" value="connector" ${view.voice !== 'native' ? 'checked' : ''}><span><strong>Connector voice</strong><small>A voice supplied by Chert. It is different from your Kin's Kindroid voice.</small></span></label>
<label class="voice-option"><input type="radio" name="voice" value="native" ${view.voice === 'native' ? 'checked' : ''} ${view.nativeEnabled ? '' : 'disabled'}><span><strong>Your Kin's native voice</strong><small>${view.nativeEnabled ? 'Uses your Kindroid audio credits and may take longer to begin speaking.' : 'Not available on this connection yet.'}</small></span></label>
</fieldset>`;
}

function limits(view: WebView): string {
  const remaining = typeof view.minutesLeft === 'number' ? `${Math.max(0, view.minutesLeft)} call minutes remaining on this line.` : 'Call minutes and trial limits follow your Chert line allowance.';
  return `<p class="hint limits">${esc(remaining)} A Kindroid subscription is required. Native voice uses Kindroid audio credits.</p>`;
}

function pairing(view: WebView): string {
  const token = view.appToken;
  const expiry = view.expiresAt && Number.isFinite(view.expiresAt)
    ? new Date(view.expiresAt).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : undefined;
  return `<h1>${view.paired ? 'Setup complete' : 'Pair your calling app'}</h1><p class="lead">${view.paired ? `<strong>${esc(view.kin?.name ?? 'Your Kin')}</strong> is paired with Chert.` : `Install the private calling app for <strong>${esc(view.kin?.name ?? 'your Kin')}</strong> in Kindroid, then pair it with this connection.`}</p>
${view.paired ? '' : `<ol class="setup-list"><li>Download the app files below. Use Kindroid's app-building setup to install them. This is a private installation; an App Library listing is not available.</li><li>Attach only <strong>${esc(view.kin?.name ?? 'your selected Kin')}</strong> to the app. On iPhone, open the setup in Safari.</li><li>In Kindroid's own service-token fields, add your Kindroid API key for <code>api.kindroid.ai</code> and the Chert pairing credential below. Your Kindroid key has account-wide access; Chert never receives it.</li><li>Open the installed app's panel and choose <strong>Pair with Chert</strong>. Then check this connection.</li></ol>`}
<div class="actions"><a class="btn primary" href="/setup/bundle" download>Download app files</a>${external('https://kindroid.ai/', 'Open Kindroid')}</div>
${token ? `<div class="field"><label for="pair-token">Chert pairing credential</label><input class="pair-token" id="pair-token" type="password" value="${esc(token)}" readonly autocomplete="off" spellcheck="false" aria-describedby="pair-token-hint"><button class="btn copy" type="button" id="copy-token">Copy pairing credential</button><p class="hint" id="pair-token-hint">Copy this into the Chert service-token field in Kindroid. Keep it private.${expiry ? ` Complete pairing before ${esc(expiry)}.` : ''}</p></div>` : view.paired ? '<p class="hint">Your app is paired. Its credential is no longer shown.</p>' : '<p class="hint">Your pairing credential is no longer displayed. If you did not save it, choose your Kin again to create a new pairing.</p>'}
${view.paired && view.activationAvailable ? form('/setup/activate', submit('Enable FaceTime Audio')) : ''}
<p class="hint status-line" role="status">${view.paired ? (view.activationAvailable ? 'Your app registered successfully. Enable calls when you are ready.' : 'Your app is paired and setup is complete. Calls are paused for this connection.') : 'Waiting for your app to register. This page checks the connection automatically.'}</p>
${view.paired ? '' : `<details><summary>Change the selected Kin</summary>${kinForm(view)}</details>`}${limits(view)}${view.paired?messaging(view)+preferences(view):''}${disconnect()}`;
}

function preferences(view: WebView): string {
  const options=(view.voiceOptions??[]).map(v=>`<option value="${esc(v.id)}" ${v.id===view.voiceChoice?'selected':''}>${esc(v.label)}</option>`).join('');
  return `<section class="box"><h2>Your Kin's voice</h2><p class="hint">Choose a voice for audio calls. Your Kin's conversation stays the same.</p>${options?form('/setup/voice',`<input type="hidden" name="voice" value="connector"><label for="voice-choice">Call voice</label><select id="voice-choice" name="voiceChoice">${options}</select>${submit('Save voice',false)}`):''}${view.voice==='connector'?'<audio controls preload="none" src="/voice-preview" aria-label="Preview your selected voice"></audio>':''}</section><section class="box"><h2>Video <span class="chip">Coming soon</span></h2><p class="hint">Video calls powered by Tavus will be available here later.</p></section>`;
}
function messaging(view:WebView):string {
 return view.messagingEnabled&&view.line?`<section class="box"><h2>Message ${esc(view.kin?.name??'your Kin')}</h2><p class="hint">Send a message to your Chert number from your verified iPhone.</p><p class="line">${esc(view.line)}</p><a class="btn primary" href="sms:${encodeURIComponent(view.line)}">Open Messages</a></section>`:'';
}

function kinForm(view: WebView): string {
  return form('/setup/kin', `<div class="field"><label for="kin-id">Kin ID</label><input id="kin-id" name="kinId" type="text" value="${esc(view.kin?.id ?? '')}" autocomplete="off" required maxlength="128" pattern="[a-zA-Z0-9_-]+" aria-describedby="kin-id-hint"><p class="hint" id="kin-id-hint">Use the ID of the Kin you want to call. This is not your Kindroid API key.</p></div>
<div class="field"><label for="kin-name">Kin name</label><input id="kin-name" name="kinName" type="text" value="${esc(view.kin?.name ?? '')}" autocomplete="off" required maxlength="80"></div>${voicePicker(view)}${submit('Prepare calling app')}`);
}

function disconnect(): string {
  return `<details><summary>Disconnect</summary><p class="hint">Stops calls and pending callbacks, revokes the Chert connection and app pairing, and ends active media. Your Kindroid conversation stays in Kindroid.</p>${form('/disconnect', '<div class="actions"><button class="btn danger" type="submit">Disconnect now</button></div>')}</details>`;
}

function outbound(view: WebView): string {
  const policy = view.outbound;
  const enabled = policy?.enabled === true;
  const destination = view.ownerLast4 ? `your verified phone ending in ${esc(view.ownerLast4)}` : 'your verified phone';
  return `<section class="box" aria-labelledby="outbound-title"><h2 id="outbound-title">Calls from ${esc(view.kin?.name ?? 'your Kin')}</h2>
<p class="hint">${view.outboundAvailable ? (enabled ? 'Enabled' : 'Off') : 'Paused'}. Your Kin can call only ${destination}. Missed or declined calls are not automatically redialed.</p>
${view.outboundAvailable ? form('/setup/policy', `<label class="check"><input type="checkbox" name="enabled" value="true" ${enabled ? 'checked' : ''}><span>Let ${esc(view.kin?.name ?? 'my Kin')} call me</span></label>
<div class="field"><label for="timezone">Your time zone</label><input id="timezone" name="timezone" type="text" value="${esc(policy?.timezone ?? 'America/New_York')}" required maxlength="80" list="timezones" autocomplete="off"><datalist id="timezones"><option value="America/New_York"><option value="America/Chicago"><option value="America/Denver"><option value="America/Los_Angeles"><option value="Europe/London"><option value="Europe/Paris"><option value="Asia/Tokyo"><option value="Australia/Sydney"></datalist></div>
<div class="fields"><div class="field"><label for="quiet-start">Quiet hours start</label><input id="quiet-start" name="quietStart" type="time" value="${esc(policy?.quietStart ?? '22:00')}" required></div><div class="field"><label for="quiet-end">Quiet hours end</label><input id="quiet-end" name="quietEnd" type="time" value="${esc(policy?.quietEnd ?? '08:00')}" required></div></div>
<p class="hint">No calls during quiet hours. ${policy ? `At most ${Math.max(0, policy.dailyCap)} calls per day, at least ${Math.ceil(policy.cooldownSeconds / 60)} minutes apart.` : 'At most 3 calls per day, at least 60 minutes apart.'} Line minutes and availability also apply.</p>${submit(enabled ? 'Save call settings' : 'Save and enable if selected', false)}`) : '<p class="hint">Calls from your Kin are unavailable for this connection. Existing permission can still be turned off below.</p>'}
${enabled && view.outboundAvailable ? form('/setup/callback', `<p class="hint">You can ask your Kin to call you from its Kindroid chat.</p>${submit('Have my Kin call me now', false)}`) : ''}
${view.callbackStatus ? `<p class="hint" role="status">${esc(view.callbackStatus)}</p>` : ''}
${enabled ? form('/setup/policy', '<input type="hidden" name="enabled" value="false"><input type="hidden" name="timezone" value="' + esc(policy!.timezone) + '"><input type="hidden" name="quietStart" value="' + esc(policy!.quietStart) + '"><input type="hidden" name="quietEnd" value="' + esc(policy!.quietEnd) + '">' + submit('Turn off calls from my Kin', false)) : ''}</section>`;
}

function ready(view: WebView): string {
  const name = view.kin?.name ?? 'your Kin';
  const canCall = view.callsEnabled === true && dialable(view.line);
  return `<h1 class="kin-name">${esc(name)}</h1><p class="chip">${canCall ? 'Ready for FaceTime Audio' : 'Setup complete · calls paused'}</p>
<p class="lead">Your usual Kin, conversation and memory. Call from your verified iPhone.</p>
${view.line ? `<p class="hint">Your Kin's Chert line</p><p class="line">${esc(view.line)}</p>` : ''}
${canCall ? `<div class="actions"><a class="btn primary" href="${esc(callLink(view.line!))}">Call ${esc(name)}</a><a class="btn" href="/contact.vcf" download>Save contact</a></div><div class="qr"><img src="/qr.svg" width="180" height="180" alt="QR code to call this Kin with FaceTime Audio"><p class="hint">Scan with your verified iPhone.</p></div>` : '<p class="hint">Calls are paused or unavailable for this connection. Your app remains paired.</p>'}
<dl class="facts"><div><dt>Your phone</dt><dd>${view.ownerLast4 ? `Ending in ${esc(view.ownerLast4)}` : 'Verified with Chert'}</dd></div><div><dt>Call voice</dt><dd>${view.voice === 'native' ? 'Native Kin voice' : 'Connector voice'}</dd></div></dl>
${view.voice === 'native' && !view.nativePreviewAvailable ? '<p class="hint">To preview your native voice, open the Chert calling panel in your Kindroid app and select Preview native voice. The sample uses Kindroid audio credits and does not add a message to your chat. Native call speech also uses your Kindroid audio credits.</p>' : '<div class="voice-preview"><label for="voice-sample">Preview the voice used on your calls</label><audio id="voice-sample" controls preload="none" src="/voice-preview"></audio></div>'}
${limits(view)}${messaging(view)}${preferences(view)}${outbound(view)}
<details><summary>Change call voice</summary>${form('/setup/voice', voicePicker(view) + submit('Save voice', false))}</details>
${disconnect()}`;
}

export function page(view: WebView, nonce: string, csrf: string, origin: string): string {
  let body: string;
  switch (view.step) {
    case 'signin':
      body = `<h1>Connect Chert</h1><p class="lead">Sign in or create an account, choose your project and line, and verify your phone with Chert.</p>${view.login && view.login.expiresAt > Date.now() ? `<code>${esc(view.login.code)}</code><div class="actions">${external(view.login.url, 'Continue with Chert')}</div><p class="hint">Return here after approving this connection. If you already have one eligible line, Chert can select it for you.</p>${form('/setup/poll', submit('I have connected Chert', false))}` : `<p class="hint">Your sign-in expired. Start again.</p>${form('/setup/start', submit('Connect Chert'))}`}`;
      break;
    case 'kin':
      body = `<h1>Connect your Kin</h1><p class="lead">Choose one Kin for this line. You will install and pair its calling app in Kindroid next.</p><p class="hint">A Kindroid subscription is required. Your Kindroid API key stays in Kindroid's own service-token field; do not enter it here.</p>${kinForm(view)}${limits(view)}`;
      break;
    case 'pair': body = pairing(view); break;
    case 'ready': body = ready(view); break;
    case 'disconnecting': body = '<h1>Disconnecting</h1><p class="lead">New work is blocked. We are ending active media and revoking the connection.</p><p class="hint" role="status">This page updates when cleanup finishes.</p>'; break;
    case 'disconnected': body = `<h1>Disconnected</h1><p class="lead">Your Kin no longer receives calls through this connection.</p><p class="hint">In Kindroid Apps, remove the calling app and its saved Chert and Kindroid service-token permissions. Conversations already saved in Kindroid remain there.</p>${form('/setup/start', submit('Set up again'))}`; break;
    default: body = `<h1>Connect your own Kin</h1><p class="lead">Text your existing Kindroid Kin from your iPhone. Choose a voice for FaceTime Audio, with the same Kin and conversation.</p><div class="box"><h2>Start with your verified iPhone</h2><p class="hint">Sign in, text the hello code to verify your phone, then pair your Kin. Calls from your Kin are a separate opt-in and start off.</p></div>${view.setupAvailable===false?'<p class="hint">Setup will open when the private phone test resumes.</p>':form('/setup/start', submit('Connect Chert'))}<p class="hint">Use an eligible existing line or a Chert trial line. Limits are shown before you call.</p>`;
  }
  const canonical = new URL('/', origin).href;
  const preview = new URL(PREVIEW.src, origin).href;
  const title = 'Call your Kindroid Kin with Chert';
  const description = 'Talk with your existing Kindroid Kin over FaceTime Audio on a Chert line. Connect your verified iPhone and choose whether your Kin may call you.';
  const alt = 'A glowing speech bubble on a blue, purple and peach background';
  const poll = view.step === 'signin' || (view.step === 'pair' && !view.paired) || view.step === 'disconnecting';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="csrf-token" content="${esc(csrf)}"><title>${title}</title>
<meta name="description" content="${description}"><link rel="canonical" href="${esc(canonical)}"><link rel="icon" type="image/png" href="${esc(PREVIEW.src)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Kindroid on Chert"><meta property="og:title" content="${title}"><meta property="og:description" content="${description}"><meta property="og:url" content="${esc(canonical)}"><meta property="og:image" content="${esc(preview)}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="${PREVIEW_SIZE.width}"><meta property="og:image:height" content="${PREVIEW_SIZE.height}"><meta property="og:image:alt" content="${alt}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${title}"><meta name="twitter:description" content="${description}"><meta name="twitter:image" content="${esc(preview)}"><meta name="twitter:image:alt" content="${alt}">
<script nonce="${esc(nonce)}">try{var t=localStorage.getItem('kindroid-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t;}catch{}</script><style nonce="${esc(nonce)}">${style}${extraStyle}${DEMO_STYLE}</style></head>
<body data-step="${view.step}" data-poll="${poll ? 'true' : 'false'}"><div class="frame"><header class="bar"><div class="brand"><img src="${esc(LOGO.src)}" width="1182" height="247" alt="Chert"><span>Kindroid</span></div><button class="theme" id="theme" type="button" aria-label="Switch color theme">◐</button></header><aside class="art" aria-hidden="true"><img src="${esc(PREVIEW.src)}" alt=""><div class="caption"><h2>Your Kin, on your phone.</h2><p>The conversation continues.</p></div></aside><main class="panel"><div class="content">${demoSection()}<details class="own-kin" id="your-kin" ${view.step!=='start'?'open':''}><summary>Connect your own Kin</summary>${STEP[view.step] ? `<p class="step">${STEP[view.step]}</p>` : ''}${view.projectName ? `<p class="hint">${esc(view.projectName)}</p>` : ''}${view.notice ? `<p class="notice" role="status">${esc(view.notice)}</p>` : ''}${body.replaceAll('<h1','<h2').replaceAll('</h1>','</h2>')}<p id="form-error" class="error" role="alert"></p><noscript><p class="notice">Enable JavaScript to connect and manage your Kin.</p></noscript></details></div><footer class="notes">Demo chats use Gary's shared test Kin. Your own Kin's connection is private to your verified phone, and its API key stays in Kindroid.</footer></main></div>
<script nonce="${esc(nonce)}">${SCRIPT}</script><script nonce="${esc(nonce)}">${DEMO_SCRIPT}</script><script nonce="${esc(nonce)}">${DEMO_PHONE_SCRIPT}</script></body></html>`;
}

const SCRIPT = `(() => {
const error = document.querySelector('#form-error');
const csrf = document.querySelector('meta[name="csrf-token"]').content;
let busy = false;
document.querySelector('#theme').addEventListener('click', () => {
  const current = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light');
  const next = current === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = next;
  try { localStorage.setItem('kindroid-theme', next); } catch {}
});
async function post(path, data) {
  const response = await fetch(path, { method:'POST', credentials:'same-origin', redirect:'error', headers:{'content-type':'application/json','x-csrf-token':csrf}, body:JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : 'This step could not finish. Try again.');
  return result;
}
document.querySelectorAll('form[action]').forEach(form => form.addEventListener('submit', async event => {
  event.preventDefault(); if (busy) return; busy = true; error.textContent = '';
  const controls = Array.from(form.querySelectorAll('button')); controls.forEach(button => { button.disabled = true; });
  const data = Object.fromEntries(new FormData(form));
  if (form.querySelector('input[name="enabled"]')) data.enabled = data.enabled === 'true';
  try { await post(form.getAttribute('action'), data); location.reload(); }
  catch (failure) { error.textContent = failure.message || 'This step could not finish. Try again.'; busy = false; controls.forEach(button => { button.disabled = false; }); }
}));
const copy = document.querySelector('#copy-token');
copy?.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(document.querySelector('#pair-token').value); copy.textContent = 'Copied'; }
  catch { error.textContent = 'Select and copy the pairing credential from its field.'; document.querySelector('#pair-token').select(); }
});
async function refresh() {
  if (busy || document.hidden || document.querySelector('input:focus,textarea:focus') || document.querySelector('#chat')?.childElementCount) { setTimeout(refresh, 5000); return; }
  try { if (document.body.dataset.step === 'signin') await post('/setup/poll', {}); location.reload(); }
  catch { error.textContent = 'Connection status could not refresh. Check again when you are ready.'; }
}
if (document.body.dataset.poll === 'true') setTimeout(refresh, 5000);
})();`;
