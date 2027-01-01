# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成

| ディレクトリ | 内容 |
| --- | --- |
| `packages/updater/` | nexusとサービスを更新し、サービスを追加する |
| `packages/loader/` | updater loader |
| `packages/installer/` | 利用者のCloudflareに配置するWebアプリ(React、Hono)。配布中のupdaterとupdater loaderを使う |
| `packages/shared/` | 共通の処理と、updaterとupdater loaderに渡す設定 |

ビルドには[Vite](https://vite.dev/)、Cloudflareへの配置には[cf](https://developers.cloudflare.com/cf/)を使います。

updaterのテストは、ビルドしたファイルをローカルのWorkflowsとKVで動かします。Cloudflare APIとGitHub Releasesは、`packages/shared/test/` の代わりのものを使います。

## 開発

Node.js 22.19以上を使います。

```bash
npm ci
npm run check    # ビルド、書き方、型の確認
npm run format   # 書き方を揃える
npm test
```

## 配布する

版は[changesets](https://github.com/changesets/changesets)で管理します。

1. 利用者に届けたい変更のPRに、`npx changeset` で作ったファイルを含める。`packages/shared/` か `packages/loader/` だけを変えた場合も、updaterの版は自動で上がる
2. `master` にマージすると、版を上げるPR(Version Packages)が作られる
3. そのPRをマージすると、`hiyocord-updater@<版>` のReleaseで、updaterとupdater loaderが配られる

installerは、`master` にマージするたびに配置されます。

リポジトリのSettings > Releasesで、immutable releasesを有効にしておきます。

updater loaderは新しい版をすぐに入れ、前の版には戻しません。壊れた版を配ったときは、直した版を出せば入れ替わります。

## まだないもの

- サービスの削除と、問題のある版を止める停止リスト
