import { useEffect, useRef, useState } from "react";
import type { SetupEvent } from "../../shared/events.ts";
import { runSetup } from "../api.ts";

type Result = Exclude<SetupEvent, { type: "progress" }>;

export function Progress() {
  const [messages, setMessages] = useState<string[]>([]);
  const [result, setResult] = useState<Result>();
  const isStarted = useRef(false);

  useEffect(() => {
    if (isStarted.current) {
      return;
    }
    isStarted.current = true;

    const onEvent = (event: SetupEvent) => {
      if (event.type === "progress") {
        setMessages((previous) => [...previous, event.message]);
      } else {
        setResult(event);
      }
    };
    const fail = (message: string) => setResult((current) => current ?? { type: "failed", message });
    start(onEvent)
      .then(() => fail("途中で接続が切れました。Cloudflareの画面で、作りかけのWorkerが残っていないか確かめてください"))
      .catch((e: Error) => fail(e.message));
  }, []);

  useWarnBeforeClose(!result);

  return (
    <section className="card">
      <h1>{getTitle(result)}</h1>
      {!result && <p>数分かかることがあります。終わるまで、この画面を閉じないでください。</p>}
      <ol className="progress" aria-live="polite">
        {messages.map((message) => (
          <li key={message}>{message}</li>
        ))}
        {!result && <li className="progress-running">処理しています…</li>}
      </ol>
      {result?.type === "failed" && (
        <>
          <p className="message message-error" role="alert">
            {result.message}
          </p>
          <a className="button" href="/">
            最初からやり直す
          </a>
        </>
      )}
      {result?.type === "done" && <Done {...result} />}
    </section>
  );
}

function getTitle(result: Result | undefined) {
  if (!result) {
    return "配置しています";
  }
  return result.type === "done" ? "完了しました" : "失敗しました";
}

function Done({ kind, nexusUrl, warning }: Extract<Result, { type: "done" }>) {
  return (
    <>
      {warning && (
        <p className="message message-error" role="alert">
          {warning}。1日1回の自動更新のときに、もう一度つなぎます。
        </p>
      )}
      {kind === "install" && (
        <>
          <p>最後に、Discord Developer Portalで次の2つを設定してください。</p>
          <dl className="settings">
            <dt>General Information の Interactions Endpoint URL</dt>
            <dd>
              <code>{nexusUrl}/interactions</code>
            </dd>
            <dt>OAuth2 の Redirects</dt>
            <dd>
              <code>{nexusUrl}/callback</code>
            </dd>
          </dl>
        </>
      )}
      <a className="button" href={nexusUrl}>
        管理画面を開く
      </a>
    </>
  );
}

async function start(onEvent: (event: SetupEvent) => void) {
  const params = new URLSearchParams(window.location.search);
  // 一度しか使えないコードを、URLと履歴に残さない
  window.history.replaceState(null, "", window.location.pathname);
  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state) {
    throw new Error(params.get("error_description") ?? "ログインが許可されませんでした");
  }
  await runSetup(code, state, onEvent);
}

function useWarnBeforeClose(isRunning: boolean) {
  useEffect(() => {
    if (!isRunning) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isRunning]);
}
