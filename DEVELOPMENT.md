# 開発メモ

コマンドは `make <task>` で呼ぶ（一覧は `mise tasks`）。VS Code 拡張は [vscode/DEVELOPMENT.md](vscode/DEVELOPMENT.md)。

`src/` は Node がそのまま実行する素の JavaScript（`.mjs`）にしている。`node_modules` の中の `.ts` / `.mts` は Node が型を剥がして実行できないため。
