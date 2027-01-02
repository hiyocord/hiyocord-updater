# 仕組みと責務

## 役割分担

|  | 責務 | Cloudflareのトークン |
| --- | --- | --- |
| [installer](../packages/installer/README.md) | nexus、updater、updater loaderをデプロイする。すべてを削除する機能もある | 利用者がログインしている間だけ使い、処理の完了後に失効させる |
| nexus | 設定と依頼をKVに書き込み、結果を表示する | 持たない |
| [updater](../packages/updater/src/index.ts) | nexusと各サービスを更新し、サービスを追加する | Worker、KV、D1、R2などを作成、変更できる |
| [updater loader](../packages/loader/src/index.ts) | 最新のupdaterをデプロイする | updaterだけを変更できる |

updaterは別のWorker(updater loader)が更新するため、updaterに不具合があっても、修正版を公開すれば復旧します。**updater loader自身は自動更新の対象外なので、機能を増やしません。** 共通の処理は[update.ts](../packages/shared/src/update.ts)にあり、変更するとupdater loaderにも影響します。

updaterのトークンは、アカウント内のすべてのWorker、KV、D1、R2、Queue、Workflowを操作できます。Workerの作成だけを許可する権限がないためです。実装上は、nexusと、updater自身が作成したWorker(タグ `hiyocord-service:<nexusの名前>`)だけを変更します。

## 更新対象のバージョン

- 取得元のリポジトリの `<ID>@<バージョン>` というタグから、最も新しい安定版を選びます。`1.3.0-beta.1` のようなプレリリースは対象外です。
- 現在より新しいバージョンにだけ更新します。現在のバージョンは、Workerのバージョンに付けたタグ(`workers/tag`)で判断します。
- メジャーアップデートは、自動では行いません。bindingが追加されたバージョンでは、必要なリソースを作成してから更新します。ただし、Durable Objectが追加されたバージョンには更新しません。0%でデプロイして動作を確認することができないためです。
- updater自身のbindingが追加されたバージョンには、自動では更新されません。installerの「自動更新を復旧する」で再デプロイします。
- 定期実行で新しいバージョンを検出すると、その実行の中で更新します。更新を遅らせる場合は、`delay_hours` を設定します。

## 更新の流れ

同じWorkerを変更する処理は、排他制御によって1つずつ実行します。nexusの更新とサービスの追加は、どちらもnexusのWorkerを変更するため、同時には実行しません。サービスの更新は、サービスごとに1つずつ実行します。Durable Object([lock.ts](../packages/updater/src/lock.ts))がWorkflowインスタンスのIDを記録し、そのインスタンスが終了するまで、ほかのインスタンスを待機させます。インスタンスが異常終了した場合も、ロックは自動で解放されます。

無料プランの[上限](https://developers.cloudflare.com/workflows/reference/limits/)は、CPU時間がステップごとに10ms、外部通信がインスタンスごとに50回です。このため、定期実行では更新対象ごとにインスタンスを起動し、各インスタンスの処理を複数のステップに分けています。

| ステップ | 内容 |
| --- | --- |
| `check` | `release.json` を取得し、現在のバージョンと比較する |
| `permissions` | サービスの場合は、nexusに登録済みの権限と比較する。増える場合は、ここで更新を保留する |
| `inputs` | サービスの場合は、利用者の入力が必須の `inputs` がすべて設定済みか確認する。足りなければ、入力されるまで更新を保留する |
| `assets` | 静的ファイルのうち、変更があったものだけをアップロードする。`_headers` と `_redirects` は配信せず、`code` で配信の設定として渡す |
| `current`、`create-*` | 現在のバージョンにないリソースを作成する。更新に失敗したら、ここで作成したものだけを削除する |
| `code` | Workerのコードをアップロードする。KVなどの設定とSecretは、現在のバージョンから引き継ぐ |
| `migrate-*` | D1のテーブルを更新する |
| `stage` | 新しいバージョンを**0%でデプロイ**する。この時点では、利用者のリクエストには前のバージョンが応答する |
| `health` | [Version overrides](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/)で新しいバージョンにだけリクエストを送り、`health_path` が200と自分のバージョンのIDを返すことを確認する。足りない値の名前(`missing`)が返された場合は、次の `setup-*` に進む |
| `setup-*`、`stage-setup`、`health-setup` | 値が足りない場合だけ、[サービスのセットアップ処理](#サービスが作る値)を呼び出す。作られた値をSecretに加えたバージョンを0%でデプロイし直し、もう一度動作を確認する |
| `promote` | 新しいバージョンに完全に切り替える(100%) |
| `triggers` | Workflow、Queueの受信、定期実行を登録する |
| `register` | サービスの場合は、新しいコマンドや権限をnexusに登録する |
| `restore`、`delete-versions` | 途中で失敗した場合に、前のバージョンに戻し、失敗したバージョンを削除する。残すと、次にアップロードするバージョンや設定の変更が、失敗したバージョンの設定を引き継ぐ |
| `bind` | nexusの場合は、`UPDATER` のservice bindingがなければ追加する。失敗しても更新は成功として扱い、結果に警告を記録する |

updater loaderは `check`、`code`、`promote` だけを行います。

## nexusとの連携

nexusとupdaterは、共有するKVを介して連携します。nexusは、依頼を書き込んだことを、service bindingの `UPDATER.notify(キー)` で通知します。定期実行を待たずにサービスを更新する場合は、KVを使わずに `UPDATER.update(Worker名, 同意した権限)` を呼びます。保留中の更新に同意する場合以外は、権限を空にします。この呼び出しでは `paused` と `delay_hours` に従いませんが、同意していない権限が増える場合は更新を保留します。同じサービスを更新中で、同意した権限もなければ、新しい更新は開始せずに `null` を返します。

| キー | 書き込む側 | 内容 |
| --- | --- | --- |
| `updater:request:<名前>:<一意な値>` | nexus | サービスの追加の依頼。処理が終わるとupdaterが削除する |
| `updater:install:<名前>` | updater | サービスの追加の結果 |
| `updater:values:<Worker名>:<一意な値>` | nexus | サービスに設定する値。処理が終わるとupdaterが削除する |
| `updater:configure:<Worker名>` | updater | 設定の変更の結果 |
| `updater:manifest:<Worker名>:<SHA-256>` | updater | nexusに登録するマニフェスト。nexusは、このキーの内容だけを登録する |
| `updater:discard:<Worker名>` | updater | 追加に失敗したサービスの登録を取り消すための許可。nexusは、このキーがある場合だけ取り消しを受け付ける |
| `updater:settings` | nexus | `paused`(自動更新を停止するか)、`delay_hours`(検出してから更新するまでの時間。定期実行は1日1回なので、20を指定すると約1日遅れる) |
| `updater:status:<Worker名>` | updater、updater loader | 最新の更新結果。同意や入力を待っている場合は、`pending` にバージョン、増える権限、足りない入力(`inputs`)を記録する |
| `updater:log:<Worker名>:<開始日時>` | updater | サービスの更新の履歴。更新したときと失敗したときに、日時、更新前後のバージョン(`from`、`to`)、エラーを記録する。90日後に自動で削除される |
| `manifest:<Worker名>` | nexus | 登録済みのマニフェスト。updaterは、同意済みの権限を調べるために読み取る |
| `updater:seen:<Worker名>` | updater、updater loader | 検出したバージョンと日時 |

nexusとupdaterの取得元は、KVではなくデプロイ時の設定で指定します。

nexusのURLが `workers.dev` の場合は、実行のたびに独自ドメインの有無を調べ、あればそちらを使います。追加済みのサービスの `NEXUS_URL` は変わらないため、`workers.dev` を無効にする場合は、サービスを追加し直してください。

## 独自ドメイン

nexusの独自ドメインは、installerの入力欄で指定します。サービスの独自ドメインは、nexusの「サービスを追加」で指定するか、追加した後にサービスの画面で変更します。どちらも省略でき、[Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)として割り当てます。

- デプロイ先と同じCloudflareアカウントで管理しているドメインが必要。DNSレコードと証明書は、Cloudflareが自動で作成する
- ほかのWorkerやDNSレコードが使っているドメインは、割り当てずにエラーにする
- デプロイと動作の確認が終わった後に割り当てる。証明書の発行には時間がかかることがあり、先に割り当てると動作を確認できないため。割り当てに失敗しても、デプロイは取り消さず、理由を画面に表示する
- `workers.dev` のURLも引き続き使える。nexusへの登録(`base_url`)とサービスの動作確認には、`workers.dev` のURLを使う
- サービスの独自ドメインは、`UPDATER.getDomains(Worker名)`、`addDomain(Worker名, ドメイン)`、`removeDomain(Worker名, ドメイン)` で操作する。コードや設定のバージョンは変わらないため、Workflowを使わずに処理する

コマンドだけを提供するサービスは、nexusからservice bindingで呼び出されるため、独自ドメインは不要です。サービスが自分のURLを使うときは、リクエストのURLから取得してください。

## サービスの追加

nexusは、取得元(`source`)と利用者の入力(`values`)をKVに書き込み、`UPDATER.notify()` を呼びます。通知が届かなかった依頼は、次回の定期実行で処理します。デプロイするバージョンは最初の検証時に固定し、途中で新しいバージョンが公開されても変更しません。

1. 依頼の形式、必要な入力(`release.json` の `inputs`)、nexusの状態を検証する
2. `<nexusの名前>-<サービスのID>` という名前の、仮のWorkerを作成する。Durable Objectのクラスもここで作成する。同名のWorkerが既にある場合は中止する
3. nexusとの相互認証に使う鍵(`HIYOCORD_*`)、`HIYOCORD_MANIFEST_ID`、`NEXUS_URL`、`NEXUS_PUBLIC_KEY` を設定する
4. nexusの更新と同じ手順で、リソースを作成して本体をデプロイし、動作を確認する。成果物には `health_path` が必要
5. 成果物の `manifest`(コマンドや権限)をnexusに登録する。IDはWorkerの名前になり、URL、公開鍵、サービスのバージョン(`service_version`)はupdaterが設定する
6. nexusに `SERVICE_<Workerの名前>` というservice bindingを追加する。このbindingは、nexusを更新しても引き継がれる

利用者は追加する前に内容を確認しているため、追加したサービスは承認なしで有効になります。ただし、更新によって権限が増える場合は、利用者がnexusの画面で同意するまで更新を保留し、現在のバージョンで動作し続けます。利用者がnexusの画面で無効にすると、更新しても無効のままです。追加に失敗した場合は、作成したリソースとnexusへの登録を削除し、失敗した理由を結果に記録します。

## 利用者が入力する値

`release.json` の `inputs` のうち利用者が変更できる値(`editable`)は、サービスを追加するときと、追加した後にnexusの画面で設定できます。設定方法の種類は、[サービスが作る値](#サービスが作る値)を参照してください。nexusは、値を表示せず、設定済みかどうかだけを表示します。

```json
{ "name": "API_KEY", "label": "APIキー", "help": "管理画面で発行します", "secret": true, "required": true }
```

- nexusは `UPDATER.getSettings(Worker名)` で一覧を取得する。現在のバージョンと配布中のバージョンの両方の `inputs` を返すので、更新する前に新しい値を設定できる
- 変更するときは、nexusが値をKVに書き込み(1日で失効)、`UPDATER.configure(Worker名, キー, 同意した権限)` を呼ぶ
- updaterは、**現在のバージョンに値だけを加えたバージョン**を0%でデプロイし、`health_path` を確認してから切り替える。動作しなければ元の値に戻す。コードは変わらない
- 権限を渡した場合(空の配列を含む)は、設定した後に更新も行う。保留中の更新を再開するときに使う

更新で必須の入力が増えた場合は、入力されるまで現在のバージョンで動作し続けます。**その間は不具合の修正も届かないので、できるだけ任意の入力(`required: false`)にしてください。** 任意の入力が足りないことを `health_path` の `missing` で返すと、更新は失敗します。

## 使えるリソース

成果物の `release.json` の `worker.bindings` に書いたリソースを、updaterが作成して接続します。

| `type` | 作成するもの | 補足 |
| --- | --- | --- |
| `kv_namespace` | KV | |
| `d1` | D1 | `migrations/<bindingの名前>/*.sql` を、ファイル名の順に1回ずつ適用する |
| `queue` | Queue | 受信する場合は `worker.queue_consumers` に書く |
| `r2_bucket` | R2のバケット | 利用者が先に、CloudflareでR2を有効にする必要がある |
| `workflow` | Workflow | `class_name` が必要。定期実行は `schedules` に書く |
| `durable_object_namespace` | Durable Object | `class_name` と、`worker.exports` での宣言が必要。サービスの追加時にだけ作成できる |
| `version_metadata`、`ai`、`browser`、`images` | なし | |

Workerの定期実行は `worker.crons` に書きます。無料プランでは、アカウント全体で5個までです。

```json
{
  "bindings": [
    { "type": "d1", "name": "DB" },
    { "type": "queue", "name": "JOBS" },
    { "type": "workflow", "name": "FLOW", "class_name": "Flow", "schedules": ["0 * * * *"] }
  ],
  "queue_consumers": [{ "binding": "JOBS", "settings": { "batch_size": 10 } }],
  "crons": ["0 0 * * *"]
}
```

- D1のテーブルは、新しいバージョンに切り替える前に更新します。**前のバージョンも動作し続けるSQLだけを使ってください。** 更新に失敗しても、テーブルは元に戻りません。
- SQLは1ファイルずつ実行し、適用済みのファイル名をD1の `d1_migrations` に記録します。公開したファイルは変更せず、新しいファイルを追加してください。
- bindingを減らしても、作成済みのリソースは削除しません。

## サービスが作る値

鍵やトークンなど、利用者ごとに違う値は、できるだけサービスが自分で作り、利用者の入力は必要なものだけにします。値の作り方はサービスが決めるので、種類は問いません。値はSecretとして保存されます。

`release.json` の `inputs` に、値ごとの設定方法を書きます。

```json
[
  { "name": "JWT_KEY", "setup": true },
  { "name": "API_KEY", "label": "APIキー" }
]
```

| 設定方法 | `setup` | `editable` | `required` |
| --- | --- | --- | --- |
| サービスだけが作る | `true` | `false`(既定値) | |
| サービスが作る。利用者も変更できる | `true` | `true` | |
| 利用者の入力が必須 | `false`(既定値) | `true`(既定値) | `true`(既定値) |
| 利用者の入力は任意 | `false`(既定値) | `true`(既定値) | `false` |

`setup` と `editable` の両方を `false` にすると、設定する方法がないため、デプロイを拒否します。

`health_path` では、値が足りなければ、その名前を `missing` に入れて503を返します。

```json
{ "version_id": "...", "missing": ["JWT_KEY"] }
```

updaterは、0%でデプロイした新しいバージョンの `health_path` を呼び出します。`missing` があれば、`Setup` で値を作ってSecretに保存し、もう一度 `health_path` を確認してから100%に切り替えます。

サービスは、`Setup` という名前付きエントリーポイントをexportし、要求された値を作って返します。`version_id` には、`health_path` と同じく自分のバージョンのIDを指定します。

```ts
export class Setup extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { names } = await request.json<{ names: string[] }>();
    const values = await createValues(names, this.env);
    return Response.json({ version_id: this.env.CF_VERSION_METADATA.id, values });
  }
}
```

- 呼び出すのは、`health_path` が `missing` を返したときだけです。既にある値は更新しても引き継がれ、作り直すことはできません。
- 利用者が入力した値や、D1などのリソースを使えます。呼び出す前に、D1のテーブルも更新します。
- **失敗すると再試行するので、何度呼び出されても問題ないように実装してください。** 外部のサービスに登録したものなどは、更新に失敗しても元に戻りません。
- 要求した値が足りない場合、空の場合、要求していない値が含まれる場合は、前のバージョンに戻します。
- エラーのメッセージは結果に記録されるので、値を含めないでください。`health_path` は公開されるので、`missing` には名前だけを入れてください。

`Setup` に公開URLはありません。updaterは、公開URLのない一時的なWorker([setup-runner.ts](../packages/updater/src/setup-runner.ts))を作成し、service bindingで `Setup` を呼び出します。一時的なWorkerは、受け取った値をservice bindingでupdaterに渡し、updaterがSecretに保存します。値は、Workflowsのステップの結果、KV、ログには残しません。処理が終わると、一時的なWorkerは削除します。

## 成果物

成果物を配布する場合は、次の要件を満たしてください。

- リポジトリの[immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases)を有効にし、公開したファイルを後から差し替えられないようにする
- `weather@1.2.0` のような `<ID>@<バージョン>` というタグのReleaseを作成し、`release.json` と `bundle.tar.gz` を添付する。`release.json` には `bundle.tar.gz` のSHA-256を記載する(破損の検出に使う)。IDを分ければ、1つのリポジトリで複数のサービスを配布できる
- `health_path` は、`/` で始まるパスにする。別のサイトのURLは指定できない
- `HIYOCORD_` で始まる名前と、`NEXUS_URL`、`NEXUS_PUBLIC_KEY` は、updaterが値を設定するため、bindingや入力の名前に使わない
- `bundle.tar.gz` は20MB以下、展開後は50MB以下にする
- 不具合のあるバージョンを公開した場合は、修正版を公開する。未更新の利用者への配布を止めるには、Releaseとタグを削除する
