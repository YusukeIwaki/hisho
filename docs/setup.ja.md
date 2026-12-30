# セットアップと運用

hisho は Railway で動く小さな MCP サーバーです。GitHub App の鍵を預かり、Codex の定期タスクから呼ばれたときだけ動きます。

## 最初に一度だけやること

### 1. Railway にデプロイする

1. Railway で新しいプロジェクトを作り、GitHub リポジトリ `YusukeIwaki/hisho` を指定します。同梱の `Dockerfile` でビルドされます。
2. サービスの Settings → Networking で公開ドメインを発行します。以下ではこれを `https://<ドメイン>` と書きます。
3. ヘルスチェックのパスは `/healthz` です。

環境変数がそろうまで起動に失敗しますが、手順4で解消します。

### 2. GitHub App を作る

次のリンクを開くと、必要な項目が入った状態の作成画面になります。

<https://github.com/settings/apps/new?name=HishoApp&description=First-pass%20check%20of%20issues%20and%20pull%20requests%20against%20the%20AI%20policy.&url=https%3A%2F%2Fgithub.com%2FYusukeIwaki%2Fhisho&public=false&webhook_active=false&issues=write&pull_requests=write&metadata=read>

- **Callback URL** に `https://<ドメイン>/oauth/github/callback` を入れます。あなたが MCP に接続するときの GitHub ログインに使います。
- 「Request user authorization (OAuth) during installation」はオフのままにします。
- 権限は Issues と Pull requests の読み書き、Metadata の読み取りだけです。コードの読み書き権限はありません。
- Webhook は使いません（オフのまま）。

作成後の画面で次の4つを控えます。

| 値 | 場所 |
| --- | --- |
| App ID | About 欄 |
| Client ID | About 欄 |
| Client secret | 「Generate a new client secret」 |
| 秘密鍵（`.pem`） | 「Generate a private key」 |

### 3. 対象リポジトリに App をインストールする

App の設定画面の「Install App」から、hisho に見てほしいリポジトリを選びます（たとえば `capybara-playwright-driver` と `playwright-ruby-client`）。インストールしたリポジトリすべてが対象になり、あとから足したり外したりしても hisho 側の設定は要りません。
対象を増やすときも減らすときも、ここで選び直すだけです。

### 4. Railway に環境変数を設定する

| 変数 | 値 |
| --- | --- |
| `HISHO_PUBLIC_URL` | `https://<ドメイン>` |
| `HISHO_APP_ID` | App ID |
| `HISHO_PRIVATE_KEY` | `.pem` の中身をそのまま（複数行のまま貼れます） |
| `HISHO_GITHUB_CLIENT_ID` | Client ID |
| `HISHO_GITHUB_CLIENT_SECRET` | Client secret |
| `HISHO_SIGNING_SECRET` | 下のコマンドで作った乱数 |
| `HISHO_CLICKHOUSE_URL` | 監査ログを書く ClickHouse の HTTP の URL（例: `http://clickhouse.railway.internal:8123`）。省くとメモリ上にだけ記録し、再起動で消えます |
| `HISHO_CLICKHOUSE_USER` / `HISHO_CLICKHOUSE_PASSWORD` | ClickHouse のユーザーとパスワード |

```bash
openssl rand -base64 48
```

設定後に再デプロイし、`https://<ドメイン>/healthz` が `ok` を返せば起動しています。登録が済んだら、ダウンロードした `.pem` は削除してかまいません。

### 5. Codex から接続する

Codex 側で MCP サーバー（コネクタ）として `https://<ドメイン>/mcp` を登録します。認証方式は OAuth です。

接続を始めると、GitHub のログイン画面を経て hisho の確認画面が出ます。接続元のアプリ名と戻り先のホストを確かめて「Approve」を押してください。サインインは誰でもできますが、見えるのは「アプリが入っていて、かつ自分に書き込み権限があるリポジトリ」だけです。`ready` になったものは、確認を実行した人にアサインされます。

接続登録が拒否される場合は、Railway のログに `OAuth registration refused: The host ... is not listed` と出ています。そのホストを `config.yml` の `oauth_redirect_hosts` に足して push してください。

### 6. 定期タスクを作り、試運転してから本番にする

[codex-task.md](codex-task.md) の文面で定期タスクを作ります。

`config.yml` は最初 `dry_run: true` です。この間は GitHub に何も書き込みません。

1. タスクを一度実行する。
2. 実行結果に、各 Issue/PR への判定と、投稿するつもりのコメント全文が出るので読む。
3. 判定が意図と違えば `AI_POLICY.md`（全体）か、対象リポジトリ直下の `hisho-rules.md`（そのリポジトリだけ）を直して push し、もう一度実行する。
4. 納得できたら `dry_run: false` にして push する。

本番にした最初の回は、直近7日（`lookback_days`）に動きのあった open な Issue/PR すべてが対象になります。

## ふだんの運用

- hisho が「見る価値あり」と判断したものだけ、あなたにアサインされます（通知が届きます）。それ以外は通知されません。
- 通知されなかったものは、ラベル `hisho: waiting for author` / `hisho: outside policy` で一覧できます。hisho は close しないので、閉じるかどうかはあなたが決めます。
- あなたがコメント・レビューするか、自分をアサインした Issue/PR には、hisho は以後いっさい関与しません。
- hisho に触らせたくない Issue/PR には、ラベル `hisho: skip` を付けます。
- 判断基準を変えたいときは、全体に効くものは `AI_POLICY.md` を、あるリポジトリだけのものはそのリポジトリ直下の `hisho-rules.md`（デフォルトブランチ）を書き換えて push します。`hisho-rules.md` は毎回読みに行くので、再デプロイは要りません。コードの変更は要りません。

## 知っておくとよいこと

- **誰も呼ばなければ何も起きません。** 定期タスクが止まると一次確認も止まり、通知はありません。ときどきタスクの実行履歴を見てください。
- **接続を全部切りたいとき**は、`HISHO_SIGNING_SECRET` を別の値に変えて再デプロイします。発行済みのトークンがすべて無効になります。
- **アクセストークンは1時間、更新用トークンは30日で切れます。** 30日以上タスクが動かなかった場合は、Codex 側で接続し直してください。
- サーバーは状態を持ちません。再起動や再デプロイで失われるものはありません。
