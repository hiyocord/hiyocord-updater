# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成
| ディレクトリ | 内容 |
|---|---|
| `src/` | 利用者のCloudflareで動くコード。updaterとupdater loaderを、それぞれ1つのファイルにまとめて配る |
| `scripts/` | 成果物の作成 |
| `test/` | テスト。ビルドしたファイルを、ローカルのWorkflowsとKVで動かす。Cloudflare APIとGitHub Releasesだけを `fake.ts` が代わる |

## 開発
Node.js 22.18以上を使います。

```bash
npm ci
npm run typecheck
npm test
```

## 配布する
1. `package.json` の `version` を上げてマージする
2. Actionsから `release` を実行する

リポジトリのSettings > Releasesで、immutable releasesを有効にしておきます。

updater loaderは新しい版をすぐに入れ、前の版には戻しません。壊れた版を配ったときは、直した版を出せば入れ替わります。

## まだないもの
- サービスの削除と、問題のある版を止める停止リスト
