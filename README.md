# hiyocord-updater

利用者のCloudflareに置き、署名付きの成果物でhiyocordを自動更新する2つの[Workflow](https://developers.cloudflare.com/workflows/)です。どちらも公開URLを持ちません。

| | 役割 | 更新のされ方 |
|---|---|---|
| [起動役](src/launcher.ts) | 最新のupdaterを配置する | 自動更新しない。壊れたらmanagerから入れ直す |
| [updater](src/updater.ts) | nexusと各サービスを更新する | 起動役が入れ替える |

別々のWorkerにするのは、壊れたupdaterを配っても、直した版を出せば起動役が入れ替えられるようにするためです。**起動役は後から直せないので、機能を増やしません。** 共通の処理は[release.ts](src/release.ts)にあり、変更すると起動役にも影響します。

## 入れる版
- 署名とハッシュが正しいものだけを入れます。
- 今より大きい版だけを入れます。正しい署名が付いた古い成果物を配られても、古い版には戻りません。今の版は、配置するときに付けるタグ(`workers/tag`)で判断します。
- メジャー更新と、KVなどが増える更新は入れません。managerで行う想定です。
- 見つけたらすぐに入れます。脆弱性の修正を遅らせないためです。問題のある版が取り下げられるのを待ちたい利用者だけ、`delay_hours` を設定します。

## updaterの流れ
無料プランの上限は、[CPU時間(10ms)がステップごと、外部通信(50回)が実行ごと](https://developers.cloudflare.com/workflows/reference/limits/)です。定期実行は対象ごとの実行を始めるだけにし、それぞれの実行をステップに分けています。

| ステップ | 内容 |
|---|---|
| `check` | `release.json` の署名を検証し、今の版と比べる |
| `assets` | 管理画面の新しいファイルだけを送る |
| `code` | Workerのコードを送る。KVなどの設定とSecretは今のものを引き継ぐ |
| `stage` | 新しい版を**0%で配置**する。利用者には前の版が応答し続ける |
| `health` | [Version overrides](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/)で新しい版にだけリクエストを送り、`health_path` が200と自分の版のIDを返すことを確かめる |
| `promote` / `restore` | 動けば100%に切り替え、動かなければ前の版だけに戻す |

## 設定
| 名前 | 内容 |
|---|---|
| `ACCOUNT_ID` | 利用者のアカウントID |
| `UPDATE_TOKEN`(Secret) | 更新専用トークン。起動役はupdaterだけを更新できる。updaterは、`CAN_INSTALL` があるときはWorkerとKVを作れる |
| `TARGET`(起動役)、`TARGETS`(updater) | 更新対象のJSON。項目は[types.ts](src/types.ts)を参照 |
| `KV` | nexusと同じKV。下の表を参照 |
| `UPDATE`(updater) | 自分自身のWorkflow |
| `SELF`(updater) | updater自身のWorkerの名前。nexusにつなぐときに使う |
| `CAN_INSTALL`(updater) | サービスを追加できるトークンを持つときに設定する |

## nexusとの分担
**トークンを持つのは起動役とupdaterだけで、nexusには渡しません。** 起動役とupdaterは公開URLを持たず、インターネットからは呼び出せません。nexusとは、共有するKVでやり取りします。nexusがupdaterを直接呼び出せるのは、依頼を置いたことを知らせる `UPDATER.notify(キー)`(service binding)だけです。

| キー | 書く側 | 内容 |
|---|---|---|
| `updater:request:<名前>:<毎回違う値>` | nexus | サービスの追加の依頼。終わったらupdaterが消す |
| `updater:install:<名前>` | updater | サービスの追加の結果 |
| `updater:settings` | nexus | `paused`(停止する)、`delay_hours`(見つけてから待つ時間。1日1回の実行なら、20で約1日) |
| `updater:status:<Worker名>` | 起動役、updater | 最後の結果 |
| `updater:seen:<Worker名>` | 起動役、updater | 見つけた版と日時 |

nexusが乗っ取られるとKVも書き換えられるので、KVでできることを絞っています。

- nexusとupdaterの更新は、**止めるか遅らせることだけ**ができます。取得元と公開鍵は、配置するときに決めます。
- サービスは追加できます。**新しいWorkerを作るだけで、既にあるWorkerは変更しません。** 追加したサービスの取得元と公開鍵はそのWorker自身の設定(`HIYOCORD_SOURCE`)に残し、後からKVで差し替えられないようにします。

## サービスの追加
nexusは、取得元(`source`)と利用者の入力(`values`)をKVに書き、そのキーを付けて `UPDATER.notify()` を呼びます。updaterはすぐに始め、依頼ごとの実行のIDを返します。KVの反映が遅れていれば、読めるまで待ちます。知らせが届かなかった依頼は、1日1回の定期実行で始めます。

1. 成果物の署名と、必要な入力(`release.json` の `inputs`)が揃っているかを確かめる
2. サービス用のKVと、`<nexusの名前>-<サービスのID>` という名前のWorkerを作る
3. 署名鍵(`HIYOCORD_*`)、`HIYOCORD_MANIFEST_ID`、`NEXUS_URL`、`NEXUS_PUBLIC_KEY` を設定する
4. nexusの更新と同じ手順で本体を取り込み、動作を確かめる
5. 成果物の `manifest`(コマンドや権限)をnexusに登録する。IDは `<nexusの名前>-<サービスのID>` になる。URLと公開鍵はupdaterが入れる
6. nexusに `SERVICE_<Workerの名前>` という名前のservice bindingを足す。`UPDATER` とともに、nexusを更新しても引き継ぐ

サービスは、利用者がnexusの画面で承認するまで使われません。サービスを更新したときもマニフェストを登録し直し、権限が変わっていれば承認待ちに戻ります。

失敗したら、作ったものを消して結果に理由を書きます。サービスの成果物には、nexusと同じく `health_path` が必要です。

**updaterのトークンは、アカウント内のすべてのWorkerとKVを操作できます。** Workerの作成だけを許す権限がないためです。コードの上では、自分が作ったWorker(タグ `hiyocord-service:<nexusの名前>`)とnexus以外には触れませんが、updaterの署名鍵が悪用されると、hiyocordと関係のないWorkerにも被害が及びます。

## 構成
| ディレクトリ | 内容 |
|---|---|
| `src/` | 利用者のCloudflareで動くコード。それぞれ1つのファイルにまとめて配る |
| `install/` | 利用者のCloudflareに配置する処理と、実際のCloudflareで動作を確かめる処理 |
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

署名鍵は、リポジトリのSecretの `RELEASE_SIGNING_KEY` に登録します。対になる公開鍵を `install/releases.ts` の `UPDATER_RELEASE` に書きます。**起動役は配置したときの公開鍵を使い続けるので、署名鍵を失うと、配置済みの利用者に更新を届けられなくなります。**

起動役は新しい版をすぐに入れ、動作確認で前の版に戻すこともしません。壊れた版を配ったときは、直した版を出せば入れ替わります。

## まだないもの
- 起動役の配置。今の `install/install.ts` は、updaterだけを配置する
- サービスの削除と、問題のある版を止める停止リスト
