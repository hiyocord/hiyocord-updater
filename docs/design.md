# 仕組みと責務

## 分担

|  | 責務 | Cloudflareのトークン |
| --- | --- | --- |
| [installer](../packages/installer/README.md) | nexus、updater、updater loaderを配置する | 利用者がログインしている間だけ使い、終わったら失効させる |
| nexus | 設定と依頼をKVに書き、結果を表示する | 持たない |
| [updater](../packages/updater/src/index.ts) | nexusと各サービスを更新し、サービスを追加する | WorkerとKVを作成、変更できる |
| [updater loader](../packages/loader/src/index.ts) | 最新のupdaterを配置する | updaterだけを変更できる |

updaterを別のWorkerが入れ替えるので、壊れたupdaterを配っても、直した版を出せば復旧します。**updater loader自身は自動更新されないので、機能を増やしません。** 共通の処理は[update.ts](../packages/shared/src/update.ts)にあり、変更するとupdater loaderにも影響します。

updaterのトークンは、アカウント内のすべてのWorkerとKVを操作できます。Workerの作成だけを許す権限がないためです。コードの上では、nexusと、自分が作ったWorker(タグ `hiyocord-service:<nexusの名前>`)だけを変更します。

## 入れる版

- 取得元のリポジトリの `<ID>@<版>` というタグから、最も大きい版を選びます。`1.3.0-beta.1` のようなプレリリースは使いません。
- 今より大きい版だけを入れます。今の版は、Workerの版に付けたタグ(`workers/tag`)で判断します。
- メジャー更新と、KVなどが増える更新は入れません。
- 見つけたらすぐに入れます。待ちたい場合は `delay_hours` を設定します。

## 更新の流れ

無料プランの上限は、[CPU時間(10ms)がステップごと、外部通信(50回)が実行ごと](https://developers.cloudflare.com/workflows/reference/limits/)です。定期実行は対象ごとの実行を始めるだけにし、それぞれの実行をステップに分けています。

| ステップ | 内容 |
| --- | --- |
| `check` | `release.json` を読み、今の版と比べる |
| `assets` | 管理画面の新しいファイルだけを送る |
| `code` | Workerのコードを送る。KVなどの設定とSecretは今のものを引き継ぐ |
| `stage` | 新しい版を**0%で配置**する。利用者には前の版が応答し続ける |
| `health` | [Version overrides](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/)で新しい版にだけリクエストを送り、`health_path` が200と自分の版のIDを返すことを確かめる |
| `register` | サービスの場合は、新しいコマンドや権限をnexusに登録する |
| `promote` / `restore` | 動けば100%に切り替え、動かなければ前の版だけに戻す |

updater loaderは `check`、`code`、`promote` だけを行います。

## nexusとのやり取り

nexusと共有するKVを使います。nexusは、依頼を置いたことを `UPDATER.notify(キー)`(service binding)で知らせます。

| キー | 書く側 | 内容 |
| --- | --- | --- |
| `updater:request:<名前>:<毎回違う値>` | nexus | サービスの追加の依頼。終わったらupdaterが消す |
| `updater:install:<名前>` | updater | サービスの追加の結果 |
| `updater:settings` | nexus | `paused`(停止する)、`delay_hours`(見つけてから待つ時間。1日1回の実行なら、20で約1日) |
| `updater:status:<Worker名>` | updater、updater loader | 最後の結果 |
| `updater:seen:<Worker名>` | updater、updater loader | 見つけた版と日時 |

nexusとupdaterの取得元は、KVではなく配置するときの設定で決めます。

## サービスの追加

nexusは、取得元(`source`)と利用者の入力(`values`)をKVに書き、`UPDATER.notify()` を呼びます。知らせが届かなかった依頼は、次の定期実行で始めます。

1. 依頼の形式、必要な入力(`release.json` の `inputs`)、nexusの状態を確かめる
2. サービス用のKVと、`<nexusの名前>-<サービスのID>` という名前のWorkerを作る。既にあるWorkerは変更しない
3. nexusと互いを確かめるための鍵(`HIYOCORD_*`)、`HIYOCORD_MANIFEST_ID`、`NEXUS_URL`、`NEXUS_PUBLIC_KEY` を設定する
4. nexusの更新と同じ手順で本体を取り込み、動作を確かめる。成果物には `health_path` が必要
5. 成果物の `manifest`(コマンドや権限)をnexusに登録する。IDはWorkerの名前になり、URLと公開鍵はupdaterが入れる
6. nexusに `SERVICE_<Workerの名前>` というservice bindingを足す。nexusを更新しても引き継ぐ

サービスは、利用者がnexusの画面で承認するまで使われません。更新で権限が変わると、承認待ちに戻ります。追加に失敗したら、作ったものを消して結果に理由を書きます。

## 成果物

配布する側は、次のようにします。

- リポジトリの[immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases)を有効にし、公開したファイルを後から差し替えられないようにする
- `weather@1.2.0` のような `<ID>@<版>` というタグのReleaseを作り、`release.json` と `bundle.tar.gz` を付ける。IDが違えば、1つのリポジトリで複数のサービスを配れる
- 壊れた版を出したら、直した版を出す。まだ入れていない利用者に届かないようにするには、Releaseとタグを消す
