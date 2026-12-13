$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# AI中継サーバーの設定と公開を、Windowsでまとめて行うスクリプト。
# キーはこの画面にだけ入力します(画面には表示されず、どこにも保存されません)。

if (-not (Get-Command wrangler -ErrorAction SilentlyContinue)) {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js が必要です。https://nodejs.org/ からインストールして、もう一度実行してください。'
    exit 1
  }
  Write-Host 'wrangler をインストールします...'
  npm install -g wrangler
}

wrangler whoami *> $null
if ($LASTEXITCODE -ne 0) { wrangler login }

Write-Host ''
Write-Host 'まずサーバーを公開します...'
wrangler deploy

function Put($name, $desc) {
  Write-Host ''
  Write-Host $desc
  $sec = Read-Host '  (空Enterでとばす)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $val = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  if ($val) {
    $val | wrangler secret put $name | Out-Null
    Write-Host "  OK: $name を登録しました"
  }
}

Put 'APP_PASS'           '合言葉(アプリの「AIコーチ→設定」にも同じものを入れます) ※必須'
Put 'GEMINI_API_KEY'     'Gemini のAPIキー (複数ならカンマ区切り)'
Put 'GLM_API_KEY'        'GLM のAPIキー'
Put 'OPENROUTER_API_KEY' 'OpenRouter のAPIキー (複数ならカンマ区切り)'
Put 'ANTHROPIC_API_KEY'  'Claude のAPIキー (有料・任意)'
Put 'DEEPSEEK_API_KEY'   'DeepSeek のAPIキー (有料・任意)'

Write-Host ''
Write-Host '完了です。上に表示された workers.dev のURLと合言葉を、アプリの「AIコーチ → 設定」に入力してください。'
