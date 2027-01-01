# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成

| ディレクトリ | 内容 |
| --- | --- |
| `packages/updater/` | nexusとサービスを更新し、サービスを追加する |
| `packages/loader/` | updater loader |
| `packages/installer/` | 配布中のnexus、updater、updater loaderを、利用者のCloudflareアカウントにデプロイするWebアプリ(React、Hono) |
| `packages/shared/` | 共通の処理と、updaterとupdater loaderに渡す設定 |

ビルドには[Vite](https://vite.dev/)、Cloudflareへのデプロイには[cf](https://developers.cloudflare.com/cf/)を使います。

updaterのテストは、ビルドしたファイルを、ローカルのWorkflowsとKVで実行します。Cloudflare APIとGitHub Releasesへの通信は、`packages/shared/test/` のモックで代替します。

## 開発

Node.js 22.19以上を使います。

```bash
npm ci
npm run check    # ビルド、Lint、フォーマットの確認、型チェック
npm run format   # フォーマット
npm test
```

## 配布する

バージョンは[changesets](https://github.com/changesets/changesets)で管理します。

1. 利用者に配布する変更のPRに、`npx changeset` で作成したファイルを含める。`packages/shared/` か `packages/loader/` だけを変更した場合も、updaterのバージョンは自動で上がる
2. `master` にマージすると、バージョンを上げるPR(Version Packages)が作成される
3. そのPRをマージすると、`hiyocord-updater@<バージョン>` のReleaseが作成され、updaterとupdater loaderが配布される

installerは、`master` にマージするたびにデプロイされます。

リポジトリのSettings > Releasesで、immutable releasesを有効にしておきます。

updater loaderがupdaterを更新する条件は、updaterがnexusを更新する条件と同じです(メジャーアップデートは対象外で、`paused` と `delay_hours` に従います)。ただし、動作確認とロールバックは行いません。不具合のあるバージョンを配布した場合は、修正版を公開してください。

## 未実装の機能

- サービスの削除
- Containersへの対応
- 問題のあるバージョンの配布を止める停止リスト
