// Cloudflare Worker: アーチェリーアプリ用のAI中継サーバー
// APIキーはここ(サーバー側)にだけ置き、アプリ側には置きません。
// 必要な設定(Secrets): ANTHROPIC_API_KEY, APP_PASS
// 任意の設定(Vars): ALLOWED_ORIGIN(例 https://xxx.github.io), MODEL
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

class HttpError extends Error { constructor(m, s) { super(m); this.status = s; } }

export default {
  async fetch(req, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-App-Pass',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Vary': 'Origin',
    };
    const json = (o, s = 200) => new Response(JSON.stringify(o), {
      status: s, headers: { ...cors, 'Content-Type': 'application/json' },
    });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ error: 'POSTのみ対応しています' }, 405);
    if (!env.APP_PASS || req.headers.get('X-App-Pass') !== env.APP_PASS) {
      return json({ error: 'パスフレーズが違います' }, 401);
    }
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'サーバーにAPIキーが設定されていません' }, 500);

    let body;
    try { body = await req.json(); } catch { return json({ error: '不正なリクエストです' }, 400); }
    const path = new URL(req.url).pathname;

    try {
      if (path === '/detect') return json(await detect(body, env));
      if (path === '/chat') return json(await chat(body, env));
      return json({ error: '不明なパスです' }, 404);
    } catch (e) {
      return json({ error: e.message || 'サーバーエラー' }, e.status || 500);
    }
  },
};

async function claude(env, system, messages, maxTokens) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-5', max_tokens: maxTokens, system, messages }),
  });
  if (!res.ok) throw new HttpError('AIの呼び出しに失敗しました (' + res.status + ')', 502);
  const data = await res.json();
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
}

/* ---------- 写真 → 矢の位置 ---------- */
async function detect(b, env) {
  const { image, width, height, kind } = b;
  if (typeof image !== 'string' || image.length > MAX_IMAGE_B64) throw new HttpError('画像が大きすぎます', 413);
  const faces = Array.isArray(b.faces) ? b.faces.slice(0, 3) : [];
  const r = Number(b.r);
  if (![width, height, r].every(Number.isFinite) || r <= 0 || faces.length === 0 ||
      !faces.every(f => Number.isFinite(f.x) && Number.isFinite(f.y))) {
    throw new HttpError('的の位置情報が不正です', 400);
  }

  const system = 'あなたはアーチェリーの的を撮影した写真から、的に刺さっている矢の位置を読み取る補助ツールです。出力はJSONのみで、説明文は書かないでください。';
  const where = kind === 'tri'
    ? `写っているのは縦に3つ並んだ的面(3スポット)で、上から順に中心は ${faces.map(f => `(${Math.round(f.x)}, ${Math.round(f.y)})`).join(' → ')}、各的面の外周の半径は約${Math.round(r)}pxです。`
    : `的の中心は(${Math.round(faces[0].x)}, ${Math.round(faces[0].y)})、的面の一番外側の縁までの半径は約${Math.round(r)}pxです。`;
  const prompt =
    `この画像は幅${width}px・高さ${height}pxです。${where}\n` +
    '的の面に実際に刺さっている矢をすべて見つけ、各矢が的面に刺さっている点(矢のシャフトが的に入り込む付け根の位置。羽根やノック側ではない)の画像座標をピクセルで答えてください。\n' +
    '穴だけで矢がないものは数えない。的の外に刺さっている矢や確信が持てないものは含めない。重なって見分けがつかない場合は見える本数だけ答える。\n' +
    '形式: {"arrows":[{"x":数値,"y":数値}, ...]} (矢がなければ {"arrows":[]})';
  const text = await claude(env, system, [{
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
      { type: 'text', text: prompt },
    ],
  }], 800);

  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  let parsed;
  try { parsed = JSON.parse(text.slice(s, e + 1)); } catch { throw new HttpError('AIの結果を読み取れませんでした。もう一度試してください', 502); }
  const arrows = (parsed.arrows || [])
    .map(a => ({ x: Number(a.x), y: Number(a.y) }))
    .filter(a => Number.isFinite(a.x) && Number.isFinite(a.y) && a.x >= 0 && a.y >= 0 && a.x <= width && a.y <= height)
    .slice(0, 12);
  return { arrows };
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
- 長くなりすぎない(目安400〜700字)。要点は箇条書きにし、最後に次の練習で試すことを1〜3個示す。`;

async function chat(b, env) {
  const context = String(b.context || '').slice(0, MAX_CONTEXT);
  let msgs = Array.isArray(b.messages) ? b.messages.slice(-MAX_MESSAGES) : [];
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw new HttpError('メッセージがありません', 400);

  let frames = 0;
  const out = msgs.map(m => {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = [];
    if (role === 'user' && Array.isArray(m.images)) {
      for (const im of m.images) {
        if (++frames > MAX_FRAMES) throw new HttpError('画像が多すぎます', 413);
        if (typeof im.data !== 'string' || im.data.length > MAX_FRAME_B64) throw new HttpError('画像が大きすぎます', 413);
        content.push({ type: 'text', text: String(im.label || '画像').slice(0, 100) });
        content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: im.data } });
      }
    }
    content.push({ type: 'text', text: String(m.text || '(添付のみ)').slice(0, MAX_MSG_TEXT) });
    return { role, content };
  });

  const system = COACH + (context ? `\n\n<data>\n${context}\n</data>` : '\n\n(選手はデータを選んでいません。一般的な質問として答えてください)');
  const reply = await claude(env, system, out, 1500);
  return { reply: reply.trim() };
}
