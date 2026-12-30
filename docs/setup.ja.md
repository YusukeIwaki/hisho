# セットアップと運用

monban は Railway で動く小さな MCP サーバーです。GitHub App の鍵を預かり、Codex の定期タスクから呼ばれたときだけ動きます。

## 最初に一度だけやること

### 1. Railway にデプロイする

1. Railway で新しいプロジェクトを作り、GitHub リポジトリ `YusukeIwaki/monban` を指定します。同梱の `Dockerfile` でビルドされます。
2. サービスの Settings → Networking で公開ドメインを発行します。以下ではこれを `https://<ドメイン>` と書きます。
3. ヘルスチェックのパスは `/healthz` です。

環境変数がそろうまで起動に失敗しますが、手順4で解消します。

### 2. GitHub App を作る

次のリンクを開くと、必要な項目が入った状態の作成画面になります。

<https://github.com/settings/apps/new?name=MonbanApp&description=First-pass%20check%20of%20issues%20and%20pull%20requests%20against%20the%20AI%20policy.&url=https%3A%2F%2Fgithub.com%2FYusukeIwaki%2Fmonban&public=false&webhook_active=false&issues=write&pull_requests=write&metadata=read>

- **Callback URL** に `https://<ドメイン>/oauth/github/callback` を入れます。あなたが MCP に接続するときの GitHub ログインに使います。
- 「Request user authorization (OAuth) during installation」はオフのままにします。
- Issues と Pull requests は読み書き、Metadata は読み取りにします。公開リポジトリの既定ブランチから `monban-rules.md` を読みます。
- Webhook は使いません（オフのまま）。

作成後の画面で次の4つを控えます。

| 値 | 場所 |
| --- | --- |
| App ID | About 欄 |
| Client ID | About 欄 |
| Client secret | 「Generate a new client secret」 |
| 秘密鍵（`.pem`） | 「Generate a private key」 |

### 3. 対象リポジトリに App をインストールする

App の設定画面の「Install App」から、**Only select repositories** で対象の公開リポジトリだけを選びます（たとえば `capybara-playwright-driver` と `playwright-ruby-client`）。非公開、internal、アーカイブ済みのリポジトリは対象外です。投稿者の活動も公開情報だけを集計します。
対象を増やすときも減らすときも、ここで選び直すだけです。

### 4. Railway に PostgreSQL と環境変数を設定する

同じプロジェクトに PostgreSQL を追加し、アプリ側の `DATABASE_URL` から PostgreSQL サービスの `DATABASE_URL` を参照します。起動時に `monban_grants`、`monban_used`、`monban_audit_log` およびインデックスを作成するため、専用データベースにテーブルを作成できるユーザーを指定します。

| 変数 | 値 |
| --- | --- |
| `MONBAN_PUBLIC_URL` | `https://<ドメイン>` |
| `DATABASE_URL` | 必須。接続の認可、重複投稿防止、監査ログに共通で使用する PostgreSQL 接続 URL |
| `MONBAN_APP_ID` | App ID |
| `MONBAN_PRIVATE_KEY` | `.pem` の中身をそのまま（複数行のまま貼れます） |
| `MONBAN_GITHUB_CLIENT_ID` | Client ID |
| `MONBAN_GITHUB_CLIENT_SECRET` | Client secret |
| `MONBAN_SIGNING_SECRET` | 下のコマンドで作った乱数 |

```bash
openssl rand -base64 48
```

複数台で動かす場合は全レプリカで同じ PostgreSQL と `MONBAN_SIGNING_SECRET` を使ってください。

設定後に再デプロイし、`https://<ドメイン>/healthz` が `ok` を返せば起動しています。登録が済んだら、ダウンロードした `.pem` は削除してかまいません。

### 5. Codex から接続する

Codex 側で MCP サーバー（コネクタ）として `https://<ドメイン>/mcp` を登録します。認証方式は OAuth です。

接続を始めると、GitHub のログイン画面を経て monban の確認画面が出ます。接続元のアプリ名と戻り先のホストを確かめて「Approve」を押してください。サインインは誰でもできますが、見えるのは「アプリが入っていて、かつ自分に書き込み権限がある公開リポジトリ」だけです。`ready` になったものは、確認を実行した人にアサインされます。

接続登録が拒否される場合は、Railway のログに `OAuth registration refused: The host ... is not listed` と出ています。そのホストを `config.yml` の `oauth_redirect_hosts` に足して push してください。

### 6. 定期タスクを作り、試運転してから本番にする

[codex-task.md](codex-task.md) の文面で定期タスクを作ります。

同梱の `config.yml` は `dry_run: false` です。試運転の前に `dry_run: true` に変更して再デプロイします。この間は GitHub に何も書き込みません。

1. タスクを一度実行する。
2. 実行結果に、各 Issue/PR への判定と、投稿するつもりのコメント全文が出るので読む。
3. 判定が意図と違えば `AI_POLICY.md`（全体）か、対象リポジトリ直下の `monban-rules.md`（そのリポジトリだけ）を直して push し、もう一度実行する。
4. 納得できたら `dry_run: false` にして push する。

本番にした最初の回は、直近7日（`lookback_days`）に動きのあった open な Issue/PR すべてが対象になります。

## ふだんの運用

- monban が「見る価値あり」と判断したものだけ、あなたにアサインされます（通知が届きます）。それ以外は通知されません。
- 通知されなかったものは、ラベル `monban: waiting for author` / `monban: outside policy` で一覧できます。monban は close しないので、閉じるかどうかはあなたが決めます。
- あなたがコメント・レビューするか、自分をアサインした Issue/PR には、monban は以後いっさい関与しません。
- monban に触らせたくない Issue/PR には、ラベル `monban: skip` を付けます。
- 判断基準を変えたいときは、全体に効くものは `AI_POLICY.md` を、あるリポジトリだけのものはそのリポジトリ直下の `monban-rules.md`（デフォルトブランチ）を書き換えて push します。`monban-rules.md` は毎回読みに行くので、再デプロイは要りません。コードの変更は要りません。

## 知っておくとよいこと

- **誰も呼ばなければ何も起きません。** 定期タスクが止まると一次確認も止まり、通知はありません。ときどきタスクの実行履歴を見てください。
- **接続を全部切りたいとき**は、`MONBAN_SIGNING_SECRET` を別の値に変えて再デプロイします。発行済みのトークンがすべて無効になります。
- **アクセストークンは1時間、更新用トークンは30日で切れます。** 30日以上タスクが動かなかった場合は、Codex 側で接続し直してください。
- 接続ごとの解除は `/tasks` の Disconnect から行います。PostgreSQL に接続情報と処理の重複防止用データを保存します。接続情報を失うと再接続が必要です。
- 旧版から移行するときは定期タスクを止め、旧サーバーを停止してから切り替え、各クライアントで再接続してください。旧トークンと旧チケットは使えません。GitHub ログイン名を変更したときも再接続してください。
- 監査ログは PostgreSQL に保存し、30日経過した時点から表示しません。期限切れの行はサーバー起動時と稼働中の1時間ごとに削除します。
- 旧 ClickHouse の履歴は GitHub の数値 ID で本人を確認できないため自動移行しません。切り替え後は旧接続用の環境変数は不要です。旧データは旧環境の保存期限に従って削除してください。

## アプリ審査の担当者に試してもらう

ChatGPT のプラグイン審査などでは、審査担当者がそのまま使えるデモ用アカウントを求められます。monban は GitHub でしかサインインできないので、審査用に入口をもう1つ用意してあります。

- `config.yml` の `reviewer_repo` がデモ用リポジトリです（MonbanApp をインストールしておきます）。
- Railway の環境変数 `MONBAN_REVIEWER_PASSWORD` に20文字以上のパスワードを入れると、`https://<ドメイン>/review` が現れます。未設定なら 404 です。
- ユーザー名は `monban-reviewer` です。ここからサインインした人は GitHub 上の誰でもなく、デモ用リポジトリだけに届きます。監査ログにも `monban-reviewer` として残ります。
- サインインしたブラウザーでそのまま MCP に接続すると、GitHub を経由せずに承認画面が出ます。
- デモ用リポジトリでは、リポジトリの持ち主が書いた Issue や PR も一次確認の対象になります（審査担当者として見たときだけです）。`ready` になったものは持ち主にアサインされます。
- パスワードの間違いは全体で15分に10回までです。

サンプルの Issue と PR は次のコマンドで作り直せます。開いているものをすべて閉じてから、Issue 3件と PR 2件を新しく作ります。

```bash
scripts/demo-seed.sh
```

閉じるだけなら `scripts/demo-seed.sh --clear` です。審査が終わったら `MONBAN_REVIEWER_PASSWORD` を消せば入口は閉じます。
