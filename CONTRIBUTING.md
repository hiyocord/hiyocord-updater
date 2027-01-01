# 開発に参加する

先に[仕組みと責務](docs/design.md)を読んでください。

## 構成
| ディレクトリ | 内容 |
|---|---|
| `src/` | 利用者のCloudflareで動くコード。updaterとupdater loaderを、それぞれ1つのファイルにまとめて配る |
| `install/` | 利用者のCloudflareに配置する処理と、実際のCloudflareで動作を確かめる処理 |
| `scripts/` | ビルド、成果物の作成、署名、動作確認 |
| `test/` | テストと、CloudflareとGitHub Releasesの代わり |

## 開発
テストとスクリプトは、Node.js 22.18以上でTypeScriptのまま動きます。

```bash
npm ci
npm run typecheck
npm test
npm run pack && npm run smoke   # 配布する成果物を、ローカルのWorkflowsで動かす
```

## 配布する
1. `package.json` の `version` を上げてマージする
2. Actionsから `release` を実行する

署名鍵は、リポジトリのSecretの `RELEASE_SIGNING_KEY` に登録し、対になる公開鍵を `install/releases.ts` の `UPDATER_RELEASE` に書きます。**updater loaderは配置したときの公開鍵を使い続けるので、署名鍵を失うと、配置済みの利用者に更新を届けられなくなります。**

updater loaderは新しい版をすぐに入れ、前の版には戻しません。壊れた版を配ったときは、直した版を出せば入れ替わります。

## まだないもの
- `install/` からのupdater loaderの配置。今はupdaterだけを配置する
- サービスの削除と、問題のある版を止める停止リスト
