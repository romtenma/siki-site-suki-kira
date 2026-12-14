# siki-site-suki-kira

[好き嫌い.com](https://suki-kira.com/)（`suki-kira.com`）を Siki で閲覧・書き込みするためのサイトプラグインです。

## 機能

- **閲覧**:
  - ランキング一覧（`trend` / `like` / `dislike` / `people`、各 3 ページ）とサムネイル。
  - 人物ごとのコメント一覧（20 件ずつの部分取得 + 最新 2000 件前後の窓）。
  - まだ投票していない人物を開いたときは Siki のブラウザで投票ページを開き、投票が完了して結果ページへ移ると自動で読み直します。
- **書き込み・操作**（利用者の操作でのみ実行）:
  - **レスの書き込み**: `POST https://suki-kira.com/people/comment/<id>` へ、フォームの隠し項目、`type`（好き派 / 嫌い派）、`name`、`body` を送ります。
  - **評価（好き / 嫌い）**: `POST https://api.suki-kira.com/comment/vote?xdate=<xdate>&evl=<like|dislike>` へ、`pid` とコメントの `token` を送ります。
  - **通報**: `POST https://suki-kira.com/people/vote/ban_comment/?xdate=<xdate>` へ、`pid` とコメントの `token` を送ります。

## 対応する URL

- `https://suki-kira.com/`（トレンド一覧）
- `https://suki-kira.com/ranking/<trend|like|dislike|people>/`
- `https://suki-kira.com/people/result/<名前>/`
- `https://suki-kira.com/people/vote/<名前>`

## 開発

```sh
npm install
npm test
npm run typecheck
npm run validate
npm run pack
```
