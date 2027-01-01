# pure

pure は Mac と iPhone で使える Markdown エディターです。記事は `.md` ファイル、貼り付けた画像は WebP 形式で保存します。タイトルやタグで記事を検索できます。

> **旧版で R2 を使っていた方へ**
>
> 0.2.0 以降は R2 上のデータを取得できません。更新前に全端末の下書き、未反映の編集、競合コピーを確認し、本文と画像を Mac に揃えてバックアップしてください。移行中は旧版と新版で同時に編集しないでください。すでに更新した場合は、バックアップを別の場所に復元して照合します。[移行と復元の手順](docs/folder-migration.md)・[0.2.0 の変更点](docs/release-notes-folder-mode.md)

## macOS の最新版を使う

Apple Silicon 搭載の Mac と macOS 14.5 以降が必要です。pure を終了し、このリポジトリのルートで実行します。

```sh
bash scripts/install-latest-macos.sh
```

[GitHub Releases の最新版](https://github.com/santa-s4nt4/pure-editor/releases/latest)を取得し、ZIP の SHA-256、アプリの識別子、バージョン、署名を検証して `~/Desktop/pure.app` を起動します。配布版はアドホック署名で、Apple の公証は受けていません。

既存のデスクトップ版は `~/Library/Application Support/pure-app-backups/` に退避します。記事と画像は別途バックアップしてください。`/Applications` のコピーは変更しません。

## iPhone で使う

iOS 17.5 以降が必要です。[配布ファイル](docs/releases.md)の `pure-ios-unsigned.ipa` は未署名のため、インストール時に署名が必要です。初回起動時に記事フォルダを選びます。

## 記事を書く

- **Mac** では ⌘ N で新規作成、⌘ L で検索、⌘ , で設定を開きます。⌘ R で表示中の一覧または記事を再読み込みします。
- **iPhone** では右下の「⋯」で検索を開き、名前を入力して「つくる」を選びます。
- 最初の `# 見出し` がタイトルになります。本文に `[タグ名]` と書くとタグで検索できます。入力が止まって 2 秒後に自動保存します。

[編集・検索・ショートカットの一覧](docs/editing.md)

## 保存先と共有

Mac では端末内に保存できます。iPhone と共有する場合は、Mac の「設定」→「保存先」で Dropbox または iCloud Drive のフォルダを選びます。既存の記事と画像を移すときだけ「現在の記事と画像をコピーして開く」を選びます。

クラウドへの転送を確認してから、iPhone の[「ファイル」で保存先を有効にし](https://support.apple.com/ja-jp/102238)、同じフォルダを選びます。Dropbox でフォルダを選べない場合は両端末で iCloud Drive を使います。

「フォルダに保存済み」は選択先への書き込みが済んだことを示します。他の端末への反映には時間がかかる場合があります。

[フォルダの設定・アクセス権・競合時の復元](docs/folder-migration.md)・[サービス別の確認状況](docs/folder-device-tests.md)

## 取り込みと公開

- [Scrapbox の JSON を Markdown に変換する](docs/scrapbox-import.md)
- [Dropbox Paper の文書を開く](docs/dropbox-paper.md)。企業アカウントでは管理者の許可が必要な場合があります。実アカウントでの動作は未確認です。
- [記事を GitHub に公開する](docs/github-publishing.md)。初期状態では非公開です。公開後に取り下げても Git の履歴は残ります。

## 開発とテスト

Tauri v2、SolidJS、TypeScript、CodeMirror 6 を使用しています。Node.js 22.12 以上で次のコマンドを実行します。

```sh
npm install
npm run dev
```

ブラウザ版は `http://127.0.0.1:1420` で開きます。本文と画像は IndexedDB に保存され、サイトデータを消すと失われます。

macOS 版には Rust 1.90 以上と Xcode Command Line Tools が必要です。

```sh
npm run tauri dev
npm run tauri build
```

iOS 版は Mac 上の Xcode と Apple の開発署名を使います。初回は `init` の後に Xcode で署名チームを設定します。

```sh
npm run tauri ios init
npm run tauri ios dev
npm run tauri ios build
```

テストとフロントエンドのビルドを実行します。

```sh
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

[配布ビルドと再実行](docs/releases.md)・[日本語の文字組と表示設定](docs/editing.md#日本語の文字組と表示設定)・[アイコンとロゴ](docs/branding.md)
