import type { SetupEvent } from "../shared/events.ts";
import type { SetupKind } from "../shared/forms.ts";

/** @returns Cloudflareにログインする画面のURL */
export async function startLogin(kind: SetupKind, values: Record<string, string>) {
  const response = await post("/api/login", { kind, values });
  const { url } = (await response.json()) as { url: string };
  return url;
}

/** デプロイを始め、進み具合が届くたびにonEventを呼ぶ */
export async function runSetup(code: string, state: string, onEvent: (event: SetupEvent) => void) {
  const response = await post("/api/setup", { code, state });
  if (!response.body) {
    throw new Error("進み具合を受け取れませんでした");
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
