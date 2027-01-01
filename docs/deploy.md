# 手動でデプロイする

自分でビルドしたupdaterとupdater loaderを、[Wrangler](https://developers.cloudflare.com/workers/wrangler/)で配置する開発者向けの手順です。

## 用意するもの
- Node.js 22.18以上
- 配置済みの[nexus](https://github.com/hiyocord/hiyocord-nexus/tree/master/packages/hiyocord-nexus)。Workerの名前、URL、KVのIDを使います

```bash
git clone https://github.com/hiyocord/hiyocord-updater
cd hiyocord-updater
npm ci
npm run build
npx wrangler login
```

## 1. updaterを配置する
`updater.json` を作ります。`<>` の部分と、`hiyocord-nexus` などのWorkerの名前を自分の環境に合わせます。

```json
{
  "name": "hiyocord-updater",
  "main": "dist/updater.js",
  "compatibility_date": "2026-08-20",
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"],
  "workers_dev": false,
  "preview_urls": false,
  "kv_namespaces": [{ "binding": "KV", "id": "<nexusのKVのID>" }],
  "workflows": [
    { "binding": "UPDATE", "name": "hiyocord-updater", "class_name": "UpdateWorkflow", "schedules": "17 4 * * *" }
  ],
  "vars": {
    "ACCOUNT_ID": "<アカウントID>",
    "SELF": "hiyocord-updater",
    "CAN_INSTALL": "1",
    "TARGETS": "[{\"name\":\"hiyocord-nexus\",\"url\":\"<nexusのURL>\",\"id\":\"hiyocord-nexus\",\"base\":\"https://github.com/hiyocord/hiyocord-nexus/releases/download\",\"channel\":\"hiyocord-nexus-stable\",\"publicKey\":\"<nexusの公開鍵>\"}]"
  }
}
```

- `TARGETS` の取得元と公開鍵は、[releases.ts](../install/releases.ts)の `NEXUS_RELEASE` にあります。
- `SELF` は `name` と同じ値にします。
- 変数とbindingは、すべて設定します。足りないと、updater loaderがupdaterを入れ替えられません。

[APIトークン](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)を、自分のアカウントを対象に、次の権限で作ります。名前はCloudflare APIでの表記です。

- `Workers Admin`
- `Workers KV Storage Write`

```bash
npx wrangler deploy --config updater.json
npx wrangler secret put UPDATE_TOKEN --config updater.json
```

## 2. 動作を確かめる
```bash
npx wrangler workflows trigger hiyocord-updater '{"target":"hiyocord-nexus"}' --config updater.json
npx wrangler workflows instances describe hiyocord-updater latest --config updater.json
```

手動で配置したnexusには版のタグがないので、**最初の実行で、配布中の版に入れ替わります。** 成功すると、nexusに `UPDATER` というservice bindingが付き、管理画面からサービスを追加できるようになります。

## 3. updater loaderを配置する
updaterを自分で更新する場合は、不要です。

`loader.json` を作ります。取得元と公開鍵は、[releases.ts](../install/releases.ts)の `UPDATER_RELEASE` にあります。**updaterの配布はまだ始まっていないので、公開鍵が書かれるまでこの手順は使えません。**

```json
{
  "name": "hiyocord-updater-loader",
  "main": "dist/loader.js",
  "compatibility_date": "2026-08-20",
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"],
  "workers_dev": false,
  "preview_urls": false,
  "kv_namespaces": [{ "binding": "KV", "id": "<nexusのKVのID>" }],
  "workflows": [
    { "binding": "LOAD", "name": "hiyocord-updater-loader", "class_name": "LoaderWorkflow", "schedules": "47 3 * * *" }
  ],
  "vars": {
    "ACCOUNT_ID": "<アカウントID>",
    "TARGET": "{\"name\":\"hiyocord-updater\",\"id\":\"hiyocord-updater\",\"base\":\"https://github.com/hiyocord/hiyocord-updater/releases/download\",\"channel\":\"hiyocord-updater-stable\",\"publicKey\":\"<updaterの公開鍵>\"}"
  }
}
```

APIトークンは、`Individual Workers Editor` の権限で、updaterのWorkerだけを対象にして作ります。

```bash
npx wrangler deploy --config loader.json
npx wrangler secret put UPDATE_TOKEN --config loader.json
npx wrangler workflows trigger hiyocord-updater-loader --config loader.json
```

updater loaderは自動更新されません。新しくするときは、ビルドし直して `wrangler deploy` を実行します。
