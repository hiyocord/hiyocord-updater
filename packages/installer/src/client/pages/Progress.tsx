import { useCallback, useEffect, useRef, useState } from "react";
import type { SetupEvent } from "../../shared/events.ts";
import { runSetup, runUninstall } from "../api.ts";
import { List } from "../List.tsx";
import { Confirm } from "./Confirm.tsx";

/** 利用者の操作を待つか、処理が終わった状態 */
type Result = Exclude<SetupEvent, { type: "progress" }>;

export function Progress() {
  const [messages, setMessages] = useState<string[]>([]);
  const [result, setResult] = useState<Result>();
  const isStarted = useRef(false);

  const run = useCallback((work: (onEvent: (event: SetupEvent) => void) => Promise<void>) => {
    setResult(undefined);
    const onEvent = (event: SetupEvent) => {
      if (event.type === "progress") {
        setMessages((previous) => [...previous, event.message]);
      } else {
        setResult(event);
      }
    };
    const fail = (message: string) => setResult((current) => current ?? { type: "failed", message });
    work(onEvent)
      .then(() => fail("途中で接続が切れました。Cloudflareの画面で、途中のWorkerが残っていないか確認してください"))
      .catch((e: Error) => fail(e.message));
  }, []);

  useEffect(() => {
    if (isStarted.current) {
      return;
    }
    isStarted.current = true;
    run(start);
  }, [run]);

  useWarnBeforeClose(!result);

  if (result?.type === "confirm") {
    const { plan } = result;
    const services = plan.services.map((it) => it.name);
    return (
      <Confirm
        plan={plan}
        onConfirm={(deletesData) => run((onEvent) => runUninstall(services, deletesData, onEvent))}
      />
    );
  }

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
      {result?.type === "done" && (result.kind === "uninstall" ? <Uninstalled {...result} /> : <Done {...result} />)}
    </section>
  );
}

function getTitle(result: Result | undefined) {
  if (!result) {
    return "処理しています";
  }
  if (result.type === "done" && result.kind === "uninstall" && result.remaining.length > 0) {
    return "まだ終わっていません";
  }
  return result.type === "done" ? "完了しました" : "失敗しました";
}

type DoneEvent = Extract<Result, { type: "done" }>;

function Uninstalled({ remaining, kept, failed }: Extract<DoneEvent, { kind: "uninstall" }>) {
  return (
    <>
      {remaining.length > 0 && (
        <>
          <p className="message message-error" role="alert">
            1回で削除できる数を超えたため、nexusと次のサービスが残っています。もう一度実行すると、一覧を確認してから、続きを削除できます。
          </p>
          <List items={remaining} />
        </>
      )}
      {failed.length > 0 && (
        <>
          <p className="message message-error" role="alert">
            次のリソースは削除できませんでした。Cloudflareの画面で削除してください。R2は、ファイルが多いと、空にする処理が続いていることがあります。しばらく待ってから削除してください。
          </p>
          <List items={failed} />
        </>
      )}
      {kept.length > 0 && (
        <>
          <p>次のデータは残しています。不要になったら、Cloudflareの画面で削除してください。</p>
          <List items={kept} />
        </>
      )}
      {remaining.length > 0 ? (
        <a className="button" href="/uninstall">
          続きを削除する
        </a>
      ) : (
        <p>
          Discordのアプリは残っています。不要な場合は、
          <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">
            Discord Developer Portal
          </a>
          で削除してください。独自ドメインを使っていた場合は、証明書もCloudflareの画面に残っていることがあります。
        </p>
      )}
    </>
  );
}

function Done({ kind, nexusUrl, warning, fallbackUrl, domainError }: Exclude<DoneEvent, { kind: "uninstall" }>) {
  return (
    <>
      {warning && (
        <p className="message message-error" role="alert">
          {warning}。次回の定期実行時に再試行します。
        </p>
      )}
      {domainError && (
        <p className="message message-error" role="alert">
          nexusのデプロイは完了しましたが、独自ドメインを割り当てられませんでした: {domainError}
          。Cloudflareの画面で、nexusのWorkerの「Settings」→「Domains & Routes」から割り当ててください。
        </p>
      )}
      {fallbackUrl && (
        <p className="message">
          独自ドメインは、証明書が発行されるまで数分間つながらないことがあります。Discordの設定を保存できない場合は、しばらく待ってからやり直してください。
          <a href={fallbackUrl}>{fallbackUrl}</a> も引き続き使えます。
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
