export function Home() {
  return (
    <>
      <section className="hero">
        <img src="/logo.png" alt="" width="200" height="200" />
        <h1>hiyocordを、あなたのCloudflareで動かす</h1>
        <p>画面の案内に沿って進めるだけで、Botの配置から自動更新の設定まで終わります。</p>
      </section>

      <nav className="choices" aria-label="メニュー">
        <a className="card choice" href="/install">
          <h2>新しく配置する</h2>
          <p>はじめての方はこちら。Discordのアプリの情報と、Cloudflareのアカウントを使います。</p>
        </a>
        <a className="card choice" href="/repair">
          <h2>自動更新を直す</h2>
          <p>更新が止まったときに、更新の仕組みだけを配置し直します。設定とデータは変わりません。</p>
        </a>
      </nav>

      <section className="card">
        <h2>入力した値と権限の扱い</h2>
        <ul>
          <li>入力した値は、あなたのCloudflareにだけ保存します。</li>
          <li>ログインで受け取る権限は、配置が終わったら無効にします。</li>
          <li>自動更新のために、WorkerとKVを操作できるトークンを、あなたのCloudflareの中に作ります。</li>
        </ul>
      </section>
    </>
  );
}
