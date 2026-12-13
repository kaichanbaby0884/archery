// Cloudflare Worker: アーチェリーアプリ用のAI中継サーバー
// APIキーはここ(サーバー側)にだけ置き、アプリ側には置きません。
// 必要な設定(Secrets): ANTHROPIC_API_KEY, APP_PASS
// 任意の設定(Vars): ALLOWED_ORIGIN(例 https://xxx.github.io), MODEL

const MAX_IMAGE_B64 = 4_000_000;   // 約3MBまで
const MAX_TEXT = 12_000;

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
      if (path === '/advice') return json(await advice(body, env));
      return json({ error: '不明なパスです' }, 404);
    } catch (e) {
      return json({ error: e.message || 'サーバーエラー' }, e.status || 500);
    }
  },
};

class HttpError extends Error { constructor(m, s) { super(m); this.status = s; } }

async function claude(env, system, content, maxTokens) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: env.MODEL || 'claude-sonnet-5-5',
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
    }),
  });
  if (!res.ok) throw new HttpError('AIの呼び出しに失敗しました (' + res.status + ')', 502);
  const data = await res.json();
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
}

async function detect(b, env) {
  const { image, width, height, cx, cy, r } = b;
  if (typeof image !== 'string' || image.length > MAX_IMAGE_B64) throw new HttpError('画像が大きすぎます', 413);
  const nums = [width, height, cx, cy, r];
  if (!nums.every(Number.isFinite) || r <= 0) throw new HttpError('的の位置情報が不正です', 400);

  const system = 'あなたはアーチェリーの的を撮影した写真から、的に刺さっている矢の位置を読み取る補助ツールです。出力はJSONのみで、説明文は書かないでください。';
  const prompt =
    `この画像は幅${width}px・高さ${height}pxです。アーチェリーの的の中心は(${Math.round(cx)}, ${Math.round(cy)})、的面の一番外側の縁までの半径は約${Math.round(r)}pxです。\n` +
    '的の面に実際に刺さっている矢をすべて見つけ、各矢が的面に刺さっている点(矢のシャフトが的に入り込む付け根の位置。羽根やノック側ではない)の画像座標をピクセルで答えてください。\n' +
    '穴だけで矢がないものは数えない。的の外に刺さっている矢や確信が持てないものは含めない。重なって見分けがつかない場合は見える本数だけ答える。\n' +
    '形式: {"arrows":[{"x":数値,"y":数値}, ...]} (矢がなければ {"arrows":[]})';
  const text = await claude(env, system, [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
    { type: 'text', text: prompt },
  ], 800);

  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  let parsed = { arrows: [] };
  try { parsed = JSON.parse(text.slice(s, e + 1)); } catch { throw new HttpError('AIの結果を読み取れませんでした。もう一度試してください', 502); }
  const arrows = (parsed.arrows || [])
    .map(a => ({ x: Number(a.x), y: Number(a.y) }))
    .filter(a => Number.isFinite(a.x) && Number.isFinite(a.y) && a.x >= 0 && a.y >= 0 && a.x <= width && a.y <= height)
    .slice(0, 12);
  return { arrows };
}

async function advice(b, env) {
  const text = String(b.text || '').slice(0, MAX_TEXT);
  if (!text.trim()) throw new HttpError('記録が空です', 400);
  const system =
    'あなたは経験豊富なアーチェリーのコーチです。選手の練習記録を読み、日本語で、やさしく具体的にアドバイスしてください。' +
    '構成は「良かった点」「気になる傾向」「次の練習で試すこと(2〜3個)」の3つ。全体で400字程度。' +
    '記録に無いことは断定せず、データが少ない場合はその旨を伝えてください。フォームの医学的な指摘や怪我の診断はしないでください。';
  const out = await claude(env, system, [{ type: 'text', text }], 900);
  return { advice: out.trim() };
}
