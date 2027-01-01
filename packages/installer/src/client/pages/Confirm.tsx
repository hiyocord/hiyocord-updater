import { Fragment, useEffect, useState } from "react";
import type { UninstallPlan } from "../../shared/events.ts";
import { cancelUninstall } from "../api.ts";
import { List } from "../List.tsx";

interface ConfirmProps {
  plan: UninstallPlan;
  onConfirm: (deletesData: boolean) => void;
}

/** 削除するものの一覧を表示し、利用者の確認を待つ */
export function Confirm({ plan, onConfirm }: ConfirmProps) {
  const [deletesData, setDeletesData] = useState(false);
  const { workers, domains, kvId, tokens, services, rest, excluded } = plan;
  const hasData = services.some((it) => it.data.length > 0);

  // 確認せずに画面を離れたら、ログインで取得した権限を失効させる
  useEffect(() => {
    window.addEventListener("pagehide", cancelUninstall);
    return () => window.removeEventListener("pagehide", cancelUninstall);
  }, []);

  return (
    <section className="card">
      <h1>次のものを削除します</h1>
      <p>まだ何も削除していません。10分以内に確認してください。</p>

      <h2>nexusと自動更新</h2>
      <List
        items={[
          ...workers.map((it) => `Worker: ${it}`),
          ...domains.map((it) => `独自ドメイン: ${it}`),
          `KV: ${kvId}(nexusの設定と、サービスの登録)`,
          ...tokens.map((it) => `APIトークン: ${it}`),
        ]}
      />

      {services.map(({ name, domains, workflows, data, hasDurableObjects }) => (
        <Fragment key={name}>
          <h2>サービス: {name}</h2>
          <List
            items={[
              "Workerと、入力済みの値",
              ...domains.map((it) => `独自ドメイン: ${it}`),
              ...workflows,
              ...(hasDurableObjects ? ["Durable Objectのデータ(必ず削除されます)"] : []),
              ...data.map((it) => `${it}: ${deletesData ? "データごと削除します" : "残します"}`),
            ]}
          />
        </Fragment>
      ))}

      {rest.length > 0 && (
        <>
          <h2>次の回に削除するサービス</h2>
          <p>1回で調べられる数を超えています。今回の削除が終わった後に、もう一度実行してください。</p>
          <List items={rest} />
        </>
      )}
      {excluded.length > 0 && (
        <>
          <h2>削除しないWorker</h2>
          <p>nexusに接続していますが、hiyocordが作成したものではないため残します。</p>
          <List items={excluded} />
        </>
      )}

      {hasData && (
        <p>
          <label>
            <input type="checkbox" checked={deletesData} onChange={(event) => setDeletesData(event.target.checked)} />{" "}
            サービスのデータも削除する
          </label>
        </p>
      )}
      <p className="message message-error">削除すると、元に戻せません。</p>
      <div className="actions">
        <button type="button" className="button button-danger" onClick={() => onConfirm(deletesData)}>
          削除する
        </button>
        <a href="/">やめる</a>
      </div>
    </section>
  );
}
