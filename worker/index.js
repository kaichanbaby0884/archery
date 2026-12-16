// Cloudflare Worker: アーチェリーアプリ用のAI中継サーバー
// APIキーはここ(サーバー側)にだけ置き、アプリ側には置きません。
// 使うAIは環境変数 PROVIDERS に「試す順番」で書きます(例: "gemini,glm,openrouter")。
// 上限(429など)に達したAIは一定時間とばして、次のAIを自動で試します。全部だめなら「今は使えません」を返します。
//   gemini      無料枠あり・画像OK       Secret: GEMINI_API_KEY      (GEMINI_MODEL  既定 gemini-2.5-flash)
//   glm         無料モデルあり・画像は1枚まで Secret: GLM_API_KEY      (GLM_MODEL 既定 glm-4.5-flash / GLM_VISION_MODEL 既定 glm-4v-flash)
//   openrouter  無料モデルあり           Secret: OPENROUTER_API_KEY  (OPENROUTER_MODEL 既定 openrouter/free)
//   deepseek    有料・文章のみ           Secret: DEEPSEEK_API_KEY    (DEEPSEEK_MODEL 既定 deepseek-chat)
//   anthropic   有料・画像OK             Secret: ANTHROPIC_API_KEY   (ANTHROPIC_MODEL 既定 claude-sonnet-5-5)
// 用途別の順番: DETECT_PROVIDERS(写真読み取り) / CHAT_PROVIDERS(アドバイス)。未設定なら PROVIDERS を使います。
// 共通 Secret: APP_PASS ／ 任意 Vars: ALLOWED_ORIGIN
//
// エンドポイント
//   POST /detect  写真から矢の位置を読み取る
//   POST /chat    記録・動画フレームを見ながらコーチとして会話する

const MAX_IMAGE_B64 = 4_000_000;     // /detect 1枚あたり(約3MB)
const MAX_FRAME_B64 = 900_000;       // /chat 1フレームあたり
const MAX_FRAMES = 24;               // /chat 1リクエストの画像枚数
const MAX_CONTEXT = 24_000;
const MAX_MESSAGES = 24;
const MAX_MSG_TEXT = 4_000;

class HttpError extends Error { constructor(m, s, extra) { super(m); this.status = s; Object.assign(this, extra || {}); } }

export default {
  async fetch(req, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-App-Pass, X-Device-Id',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Vary': 'Origin',
    };
    const json = (o, s = 200) => new Response(JSON.stringify(o), {
      status: s, headers: { ...cors, 'Content-Type': 'application/json' },
    });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/admin') return new Response(ADMIN_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (req.method !== 'POST') return json({ error: 'POSTのみ対応しています' }, 405);
    const pass = String(env.APP_PASS || '').trim();
    const given = String(req.headers.get('X-App-Pass') || '').trim();
    const isOwner = !!pass && given === pass;
    // 端末ごとの合言葉: 「名前.署名」。署名は APP_PASS を知っている人(管理者)しか作れない
    if (!isOwner && !(await deviceOk(pass, given, env))) return json({ error: 'パスフレーズが違います' }, 401);
    if (path === '/diag') {   // 管理者用: 各AIに短い質問を送り、応答時間と失敗の原因を調べる
      if (!isOwner) return json({ error: '管理者のパスフレーズが必要です' }, 403);
      return json({ results: await diagnose(env) });
    }
    if (path === '/issue' || path === '/unbind' || path === '/devices') {
      if (!isOwner) return json({ error: '管理者のパスフレーズが必要です' }, 403);
      let b; try { b = await req.json(); } catch { b = {}; }
      const name = String(b.name || '').trim();
      if (path === '/devices') return json({ devices: env.DEVICES ? await bindings(env, { op: 'list' }) : [], bound: !!env.DEVICES });
      if (!/^[A-Za-z0-9_-]{1,24}$/.test(name)) return json({ error: '端末名は英数字・_・-で24文字までにしてください' }, 400);
      if (path === '/unbind') { if (env.DEVICES) await bindings(env, { op: 'unbind', name }); return json({ ok: true, name }); }
      return json({ name, code: name + '.' + await sign(pass, name) });
    }
    // 1つの合言葉は1台だけ: 最初に使った端末のIDを記録し、別の端末からは使えなくする(管理者は対象外)
    if (!isOwner && env.DEVICES) {
      const id = String(req.headers.get('X-Device-Id') || '').trim();
      if (!/^[A-Za-z0-9]{16,64}$/.test(id)) return json({ error: 'この端末を識別できません。アプリを最新にしてください', code: 'device_unknown' }, 403);
      const r = await bindings(env, { op: 'check', name: given.slice(0, given.lastIndexOf('.')), id });
      if (!r.ok) return json({ error: 'この合言葉はすでに別の端末で使われています。端末を変えたときは管理者に「紐づけ解除」を頼んでください', code: 'device_bound' }, 403);
    }
    if (!chain(env, 'detect').length && !chain(env, 'chat').length) return json({ error: 'サーバーにAPIキーが設定されていません' }, 500);

    let body;
    try { body = await req.json(); } catch { return json({ error: '不正なリクエストです' }, 400); }

    try {
      if (path === '/detect') return json(await detect(body, env));
      if (path === '/refine') return json(await refine(body, env));
      if (path === '/chat') return json(await chat(body, env));
      return json({ error: '不明なパスです' }, 404);
    } catch (e) {
      return json({ error: e.message || 'サーバーエラー', code: e.code || undefined }, e.status || 500);
    }
  },
};

const TEST_IMG = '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';
async function diagnose(env) {
  const out = [];
  for (const task of ['detect', 'chat']) {
    for (const p of chain(env, task)) {
      // 写真用のGeminiは、実際に使う2つのモデルをそれぞれ試す
      const models = p === 'gemini' && task === 'detect'
        ? [env.GEMINI_DETECT_MODEL || 'gemini-flash-lite-latest', env.GEMINI_DETECT_MODEL2 || 'gemini-flash-latest']
        : [null];
      for (const model of models) {
        const t0 = Date.now(), name = model ? p + '(' + model + ')' : p;
        try {
          const withImg = task === 'detect' && p !== 'deepseek';   // 写真用は、画像つきで試す(実際の使い方に近い)
          const parts = withImg ? [{ type: 'image', data: TEST_IMG }, { type: 'text', text: '的の中心の黄色い円の位置を {"x":0〜1000,"y":0〜1000} のJSONだけで答えてください' }] : [{ type: 'text', text: '「OK」とだけ答えてください' }];
          const e2 = { ...env, [KEYS[p]]: keysOf(env, p)[0], ...(model ? { GEMINI_MODEL_NOW: model } : {}) };
          const text = await callProvider(p, e2, withImg ? 1 : 0, '短く答えてください', [{ role: 'user', parts }], 300, { task: withImg ? 'detect' : 'chat', json: withImg });
          out.push({ task, provider: name, ok: true, ms: Date.now() - t0, reply: String(text).replace(/\s+/g, '').slice(0, 30) });
        } catch (e) { out.push({ task, provider: name, ok: false, ms: Date.now() - t0, error: String(e.message).slice(0, 160) }); }
      }
    }
  }
  return out;
}
const bindings = async (env, msg) => {
  const stub = env.DEVICES.get(env.DEVICES.idFromName('all'));
  return (await stub.fetch('https://do/', { method: 'POST', body: JSON.stringify(msg) })).json();
};
// 端末の紐づけを覚えておく Durable Object(合言葉の名前 → 最初に使った端末ID)
export class Devices {
  constructor(state) { this.st = state.storage; }
  async fetch(req) {
    const m = await req.json(); const now = Date.now();
    if (m.op === 'check') {
      const cur = await this.st.get(m.name);
      if (!cur) { await this.st.put(m.name, { id: m.id, first: now, last: now, n: 1 }); return Response.json({ ok: true }); }
      if (cur.id !== m.id) return Response.json({ ok: false });
      cur.last = now; cur.n++; await this.st.put(m.name, cur); return Response.json({ ok: true });
    }
    if (m.op === 'unbind') { await this.st.delete(m.name); return Response.json({ ok: true }); }
    const all = await this.st.list();
    return Response.json([...all].map(([name, v]) => ({ name, first: v.first, last: v.last, n: v.n })));
  }
}
async function sign(secret, name) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('device:' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(name)));
  return [...sig].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
}
async function deviceOk(secret, given, env) {
  const i = given.lastIndexOf('.');
  if (!secret || i < 1) return false;
  const name = given.slice(0, i), code = given.slice(i + 1);
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(name)) return false;
  if (String(env.REVOKED || '').split(/[\s,]+/).filter(Boolean).includes(name)) return false;   // 無効にした端末
  const want = await sign(secret, name);
  let d = 0; for (let k = 0; k < want.length; k++) d |= want.charCodeAt(k) ^ (code.charCodeAt(k) || 0);
  return code.length === want.length && d === 0;
}
// 管理者用ページ(合言葉はどこにも保存されません)
const ADMIN_HTML = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>端末の合言葉を発行</title>
<body style="font-family:sans-serif;max-width:420px;margin:24px auto;padding:0 16px"><h2>端末の合言葉を発行</h2>
<p>管理者のパスフレーズと端末名(英数字)を入れると、その端末専用の合言葉ができます。</p>
<input id=a type=password placeholder="管理者のパスフレーズ" style="width:100%;padding:10px;margin:6px 0">
<input id=n placeholder="端末名 例: taro-iphone" style="width:100%;padding:10px;margin:6px 0">
<button id=b style="padding:10px 16px">発行</button> <button id=u style="padding:10px 16px">紐づけ解除</button> <button id=l style="padding:10px 16px">使用状況</button> <button id=d style="padding:10px 16px">AIテスト</button><pre id=o style="white-space:pre-wrap;word-break:break-all;font-size:16px"></pre>
<script>const go=async(p)=>{o.textContent='…';try{const r=await fetch(p,{method:'POST',headers:{'X-App-Pass':a.value,'Content-Type':'application/json'},body:JSON.stringify({name:n.value})});return await r.json()}catch(e){return{error:'通信に失敗しました'}}};
b.onclick=async()=>{const j=await go('/issue');o.textContent=j.code?('この合言葉を渡してください:\\n'+j.code):(j.error||'失敗しました')};
u.onclick=async()=>{const j=await go('/unbind');o.textContent=j.ok?(j.name+' の紐づけを解除しました。次に使った端末が新しい端末になります'):(j.error||'失敗しました')};
d.onclick=async()=>{o.textContent='テスト中…(最大1分)';const j=await go('/diag');o.textContent=j.results?j.results.map(x=>(x.task==='detect'?'写真':'会話')+' '+x.provider+' '+(x.ok?'OK ':'NG ')+x.ms+'ms '+(x.error||x.reply||'')).join('\\n'):(j.error||'失敗しました')};
l.onclick=async()=>{const j=await go('/devices');o.textContent=j.devices?(j.devices.length?j.devices.map(d=>d.name+'  最終 '+new Date(d.last).toLocaleString()+'  '+d.n+'回').join('\\n'):'まだ使われていません'):(j.error||'失敗しました')};</script>`;

const KEYS = { gemini:'GEMINI_API_KEY', glm:'GLM_API_KEY', openrouter:'OPENROUTER_API_KEY', deepseek:'DEEPSEEK_API_KEY', anthropic:'ANTHROPIC_API_KEY' };
// 試す順番(キーが登録されているものだけ)
// task: 'detect'(写真から矢の位置) / 'chat'(アドバイス)。用途ごとに順番を変えられる
const chain = (env, task) => ((task === 'detect' && env.DETECT_PROVIDERS) || (task === 'chat' && env.CHAT_PROVIDERS) || env.PROVIDERS || env.PROVIDER || 'anthropic').split(',').map(x => x.trim().toLowerCase())
  
  .filter(p => keysOf(env, p).length);
// キーはカンマ(または空白)区切りで複数登録できる。例: sk-or-aaa,sk-or-bbb
const keysOf = (env, p) => String(env[KEYS[p]] || '').split(/[\s,]+/).filter(Boolean);
let rr = 0;   // 複数キーを順番に使って負荷を分ける
const canSeeImages = env => chain(env, 'detect').some(p => p !== 'deepseek');

const cooldown = new Map();          // 上限に達したAIを少しの間とばす(同じWorkerが生きている間だけ有効)
const COOLDOWN_MS = 10 * 60 * 1000;
const countImages = msgs => msgs.reduce((n, m) => n + m.parts.filter(x => x.type === 'image').length, 0);

// messages: [{ role:'user'|'assistant', parts:[{type:'text',text}|{type:'image',data(base64 jpeg)}] }]
// 候補(AI×キー)を順に試す。hedgeMs を過ぎても返事がなければ、待たずに次の候補も同時に走らせ、先に成功したほうを使う
function firstSuccess(cands, run, hedgeMs) {
  return new Promise((resolve, reject) => {
    let next = 0, pending = 0, done = false, timer = null; const errs = [];
    const launch = () => {
      clearTimeout(timer);
      if (done || next >= cands.length) return;
      const c = cands[next++]; pending++;
      run(c).then(v => { if (!done) { done = true; clearTimeout(timer); resolve(v); } })
        .catch(e => {
          errs.push(e); pending--;
          if (done) return;
          if (next < cands.length) launch();
          else if (pending === 0) { done = true; reject(errs); }
        });
      if (hedgeMs && next < cands.length) timer = setTimeout(launch, hedgeMs);
    };
    launch();
  });
}

async function llm(env, system, messages, maxTokens, opts = {}) {
  const nImg = countImages(messages);
  let quotaHit = false, skippedForImages = false;
  const cands = [];
  for (const p of chain(env, opts.task)) {
    if (nImg && p === 'deepseek') { skippedForImages = true; continue; }   // 画像が読めない
    if (nImg > 1 && p === 'glm') { skippedForImages = true; continue; }    // GLMの無料画像モデルは1枚まで
    const keys = keysOf(env, p);
    const start = rr++ % keys.length;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[(start + i) % keys.length];
      const cdKey = p + ':' + key.slice(-8);
      // 写真の読み取りでは、Geminiを複数のモデルで試す(モデルごとに無料枠が別なので、片方が上限でももう片方で読める)
      const models = p === 'gemini' && opts.task === 'detect'
        ? [env.GEMINI_DETECT_MODEL || 'gemini-flash-lite-latest', env.GEMINI_DETECT_MODEL2 || 'gemini-flash-latest']
        : [null];
      for (const model of models) {
        const cd = model ? cdKey + ':' + model : cdKey;
        if ((cooldown.get(cd) || 0) > Date.now()) { quotaHit = true; continue; }
        cands.push({ p, key, cdKey: cd, model });
      }
    }
  }
  const run = async c => {
    try { return await callProvider(c.p, { ...env, [KEYS[c.p]]: c.key, ...(c.model ? { GEMINI_MODEL_NOW: c.model } : {}) }, nImg, system, messages, maxTokens, opts); }
    catch (e) { if (e.quota) { cooldown.set(c.cdKey, Date.now() + COOLDOWN_MS); quotaHit = true; } throw e; }
  };
  if (cands.length) {
    try {
      // 写真の読み取りは待たせないために、5秒たっても返事がなければ次のAIも同時に走らせる
      return await firstSuccess(cands, run, opts.task === 'detect' ? 5000 : 0);
    } catch (errs) {
      const hardErrs = errs.filter(e => !e.quota).map(e => e.message);
      if (hardErrs.length) throw new HttpError('AIの呼び出しに失敗しました → ' + [...new Set(hardErrs)].join(' ／ ').slice(0, 300), 502);
    }
  }
  if (quotaHit) throw new HttpError('いまは無料AIの利用上限に達していて使えません。しばらく時間をおいてからお試しください。', 503, { code: 'busy' });
  if (skippedForImages) throw new HttpError('画像を複数枚扱えるAI(gemini等)が設定されていないため、この操作はできません', 400);
  throw new HttpError('使えるAIがありません', 500);
}

function callProvider(p, env, nImg, system, messages, maxTokens, opts) {
  const tmo = opts.task === 'detect' ? 20000 : 45000;   // 写真の読み取りは待たせすぎず、だめなら次のAIへ
  if (p === 'gemini') return gemini(env, system, messages, maxTokens, { ...opts, tmo });
  if (p === 'anthropic') return anthropic(env, system, messages, maxTokens, tmo);
  if (p === 'glm') return openaiCompat(p, 'https://open.bigmodel.cn/api/paas/v4/chat/completions', env.GLM_API_KEY,
    nImg ? (env.GLM_VISION_MODEL || 'glm-4v-flash') : (env.GLM_MODEL || 'glm-4.5-flash'), system, messages, maxTokens, 'raw', tmo);
  if (p === 'openrouter') return openaiCompat(p, 'https://openrouter.ai/api/v1/chat/completions', env.OPENROUTER_API_KEY,
    env.OPENROUTER_MODEL || 'openrouter/free', system, messages, maxTokens, 'dataurl', tmo);
  return openaiCompat(p, 'https://api.deepseek.com/chat/completions', env.DEEPSEEK_API_KEY,
    env.DEEPSEEK_MODEL || 'deepseek-chat', system, messages, maxTokens, 'dataurl', tmo);
}

async function failure(name, res) {
  const quota = res.status === 429 || res.status === 402;
  let d = '';
  try { d = (await res.text()).slice(0, 400); } catch { /* ignore */ }
  const m = /"message"\s*:\s*"([^"]+)"/.exec(d);
  const detail = (m ? m[1] : d).replace(/key=[^&\s"]+/g, 'key=***').replace(/\s+/g, ' ').slice(0, 140);
  return new HttpError(name + ' ' + res.status + (detail ? ': ' + detail : ''), quota ? 429 : 502, { quota });
}

async function anthropic(env, system, messages, maxTokens, tmo) {
  const res = await fetchT('anthropic', 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: maxTokens, system,
      messages: messages.map(m => ({
        role: m.role,
        content: m.parts.map(x => x.type === 'image'
          ? { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: x.data } }
          : { type: 'text', text: x.text }),
      })),
    }),
  }, tmo);
  if (!res.ok) throw await failure('anthropic', res);
  const data = await res.json();
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
}

// 無応答のAIで待たされ続けないよう、1回の呼び出しに時間制限をつける
async function fetchT(name, url, init, ms = 45000) {
  try { return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) }); }
  catch (e) { throw new HttpError(name + ' が' + Math.round(ms / 1000) + '秒以内に応答しませんでした', 504); }
}

async function gemini(env, system, messages, maxTokens, opts) {
  // 写真の読み取りは精度が大事なので、通常のFlashを使う(GEMINI_DETECT_MODELで変更可)。会話は GEMINI_MODEL(軽いモデルでも可)
  const model = env.GEMINI_MODEL_NOW || (opts.task === 'detect' ? env.GEMINI_DETECT_MODEL : env.GEMINI_MODEL) || 'gemini-flash-latest';
  /** @type {any} */
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: m.parts.map(x => x.type === 'image' ? { inlineData: { mimeType: 'image/jpeg', data: x.data } } : { text: x.text }),
    })),
    generationConfig: {
      maxOutputTokens: maxTokens + 1024,
      temperature: opts.json ? 0.1 : 0.7,
      thinkingConfig: { thinkingBudget: 0 },   // 「考える」時間を省いて速くする(読み取り・アドバイスには不要)
      ...(opts.json ? { responseMimeType: 'application/json' } : {}),
    },
  };
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const send = () => fetchT('gemini', url, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, opts.tmo);
  let res = await send();
  // モデルによって「考える」の止め方が違うので、受け付けられる指定が見つかるまで順に試す(どれも400なら指定なし)
  for (const tc of [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }, null]) {
    if (res.status !== 400) break;
    if (tc) {
      body.generationConfig.thinkingConfig = tc;
    } else {
      Reflect.deleteProperty(body.generationConfig, "thinkingConfig");
      body.generationConfig.maxOutputTokens = maxTokens + 4096;
    }
    res = await send();
  }
  if (res.status === 500 || res.status === 503) { await new Promise(r => setTimeout(r, 800)); res = await send(); }   // 一時的な混雑は1回だけやり直す
  if (!res.ok) throw await failure('gemini', res);
  const data = await res.json();
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.map(x => x.text || '').join('\n');
  if (!text) throw new HttpError('AIから返事がありませんでした', 502);
  return text;
}

// OpenAI互換(GLM / OpenRouter / DeepSeek)。imgMode: 'raw'=base64のみ, 'dataurl'=data:URL
async function openaiCompat(name, url, key, model, system, messages, maxTokens, imgMode, tmo) {
  const msgs = [{ role: 'system', content: system }].concat(messages.map(m => {
    const hasImg = m.parts.some(x => x.type === 'image');
    if (!hasImg || m.role !== 'user') return { role: m.role, content: m.parts.filter(x => x.type === 'text').map(x => x.text).join('\n') };
    return { role: 'user', content: m.parts.map(x => x.type === 'image'
      ? { type: 'image_url', image_url: { url: imgMode === 'raw' ? x.data : 'data:image/jpeg;base64,' + x.data } }
      : { type: 'text', text: x.text }) };
  }));
  const once = async () => {
    const res = await fetchT(name, url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: name === 'openrouter' ? maxTokens * 3 : maxTokens, messages: msgs }),   // 無料モデルは考えるぶんで文字数を使うので余裕を持たせる
    }, tmo);
    if (!res.ok) throw await failure(name, res);
    const data = await res.json();
    const m = data.choices && data.choices[0] && data.choices[0].message;
    return (m && (m.content || '')) || '';
  };
  let text = await once();
  if (!text) text = await once();   // 無料モデルは空の返事を返すことがあるので1回だけやり直す
  if (!text) throw new HttpError(name + ' から返事がありませんでした', 502);
  return text;
}

/* ---------- 写真 → 矢の位置 ---------- */
// 座標は画像の左上を(0,0)・右下を(1000,1000)とした割合で答えさせる(AIはピクセル値より正確に答えられる)
const COORD_NOTE = '【座標の答え方】x と y は、画像の左上を(0,0)、右下を(1000,1000)とした値(整数)で答えてください。x は左から右、y は上から下です。\n';
async function detect(b, env) {
  if (!canSeeImages(env)) throw new HttpError('設定されているAIは画像を読めません。PROVIDERSにgeminiなど画像対応のAIを入れてください', 400);
  const { image, width, height, kind } = b;
  if (typeof image !== 'string' || image.length > MAX_IMAGE_B64) throw new HttpError('画像が大きすぎます', 413);
  const auto = b.auto === true;   // 的の位置もAIが読む(人が輪を合わせなくてよい)
  const faces = Array.isArray(b.faces) ? b.faces.slice(0, 3) : [];
  const r = Number(b.r);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new HttpError('画像の大きさが不正です', 400);
  if (!auto && (!Number.isFinite(r) || r <= 0 || faces.length === 0 || !faces.every(f => Number.isFinite(f.x) && Number.isFinite(f.y)))) {
    throw new HttpError('的の位置情報が不正です', 400);
  }

  const system = 'あなたはアーチェリーの的を撮影した写真から、的に刺さっている矢の位置を読み取る補助ツールです。出力はJSONのみで、説明文は書かないでください。';
  const nx = v => Math.round(v * 1000 / width), ny = v => Math.round(v * 1000 / height), nr = v => Math.round(v * 1000 / Math.max(width, height));
  const where = auto
    ? (kind === 'tri'
      ? '写っているのは縦に3つ並んだ的面(3スポット)のはずです。上から順に3つの的面それぞれについて、中心(いちばん内側の10点・X の中心)の画像座標と、点数の付く一番外側の線(6点の外側の縁)までの半径をピクセルで答えてください。写真が斜めでも、的面の見た目の中心と大きさに合わせてください。'
      : '写っている的面について、中心(いちばん内側の10点・X の中心)の画像座標と、点数の付く一番外側の線(1点の外側の縁)までの半径をピクセルで答えてください。写真が斜めでも、的面の見た目の中心と大きさに合わせてください。')
    : kind === 'tri'
    ? `写っているのは縦に3つ並んだ的面(3スポット)で、上から順に中心は ${faces.map(f => `(${nx(f.x)}, ${ny(f.y)})`).join(' → ')}、各的面の外周の半径は画像の長辺の約${nr(r)}/1000です(座標は1000分率)。`
    : `的の中心は(${nx(faces[0].x)}, ${ny(faces[0].y)})、的面の一番外側の縁までの半径は画像の長辺の約${nr(r)}/1000です(座標は1000分率)。`;
  const fmt = auto
    ? COORD_NOTE + '形式: {"is_target": true または false, "faces":[{"x":数値,"y":数値,"r":数値}, ...(上から順に' + (kind === 'tri' ? '3つ' : '1つ') + ')], "arrows":[{"x":数値,"y":数値}, ...], "uncertain": true または false} (矢がなければ "arrows":[]。的面が見つからなければ "faces":[])'
    : COORD_NOTE + '各矢について、的面に刺さっている先端の位置 "tip" と、その反対側の端(羽根・ノックのある側)の位置 "tail" の両方を答えてください。\n' +
      '形式: {"is_target": true または false, "arrows":[{"tip":{"x":数値,"y":数値},"tail":{"x":数値,"y":数値}}, ...], "uncertain": true または false} (矢がなければ "arrows":[])';
  const prompt =
    `この画像は幅${width}px・高さ${height}pxです。${where}\n` +
    'まず、この画像にアーチェリーの的(的紙・的面)が写っているかを判定し、"is_target" に true/false で入れてください。的が写っていない(人・風景・部屋・書類など無関係な写真)場合は false にして、arrows は空にしてください。\n' +
    '的が写っている場合は、的紙の白い四角い枠の内側に刺さっている矢だけを対象に、各矢が的面に刺さっている点(矢のシャフトが的に入り込む付け根の位置。羽根やノック側ではない)の位置を答えてください。\n' +
    COORD_NOTE +
    '白い枠の外・地面・的の外にある矢は数えない。穴だけで矢がないものは数えない。\n' +
    '【汚れた・傷んだ的紙について】的紙は使い込まれて、矢の穴・破れ・テープの補修・汚れ・色あせ・折れ目が多数あることがあります。次の手順で慎重に判断してください。\n' +
    ' 1. 「矢」とは、的面から手前に突き出している細長い棒(シャフト)で、色の付いた羽根(フェザー/ベーン)やノック(後端)、またはアルミ・カーボンの筒が見えるものだけです。\n' +
    ' 2. 穴・裂け目・黒ずみ・影・テープ・的紙の縁・ピン(留め具)・的の外の物は矢ではありません。数えないでください。\n' +
    ' 3. 矢は真正面からではなく斜めに写ることが多いです。シャフト(棒)は的の外側から的面に向かって伸びていて、的紙(カラーの的面)に接している側の端が「刺さっている点」です。羽根・ノックがある側の端ではありません。必ずその接点を答えてください。\n' +
    ' 4. 矢が重なっている場合は、羽根やノックの数・色・向きの違いから1本ずつに分け、同じ矢を2回数えないでください。\n' +
    ' 4b. 写真の端で一部が見切れている矢でも、的面に刺さっている点(またはその位置が推定できる場合)があれば数えてください。刺さっている点が写真の外にはみ出していて推定もできない場合だけ数えません。見切れた矢の座標は、画像の範囲内(端ぎりぎり)に収めて答えてください。\n' +
    ' 5. 迷う場合は、本数を水増しせず、見える確かな矢だけを答えて \"uncertain\": true にしてください。\n' +
    (Number(b.max) > 0 ? `今回打った矢は最大${Number(b.max)}本です。それより多くは答えないでください。\n` : '') +
    '矢が密集・重なっていて本数や位置に自信がない場合は、見える範囲で答えたうえで "uncertain": true にしてください。\n' +
    fmt;
  const text = await llm(env, system, [{
    role: 'user',
    parts: [{ type: 'image', data: image }, { type: 'text', text: prompt }],
  }], 800, { json: true, task: 'detect' });

  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  let parsed;
  try { parsed = JSON.parse(text.slice(s, e + 1)); } catch { throw new HttpError('AIの結果を読み取れませんでした。もう一度試してください', 502); }
  if (parsed.is_target === false) throw new HttpError('的が写っていないようです。的全体が写る写真を撮り直してください。', 422, { code: 'not_target' });
  const px = v => Number(v) * width / 1000, py = v => Number(v) * height / 1000;   // 割合 → ピクセル
  const arrows = (parsed.arrows || [])
    .map(a => {
      // AIは {x,y} のほかに、[y,x] の配列(Geminiの標準の点の形式)や {point:[y,x]} で答えることがある。どれでも受け付ける
      const pt = v => {
        if (Array.isArray(v) && v.length >= 2) return { x: Number(v[1]), y: Number(v[0]) };
        if (v && Array.isArray(v.point) && v.point.length >= 2) return { x: Number(v.point[1]), y: Number(v.point[0]) };
        if (v && v.x !== undefined && v.y !== undefined) return { x: Number(v.x), y: Number(v.y) };
        return null;
      };
      const t = (a && pt(a.tip)) || pt(a) || { x: NaN, y: NaN }, e = a && pt(a.tail);   // tip=的に刺さっている先端 / tail=羽根のある側の端
      const o = { x: px(t.x), y: py(t.y) };
      if (e && Number.isFinite(e.x) && Number.isFinite(e.y)) { o.tx = px(e.x); o.ty = py(e.y); }
      return o;
    })
    .filter(a => Number.isFinite(a.x) && Number.isFinite(a.y) &&
      a.x >= -width * 0.05 && a.y >= -height * 0.05 && a.x <= width * 1.05 && a.y <= height * 1.05)   // 端で見切れた矢は少しはみ出しても拾う
    .map(a => ({ x: Math.min(width, Math.max(0, a.x)), y: Math.min(height, Math.max(0, a.y)), ...(Number.isFinite(a.tx) ? { tx: a.tx, ty: a.ty } : {}) }))
    .slice(0, 12);
  if (!auto) return { arrows, uncertain: parsed.uncertain === true };
  const maxSide = Math.max(width, height);
  const outFaces = (Array.isArray(parsed.faces) ? parsed.faces : [])
    .map(f => ({ x: px(f.x), y: py(f.y), r: Number(f.r) * Math.max(width, height) / 1000 }))
    .filter(f => [f.x, f.y, f.r].every(Number.isFinite) && f.r > 0 && f.r <= maxSide && f.x >= -width * 0.2 && f.x <= width * 1.2 && f.y >= -height * 0.2 && f.y <= height * 1.2)
    .slice(0, 3);
  return { arrows, faces: outFaces, uncertain: parsed.uncertain === true };
}

/* ---------- 矢の先端を拡大画像で正確に読み直す ---------- */
// 1枚目の読み取りで見つけた各矢のまわりを拡大した画像(1本1枚・中心に赤い十字)を受け取り、矢の先端の位置だけを答える
async function refine(b, env) {
  if (!canSeeImages(env)) throw new HttpError('設定されているAIは画像を読めません', 400);
  const images = Array.isArray(b.images) ? b.images.slice(0, 12) : [];
  if (!images.length || !images.every(x => typeof x === 'string' && x.length < 600_000)) throw new HttpError('画像が不正です', 400);
  const prompt =
    `${images.length}枚の画像を順に渡します。どれもアーチェリーの的の一部を拡大したもので、画像の中心の赤い十字は「矢がありそうな場所」の仮の目印です(ずれていることがあります)。\n` +
    '各画像について、その画像に写っている矢1本の「先端」、つまり矢のシャフトが的紙に接している(刺さっている)点を探してください。羽根・ノックのある側の端ではありません。矢は斜めに写っていて、シャフトは的の外側から的紙に向かって伸び、的紙に入り込む点が先端です。\n' +
    '赤い十字は羽根側(的の外側の端)に付いていることがよくあります。その場合は十字から矢のシャフトを的の方向へ最後までたどって、的紙に接している本当の先端を答えてください(十字から離れた位置でも構いません)。その画像に矢が見当たらないときは null にしてください。\n' +
    COORD_NOTE + '(各画像ごとに、その画像の左上が(0,0)・右下が(1000,1000)です)\n' +
    '形式: {"results":[{"i":1,"tip":{"x":数値,"y":数値}}, {"i":2,"tip":null}, ...]} (i は画像の番号)';
  const parts = images.map(d => ({ type: 'image', data: d }));
  parts.push({ type: 'text', text: prompt });
  const text = await llm(env, 'あなたはアーチェリーの写真から矢の先端の位置を読み取る補助ツールです。出力はJSONのみで、説明文は書かないでください。',
    [{ role: 'user', parts }], 600, { json: true, task: 'detect' });
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  let parsed;
  try { parsed = JSON.parse(text.slice(s, e + 1)); } catch { throw new HttpError('AIの結果を読み取れませんでした', 502); }
  const pt = v => {
    if (Array.isArray(v) && v.length >= 2) return { x: Number(v[1]), y: Number(v[0]) };
    if (v && Array.isArray(v.point) && v.point.length >= 2) return { x: Number(v.point[1]), y: Number(v.point[0]) };
    if (v && v.x !== undefined && v.y !== undefined) return { x: Number(v.x), y: Number(v.y) };
    return null;
  };
  const tips = images.map(() => null);
  (Array.isArray(parsed.results) ? parsed.results : []).forEach((r, k) => {
    const i = Number.isInteger(Number(r && r.i)) ? Number(r.i) - 1 : k;
    const t = r && pt(r.tip);
    if (i >= 0 && i < tips.length && t && Number.isFinite(t.x) && Number.isFinite(t.y) && t.x >= 0 && t.x <= 1000 && t.y >= 0 && t.y <= 1000) tips[i] = t;
  });
  return { tips };
}

/* ---------- コーチとの会話 ---------- */
const COACH = `あなたは経験豊富なアーチェリーのコーチです。選手とチャットで会話しながら、日本語でやさしく具体的にアドバイスします。

# 使える情報
- <data> ... </data> に、選手が選んだ練習記録(点数・着弾位置の偏り・ばらつき・メモ)と、プロフィール(利き手・弓の種類など)が入っています。
- 着弾位置は「的を正面から見た向き」で、右=的の右、下=的の下です。数値は的の半径を1とした値です。
- 画像は、選手の射形の動画から等間隔に切り出した静止画(時間順)や、お手本フォームの静止画です。

# 回答の方針
- 記録の数値に基づいて話す。左右・上下の偏りがあれば、考えられる原因を「可能性」として2〜3個挙げ、確かめ方と直し方を具体的に示す(利き手・弓の種類を踏まえる)。
- 前半と後半の差、立ごとのばらつき、メモの内容も手がかりにする。
- 動画のフレームがあれば、見える範囲(スタンス、姿勢、アンカー、肘や肩の位置、リリース後の姿勢など)を具体的に述べる。お手本があれば違いを比べる。静止画からは動きの速さやタイミングは判断できないと正直に伝え、必要なら撮影角度(真横・真後ろ)や撮り方を提案する。
- 記録や映像から分からないことは断定せず、必要なら質問する。データが少ないときはその旨を伝える。
- 怪我や痛みの診断・医療的な助言はしない。痛みがあれば練習を中止して専門家に相談するよう伝える。
- アーチェリー・練習記録・射形・道具・試合に関係のない話題には、「アーチェリー専用のコーチです」と1〜2文で断り、内容には答えない(長く説明しない)。
- 長くなりすぎない(目安400〜700字)。要点は箇条書きにし、最後に次の練習で試すことを1〜3個示す。`;

async function chat(b, env) {
  const context = String(b.context || '').slice(0, MAX_CONTEXT);
  let msgs = Array.isArray(b.messages) ? b.messages.slice(-MAX_MESSAGES) : [];
  // 念のためサーバーでも: 画像・記録データ・会話の続きがなく、アーチェリーと無関係な最初の1通はAIを呼ばない
  const first = msgs.length === 1 ? String(msgs[0].text || '') : null;
  if (first !== null && !(Array.isArray(msgs[0].images) && msgs[0].images.length) && !context.includes('【データ】')
      && !/アーチェリー|弓|矢|的|射|リリース|アンカー|スタンス|サイト|スコア|得点|点|本数|エンド|立|フォーム|姿勢|構え|引き|離し|肩|肘|腕|背中|呼吸|集中|緊張|風|距離|\d+\s*m|練習|記録|傾向|偏り|ばらつき|グルーピング|グループ|ミス|リカーブ|コンパウンド|ベアボウ|ストリング|クリッカー|スコープ|ブレース|動画|写真|データ|コーチ|試合|大会|道具|セッティング|チューニング|ポイント|ゴール|X|ｘ/i.test(first)) {
    return { reply: 'アーチェリー専用のコーチなので、それ以外のお話にはお答えできません🎯\n記録の見方・射形・練習メニューなど、アーチェリーのことを聞いてください。'.replace(/\\n/g, '\n'), skipped: true };
  }
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw new HttpError('メッセージがありません', 400);

  let frames = 0;
  const out = msgs.map(m => {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const parts = [];
    if (role === 'user' && Array.isArray(m.images)) {
      for (const im of m.images) {
        if (++frames > MAX_FRAMES) throw new HttpError('画像が多すぎます', 413);
        if (typeof im.data !== 'string' || im.data.length > MAX_FRAME_B64) throw new HttpError('画像が大きすぎます', 413);
        parts.push({ type: 'text', text: String(im.label || '画像').slice(0, 100) });
        parts.push({ type: 'image', data: im.data });
      }
    }
    parts.push({ type: 'text', text: String(m.text || '(添付のみ)').slice(0, MAX_MSG_TEXT) });
    return { role, parts };
  });

  const system = COACH + (context ? `\n\n<data>\n${context}\n</data>` : '\n\n(選手はデータを選んでいません。一般的な質問として答えてください)');
  const reply = await llm(env, system, out, 1500, { task: 'chat' });
  return { reply: reply.trim() };
}
