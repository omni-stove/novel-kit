# 小説プレビュー（開発メモ）

利用者向けの説明は README.md（英語。Marketplace の拡張のページになる）と README.ja.md（日本語）で、書き足すときは両方を揃える。

## 手元で試す

```sh
make ext-dev
```

見本の作品（`vscode/sample/`）を開いたウィンドウが出て、ソースを保存すると自動で組み直される。VS Code の F5 でも同じで、こちらはブレークポイントも効く。

## 表示の言語

画面の文言は、コードに英語で書き、日本語訳を別のファイルに書く。

- `package.json` のコマンド名・設定の説明などは `%key%` にして、英語を `package.nls.json`、日本語を `package.nls.ja.json` に書く
- 拡張と webview の文言は英語で `vscode.l10n.t('…')`（vscode を import しないモジュールは `src/l10n.mjs` の `t`、webview は `media/l10n.js` の `t`）に渡し、日本語の訳を `l10n/bundle.l10n.ja.json` に書く
- 作品の設定のフォームの項目の説明（`src/work-settings.mjs`）は、日本語の訳を `schemas/novel.schema.json` の description と同じ文にする
