export function Home() {
  return (
    <>
      <section className="hero">
        <img src="/logo.png" alt="" width="200" height="200" />
        <h1>hiyocordを、お使いのCloudflareアカウントで動かす</h1>
        <p>画面の案内に沿って進めるだけで、Botのデプロイから自動更新の設定まで完了します。</p>
      </section>

      <nav className="choices" aria-label="メニュー">
        <a className="card choice" href="/install">
          <h2>新規セットアップ</h2>
          <p>はじめての方はこちら。Discordのアプリの情報と、Cloudflareのアカウントを使います。</p>
        </a>
        <a className="card choice" href="/repair">
          <h2>自動更新を復旧する</h2>
          <p>自動更新が止まったときに、updaterを再デプロイします。nexusの設定とデータは引き継がれます。</p>
        </a>
        <a className="card choice" href="/uninstall">
          <h2>アンインストールする</h2>
          <p>nexusと追加したサービスを、お使いのCloudflareアカウントから削除します。</p>
        </a>
      </nav>

      <section className="card">
        <h2>入力した値と権限の扱い</h2>
        <ul>
          <li>入力した値は、お使いのCloudflareアカウントにのみ保存します。</li>
          <li>ログインで取得した権限は、処理の完了後に失効させます。</li>
          <li>
            自動更新とサービスの追加のために、WorkerやKV、D1、R2などを操作できるトークンを、お使いのCloudflareアカウントに作成します。
          </li>
        </ul>
      </section>
    </>
  );
}
