# hiyocord-installer

画面に入力した値で、利用者のCloudflareアカウントにhiyocordをデプロイするWebアプリです。

| 画面 | できること |
| --- | --- |
| 新規セットアップ | KV、nexus、updater、updater loaderを作成する。nexusの本体はupdaterがデプロイする。失敗した場合は作成したリソースを削除し、削除できなかったものを画面に表示する |
| 自動更新を復旧する | デプロイ済みのnexusに対して、updaterとupdater loaderを再デプロイし、トークンを再発行する。同名の無関係なWorkerがある場合は、何も変更せずに中止する。nexusのKVと設定値は引き継ぐ。新しいバージョンがあればnexusも更新し、updaterへのservice bindingがなければ追加する |
| アンインストールする | updater、updater loader、追加したサービス、nexusと、発行したトークンを削除する。先に一覧を表示し、利用者が確認した後に削除する。サービスのデータは、指定された場合だけ削除する。無料プランの外部通信の上限に収まらない場合は途中で終了し、もう一度実行すると続きから削除する |

## 値の扱い

- ログインで取得した権限は、処理の完了後に失効させます。アンインストールの確認を待つ間だけ、ブラウザのCookie(HttpOnly、最長10分)に保存し、確認せずに画面を離れた場合も失効させます。installerには保存しません。失効に失敗した場合は、画面に表示します。
- 入力は、ログインが完了するまで、ブラウザのCookie(HttpOnly、最長10分)に保存します。installerには保存しません。Cookieの値は暗号化していません。
- nexusの署名鍵と `JWT_SECRET` はデプロイ時に生成し、利用者のWorkerのSecretにのみ保存します。

## 公開する

自分のCloudflareアカウントでinstallerを公開する手順です。

1. Cloudflareの **Manage Account → OAuth clients** で、OAuthアプリを作成する。
   - client secretを使わない設定(PKCE)にする
   - scope: `workers-scripts.admin`、`account-api-tokens.write`、`workers-kv-storage.write`、`d1.write`、`workers-r2.write`
   - Redirect URLs: `https://<installerのドメイン>/callback`
2. 次の環境変数を設定して、`npm run deploy -w hiyocord-installer` を実行する。

   | 名前 | 内容 |
   |---|---|
   | `OAUTH_CLIENT_ID` | OAuthアプリのClient ID |
   | `INSTALLER_DOMAIN` | 独自ドメイン。省略すると `workers.dev` で公開する |
3. ほかの利用者にも公開する場合は、OAuthアプリをpublicにする。ロゴと、[client URLのドメインの所有確認](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)が必要。**publicにすると元に戻せない。**

GitHub Actionsでは、`master` へのマージでデプロイします。上の環境変数と、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` を、リポジトリのSecretsに登録します。`OAUTH_CLIENT_ID` か `INSTALLER_DOMAIN` がない場合は、デプロイを中止します。トークンには、`INSTALLER_DOMAIN` をWorkerに割り当てる権限も必要です。
