#!/usr/bin/env bash
# AI中継サーバーの設定と公開を、手元のパソコンでまとめて行うスクリプト。
# キーはこの画面にだけ入力します(画面には表示されず、どこにも保存されません)。
set -e
cd "$(dirname "$0")"
command -v wrangler >/dev/null 2>&1 || { echo "wrangler が必要です: npm i -g wrangler"; exit 1; }
wrangler whoami >/dev/null 2>&1 || wrangler login

echo "まずサーバーを公開します..."
wrangler deploy

put() { # 名前 説明
  printf "\n%s\n  (空Enterでとばす) > " "$2"
  read -r -s val; echo
  if [ -n "$val" ]; then printf "%s" "$val" | wrangler secret put "$1" >/dev/null && echo "  ✓ $1 を登録しました"; fi
}
put APP_PASS           "合言葉(アプリの「AIコーチ→⚙️」にも同じものを入れます) ※必須"
put GEMINI_API_KEY     "Gemini のAPIキー (Google AI Studio)(複数ならカンマ区切り)"
put GLM_API_KEY        "GLM のAPIキー (open.bigmodel.cn)"
put OPENROUTER_API_KEY "OpenRouter のAPIキー(複数ある場合はカンマ区切りで)"
put ANTHROPIC_API_KEY  "Claude のAPIキー(有料・任意)"
put DEEPSEEK_API_KEY   "DeepSeek のAPIキー(有料・任意)"

echo; echo "公開できました。表示されたURLと合言葉を、アプリの「AIコーチ → ⚙️」に入力してください。"
