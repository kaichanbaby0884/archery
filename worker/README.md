# AI中継サーバー(Cloudflare Worker)

アプリの「写真から矢を読み取る」「AIコーチ(チャット)」が使うサーバーです。
APIキーをアプリに入れないため、このサーバーが代わりにAnthropic APIを呼びます。

## 使うAIと、上限に達したときの動き
`wrangler.toml` の `PROVIDERS` に「試す順番」を書きます(既定 `gemini,glm,openrouter`)。
**キー(Secret)を登録したAIだけ**が使われ、あるAIが上限(429)になったら次のAIに自動で切り替わります。
全部上限に達したら、アプリには「いまは無料AIの利用上限に達していて使えません」と表示されます(記録入力など、AI以外は普通に使えます)。

| 名前 | 料金 | 画像 | 登録するSecret |
|---|---|---|---|
| `gemini` | 無料枠あり(上限は変わるので公式で確認) | 読める | `GEMINI_API_KEY` |
| `glm` | 無料モデルあり(中国のサービス。写真や記録が中国のサーバーに送られます) | 1枚まで(動画フレームの会話には使われません) | `GLM_API_KEY` |
| `openrouter` | 無料モデルあり(入れ替わります。`OPENROUTER_MODEL` でモデルを指定) | モデルによる | `OPENROUTER_API_KEY` |
| `deepseek` | 有料(安価) | 読めない | `DEEPSEEK_API_KEY` |
| `anthropic` | 有料 | 読める | `ANTHROPIC_API_KEY` |

- モデル名は、無料枠の変更に合わせて `GEMINI_MODEL`(既定は最新Flashを指す `gemini-flash-latest`) `GLM_MODEL` `GLM_VISION_MODEL` `OPENROUTER_MODEL` で上書きできます。
- 無料枠は「キーごと」に数えられるので、複数人で1つのサーバーを使うと早く上限に達します。
- 無料枠のデータはAIの改善に使われることがあります。気になる場合は有料のAIを選んでください。
- GLM・OpenRouterの呼び出しは、公式ドキュメントをもとにした設定です。実際のキーで動作確認してから使ってください。

## 用途別の順番
- 写真から矢の位置を読む(`DETECT_PROVIDERS`): 既定は `glm → gemini → openrouter`
- アドバイスのチャット(`CHAT_PROVIDERS`): 既定は `gemini → openrouter → glm`(動画フレームなど複数画像を読めるAIを先頭に)

## セットアップ(最初の1回)
一括で行うなら、手元のパソコンで次を実行すると、公開→キーの登録まで順に聞かれます(使わないAIは空Enterでとばせます)。
- **Windows**: `worker\\setup.bat` をダブルクリック(Node.jsが必要)
- **Mac / Linux**: `bash worker/setup.sh`
手動で行う場合は次のとおりです。
```bash
cd worker
npm i -g wrangler
wrangler login
wrangler secret put GEMINI_API_KEY       # 使うAIのキーを、使う数だけ(上の表を参照)
wrangler secret put GLM_API_KEY
wrangler secret put APP_PASS             # 自分で決めた合言葉(アプリの設定にも同じものを入れる)
wrangler deploy
```
表示された `https://archery-ai-proxy.xxx.workers.dev` を、アプリの「AIコーチ」→「⚙️」に入力します。

## キーを複数登録する
どのAIも、キーを**カンマ区切り**で複数登録できます(例: `wrangler secret put OPENROUTER_API_KEY` に `sk-or-aaa,sk-or-bbb` と入力)。
順番に使い分け、上限に達したキーは10分間とばして残りを使います。
ただし無料枠の上限は「アカウント(や契約)ごと」に数えられることが多く、同じアカウントで作った複数のキーでは枠が増えない場合があります。別々のアカウントのキーなら効果があります(各サービスの利用規約は必ず確認してください)。

## APIキーの扱い
- キーは **チャットや画面共有で他人(AIを含む)に渡さず**、`wrangler secret put`(またはsetup.sh)で自分で登録してください。
- アプリのコードやGitHubにキーを書かないでください。漏れたと思ったら、各サービスの画面でキーを削除して作り直します。

## 注意
- `APP_PASS` を知っている人だけが使えます。他人に教えないでください(使われた分はあなたのAPI料金になります)。
- `ALLOWED_ORIGIN` にアプリのURLを設定すると、他のサイトからの利用を制限できます。
- 写真と記録はAnthropic APIに送られます。写真はアプリにもサーバーにも保存しません。

## 補足
- AIコーチは動画そのものではなく、動画から切り出した静止画(最大約16枚/回)を送って見てもらいます。
- 画像が多いほどAPI料金が増えます。1射分(10〜20秒)の短い動画がおすすめです。
- アプリを更新したら `wrangler deploy` もやり直してください(`/chat` を追加しました)。

## 端末ごとの合言葉(配る用)

`APP_PASS` は管理者(自分)専用にして、他の人・端末には「端末ごとの合言葉」を配れます。

1. ブラウザで `https://(WorkerのURL)/admin` を開く
2. 管理者のパスフレーズ(`APP_PASS`)と端末名(英数字。例 `taro-iphone`)を入れて「発行」
3. 出た `taro-iphone.xxxxxxxx` を、その人のアプリの「パスフレーズ」欄に入れてもらう

- 合言葉は `APP_PASS` を知っている人だけが作れます(サーバーに保存はしません)。
- 特定の端末だけ止めたいときは、Cloudflareの Variables に `REVOKED` = `taro-iphone`(カンマ区切りで複数可)を追加します。
- `APP_PASS` を変えると、発行済みの合言葉はすべて使えなくなります。

### 1つの合言葉は1台だけ

- 端末ごとの合言葉は、最初に使った端末に自動で紐づきます。別の端末から使うと「別の端末で使われています」と断られます(管理者の `APP_PASS` は対象外)。
- 端末を買い替えた・Safariからホーム画面のアプリに移したなど、端末が変わったときは `/admin` の「紐づけ解除」を押すと、次に使った端末が新しい紐づけになります。
- `/admin` の「使用状況」で、端末名ごとの最終利用日時と回数が見られます。
- iPhoneでは、Safariとホーム画面のアプリは別の端末として扱われます。合言葉は、使うほう(ホーム画面のアプリ)で最初に入力してください。
- 紐づけの保存には Cloudflare の Durable Objects(無料枠で足ります)を使います。`wrangler deploy` で自動的に作られ、設定は不要です。
