# hiyocord-installer

画面に入力した値で、hiyocordをCloudflareに配置するWebアプリです。今は、installerを動かしているアカウントにだけ配置できます。

| 画面 | できること |
|---|---|
| 配置する | KV、nexus、updater、updater loaderを作る。nexusの本体はupdaterが取り込む。失敗したら、作ったものを消す |
| 自動更新を直す | 配置済みのnexusに、updater、updater loader、トークンを入れ直す。nexusの設定とデータは変えない |

## 値の扱い
- ログインで得た権限は保存せず、最後に失効させます。
- 入力は、ログインから戻るまでブラウザのCookie(HttpOnly、最長10分)に置きます。installerには保存しません。
- nexusの署名鍵と `JWT_SECRET` は配置するときに作り、利用者のWorkerのSecretにだけ保存します。
- **Cloudflare Accessが認証していないリクエストは、すべて403にします。**

## 初回の設定
1. デフォルトブランチへのマージで配置する。`CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` のSecretを使う。
2. Cloudflareの **Workers & Pages → hiyocord-installer → Access** で、使う人だけを許可する。
3. WorkerのURLを開き、表示された `https://…/callback` を、CloudflareのOAuthアプリのRedirect URLsに登録する。OAuthアプリは、秘密鍵を使わない設定(PKCE)にし、scopeに `workers-scripts.admin`、`account-api-tokens.write`、`workers-kv-storage.write` を付ける。
4. Workerの **Settings → Variables and Secrets** に、`OAUTH_CLIENT_ID`(Text)としてClient IDを登録する。
