# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成

| ディレクトリ | 内容 |
| --- | --- |
| `packages/updater/` | nexusとサービスを更新し、サービスを追加する |
| `packages/loader/` | updater loader |
| `packages/installer/` | 利用者のCloudflareにデプロイするWebアプリ(React、Hono)。配布中のupdaterとupdater loaderを使う |
| `packages/shared/` | 共通の処理と、updaterとupdater loaderに渡す設定 |

ビルドには[Vite](https://vite.dev/)、Cloudflareへのデプロイには[cf](https://developers.cloudflare.com/cf/)を使います。

updaterのテストは、ビルドしたファイルをローカルのWorkflowsとKVで動かします。Cloudflare APIとGitHub Releasesへの通信は、`packages/shared/test/` のモックで代替します。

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

1. 利用者に届けたい変更のPRに、`npx changeset` で作ったファイルを含める。`packages/shared/` か `packages/loader/` だけを変えた場合も、updaterのバージョンは自動で上がる
2. `master` にマージすると、バージョンを上げるPR(Version Packages)が作られる
3. そのPRをマージすると、`hiyocord-updater@<バージョン>` のReleaseで、updaterとupdater loaderが配られる

installerは、`master` にマージするたびにデプロイされます。

リポジトリのSettings > Releasesで、immutable releasesを有効にしておきます。

updater loaderは、updaterと同じ条件(メジャー更新は入れない、`paused` と `delay_hours` に従う)で新しいバージョンを入れます。動作は確かめず、前のバージョンにも戻しません。壊れたバージョンを配ったときは、直したバージョンを出せば入れ替わります。

## まだないもの

- サービスの削除と、問題のあるバージョンを止める停止リスト
