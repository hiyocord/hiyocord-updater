# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成
| ディレクトリ | 内容 |
|---|---|
| `packages/updater/` | updaterとupdater loader。それぞれ1つのファイルにまとめて配る |
| `packages/installer/` | 利用者のCloudflareに配置するWebアプリ |

updaterのテストは、ビルドしたファイルをローカルのWorkflowsとKVで動かします。Cloudflare APIとGitHub Releasesだけを `fake.ts` が代わります。

## 開発
Node.js 22.18以上を使います。

```bash
npm ci
npm run typecheck
npm test
```

## 配布する
installerは、デフォルトブランチへのマージで配置されます。updaterは次の手順で配ります。

1. `packages/updater/package.json` の `version` を上げてマージする
2. Actionsから `release` を実行する

リポジトリのSettings > Releasesで、immutable releasesを有効にしておきます。

updater loaderは新しい版をすぐに入れ、前の版には戻しません。壊れた版を配ったときは、直した版を出せば入れ替わります。

## まだないもの
- サービスの削除と、問題のある版を止める停止リスト
