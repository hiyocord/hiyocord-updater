# 手動でデプロイする

installerを使わず、自分でビルドしたupdaterとupdater loaderをデプロイする手順です。

## 用意するもの

- Node.js 22.19以上
- デプロイ済みの[nexus](https://github.com/hiyocord/hiyocord-nexus/tree/master/packages/hiyocord-nexus)。Workerの名前、URL、KVのIDを使います

```bash
git clone https://github.com/hiyocord/hiyocord-updater
cd hiyocord-updater
npm ci
npx cf auth login

export CLOUDFLARE_ACCOUNT_ID=<アカウントID>
export NEXUS_NAME=<nexusのWorkerの名前>
export NEXUS_URL=<nexusのURL>
export NEXUS_KV_ID=<nexusのKVのID>
```

## 1. updaterをデプロイする

[APIトークン](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)を、自分のアカウントを対象に、次の権限で作ります。名前はCloudflare APIでの表記です。

- `Workers Admin`
- `Workers KV Storage Write`

`packages/updater/secrets.json` に書いてデプロイします。終わったら、このファイルは消します。

```json
{ "UPDATE_TOKEN": "<作ったトークン>" }
```

```bash
npm run deploy -w hiyocord-updater -- --secrets-file secrets.json
```

`<nexusの名前>-updater` というWorkerができます。

## 2. 動作を確かめる

```bash
npx cf workflows instances create "$NEXUS_NAME-updater" --params '{"type":"nexus"}'
```

結果は、Cloudflareの画面の **Workflows** で確かめます。

手動でデプロイしたnexusにはバージョンのタグがないので、**最初の実行で、配布中のバージョンに入れ替わります。** 成功すると、nexusに `UPDATER` というservice bindingが付き、管理画面からサービスを追加できるようになります。

## 3. updater loaderをデプロイする

updaterを自分で更新する場合は、不要です。**updaterの最初のReleaseが出るまで、この手順は使えません。**

APIトークンは、`Individual Workers Editor` の権限で、`<nexusの名前>-updater` だけを対象にして作ります。1と同じように `packages/loader/secrets.json` に書きます。

```bash
npm run deploy -w hiyocord-updater-loader -- --secrets-file secrets.json
npx cf workflows instances create "$NEXUS_NAME-updater-loader"
```

updater loaderは自動更新されません。新しくするときは、もう一度 `npm run deploy` を実行します。
