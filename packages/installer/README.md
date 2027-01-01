# hiyocord-installer

画面に入力した値で、利用者のCloudflareにhiyocordをデプロイするWebアプリです。

| 画面 | できること |
| --- | --- |
| 新しく配置する | KV、nexus、updater、updater loaderを作る。nexusの本体はupdaterがデプロイする。失敗したら、作ったものを消し、消せなかったものを画面に表示する |
| 自動更新を直す | デプロイ済みのnexusに、updaterとupdater loaderをデプロイし直し、トークンを作り直す。同じ名前でもhiyocordのものではないWorkerがあれば、何も変えずに中断する。nexusのKVと設定した値は引き継ぐが、新しいバージョンがあればnexusも更新し、updaterへのservice bindingがなければ足す |

## 値の扱い

- ログインで得た権限は保存せず、処理の終わりに失効させます。失効に失敗したら、画面に表示します。
- 入力は、ログインから戻るまでブラウザのCookie(HttpOnly、最長10分)に置きます。installerには保存しません。Cookieの値は暗号化していません。
- nexusの署名鍵と `JWT_SECRET` はデプロイするときに作り、利用者のWorkerのSecretにだけ保存します。

## 公開する
自分のCloudflareでinstallerを公開するときの手順です。

1. Cloudflareの **Manage Account → OAuth clients** で、OAuthアプリを作る。
   - 秘密鍵を使わない設定(PKCE)にする
   - scope: `workers-scripts.admin`、`account-api-tokens.write`、`workers-kv-storage.write`
   - Redirect URLs: `https://<installerのドメイン>/callback`
2. 次の環境変数を設定して、`npm run deploy -w hiyocord-installer` を実行する。

   | 名前 | 内容 |
   |---|---|
   | `OAUTH_CLIENT_ID` | OAuthアプリのClient ID |
   | `INSTALLER_DOMAIN` | 独自ドメイン。省略すると `workers.dev` で公開する |
3. ほかの人にも使ってもらう場合は、OAuthアプリをpublicにする。ロゴと、[client URLのドメインの所有確認](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)が必要。**publicにすると元に戻せない。**

GitHub Actionsでは、`master` へのマージでデプロイします。上の環境変数はVariablesに、`CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` はSecretsに登録します。トークンには、`INSTALLER_DOMAIN` をWorkerにつなぐ権限も必要です。
