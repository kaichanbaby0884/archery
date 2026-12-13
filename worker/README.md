# AI中継サーバー(Cloudflare Worker)

アプリの「写真から矢を読み取る」「AIコーチ(チャット)」が使うサーバーです。
APIキーをアプリに入れないため、このサーバーが代わりにAnthropic APIを呼びます。

## 使うAIを選ぶ(PROVIDER)
| PROVIDER | 料金 | 画像(写真・動画フレーム) | 登録するSecret |
|---|---|---|---|
| `gemini` | 無料枠あり(回数・速度に上限。上限は変わるので公式で確認) | 読める | `GEMINI_API_KEY` |
| `deepseek` | 有料(従量・安価) | **読めない**(文章のアドバイスのみ) | `DEEPSEEK_API_KEY` |
| `anthropic`(既定) | 有料 | 読める | `ANTHROPIC_API_KEY` |

無料で写真読み取り・動画も使いたい場合は `gemini` がおすすめです(Google AI StudioでAPIキーを作成)。
無料枠のデータはAIの改善に使われることがあるので、気になる場合は有料枠か別のAIを選んでください。

## セットアップ(最初の1回)
```bash
cd worker
npm i -g wrangler
wrangler login
wrangler secret put GEMINI_API_KEY      # 使うAIのキー(上の表を参照)
wrangler secret put APP_PASS            # 自分で決めた合言葉(アプリの設定にも同じものを入れる)
```
`wrangler.toml` の `[vars]` に `PROVIDER = "gemini"` を書いてから公開します。
```bash
wrangler deploy
```
表示された `https://archery-ai-proxy.xxx.workers.dev` を、アプリの「AIコーチ」→「⚙️」に入力します。

## 注意
- `APP_PASS` を知っている人だけが使えます。他人に教えないでください(使われた分はあなたのAPI料金になります)。
- `ALLOWED_ORIGIN` にアプリのURLを設定すると、他のサイトからの利用を制限できます。
- 写真と記録はAnthropic APIに送られます。写真はアプリにもサーバーにも保存しません。

## 補足
- AIコーチは動画そのものではなく、動画から切り出した静止画(最大約16枚/回)を送って見てもらいます。
- 画像が多いほどAPI料金が増えます。1射分(10〜20秒)の短い動画がおすすめです。
- アプリを更新したら `wrangler deploy` もやり直してください(`/chat` を追加しました)。
