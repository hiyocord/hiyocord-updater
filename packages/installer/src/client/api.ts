import type { SetupEvent } from "../shared/events.ts";
import type { SetupKind } from "../shared/forms.ts";

/** @returns Cloudflareのログイン画面のURL */
export async function startLogin(kind: SetupKind, values: Record<string, string>) {
  const response = await post("/api/login", { kind, values });
  const { url } = (await response.json()) as { url: string };
  return url;
}

type OnEvent = (event: SetupEvent) => void;

/** デプロイを開始し、進捗が届くたびにonEventを呼び出す */
export const runSetup = (code: string, state: string, onEvent: OnEvent) =>
  receive("/api/setup", { code, state }, onEvent);

/** @param services 利用者が内容を確認したサービス */
export const runUninstall = (services: string[], deletesData: boolean, onEvent: OnEvent) =>
  receive("/api/uninstall", { services, deletesData }, onEvent);

/** 画面を閉じるときにも送信できるように、応答を待たない */
export const cancelUninstall = () => void navigator.sendBeacon("/api/cancel");

async function receive(path: string, body: object, onEvent: OnEvent) {
  const response = await post(path, body);
  if (!response.body) {
    throw new Error("進捗を受信できませんでした");
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const lines = (buffer + chunk.value).split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      onEvent(JSON.parse(line));
    }
  }
}

async function post(path: string, body: object) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const { error } = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(error ?? `通信に失敗しました (${response.status})`);
  }
  return response;
}
