# AI中継サーバー(Cloudflare Worker)

アプリの「写真から矢を読み取る」「AIコーチ(チャット)」が使うサーバーです。
APIキーをアプリに入れないため、このサーバーが代わりにAnthropic APIを呼びます。

## セットアップ(最初の1回)
```bash
cd worker
npm i -g wrangler
wrangler login
wrangler secret put ANTHROPIC_API_KEY   # AnthropicのAPIキーを貼る
wrangler secret put APP_PASS            # 自分で決めた合言葉(アプリの設定にも同じものを入れる)
wrangler deploy
```
表示された `https://archery-ai-proxy.xxx.workers.dev` を、アプリ下部の「AI設定」に入力します。

## 注意
- `APP_PASS` を知っている人だけが使えます。他人に教えないでください(使われた分はあなたのAPI料金になります)。
- `ALLOWED_ORIGIN` にアプリのURLを設定すると、他のサイトからの利用を制限できます。
- 写真と記録はAnthropic APIに送られます。写真はアプリにもサーバーにも保存しません。

## 補足
- AIコーチは動画そのものではなく、動画から切り出した静止画(最大約16枚/回)を送って見てもらいます。
- 画像が多いほどAPI料金が増えます。1射分(10〜20秒)の短い動画がおすすめです。
- アプリを更新したら `wrangler deploy` もやり直してください(`/chat` を追加しました)。
