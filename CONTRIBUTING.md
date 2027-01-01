# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成
| ディレクトリ | 内容 |
|---|---|
| `src/` | 利用者のCloudflareで動くコード。updaterとupdater loaderを、それぞれ1つのファイルにまとめて配る |
| `scripts/` | 成果物の作成と署名 |
| `test/` | テスト。ビルドしたファイルを、ローカルのWorkflowsとKVで動かす。Cloudflare APIとGitHub Releasesだけを `fake.ts` が代わる |
| `releases.json` | nexusとupdaterの取得元と、署名を確かめる公開鍵 |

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

署名鍵は、リポジトリのSecretの `RELEASE_SIGNING_KEY` に登録し、対になる公開鍵を `releases.json` の `updater` に書きます。**updater loaderは配置したときの公開鍵を使い続けるので、署名鍵を失うと、配置済みの利用者に更新を届けられなくなります。**

updater loaderは新しい版をすぐに入れ、前の版には戻しません。壊れた版を配ったときは、直した版を出せば入れ替わります。

## まだないもの
- サービスの削除と、問題のある版を止める停止リスト
