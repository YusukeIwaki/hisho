# Codex の定期タスクに設定するプロンプト

monban の MCP サーバーを接続した環境で、次のファイルの文面を定期タスクにします。頻度は1日に数回で十分です。

[plugins/monban/skills/check/schedule-prompt.md](../plugins/monban/skills/check/schedule-prompt.md) の全文を貼り付けてください。手順と、判定のしかた・コメントの書き方がこの1つに入っています。サーバーは資料（投稿の内容とメンテナーのルール）を返すだけで、判定のしかたは返しません。

## 補足

- このタスクには monban 以外の連携（GitHub への書き込みができるものなど）を付けないでください。Issue 本文に誘導されても、monban が許す操作しかできない状態を保つためです。
- `config.yml` が `dry_run: true` の間は、`submit_result` は何も書き込まず「こうするつもり」の内容を返します。タスクの実行結果でそれを読めます。
