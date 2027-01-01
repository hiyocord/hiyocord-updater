import { Home } from "./pages/Home.tsx";
import { Progress } from "./pages/Progress.tsx";
import { SetupForm } from "./pages/SetupForm.tsx";

const SOURCE_URL = "https://github.com/hiyocord/hiyocord-updater";

export function App() {
  return (
    <>
      <header className="header">
        <a href="/">
          <img src="/logo.png" alt="" width="40" height="40" />
          hiyocord
        </a>
      </header>
      <main className="main">
        <Page path={window.location.pathname} />
      </main>
      <footer className="footer">
        <a href={SOURCE_URL}>ソースコードと、手動デプロイの手順</a>
      </footer>
    </>
  );
}

function Page({ path }: { path: string }) {
  switch (path) {
    case "/":
      return <Home />;
    case "/install":
      return <SetupForm kind="install" />;
    case "/repair":
      return <SetupForm kind="repair" />;
    case "/uninstall":
      return <SetupForm kind="uninstall" />;
    case "/callback":
      return <Progress />;
    default:
      return (
        <section className="card">
          <h1>ページが見つかりません</h1>
          <a href="/">トップページに戻る</a>
        </section>
      );
  }
}
