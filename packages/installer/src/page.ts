import type { Form } from "./forms.ts";

interface Content {
  message: string;
  details?: string;
  /** 入力してからログインへ進むフォーム */
  form?: Form;
  links?: { href: string; label: string }[];
}

const WAIT = "<p><small>許可する画面では、配置するアカウントを1つだけ選んでください。許可した後、結果が出るまで数分かかることがあります。画面を閉じずにお待ちください。</small></p>";

const escape = (text: string) => text.replace(/[&<>"']/g, (it) => `&#${it.charCodeAt(0)};`);

export function renderPage({ message, details, form, links }: Content) {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>hiyocord</title>
<style>
:root { color-scheme: light dark; }
body { font-family: system-ui, sans-serif; line-height: 1.7; max-width: 48rem; margin: 0 auto; padding: 2rem 1rem; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 1rem; border: 1px solid GrayText; border-radius: .5rem; }
label { display: block; margin-top: 1rem; font-weight: bold; }
input { font: inherit; width: 100%; box-sizing: border-box; padding: .4rem; }
form button { margin-top: 1rem; }
button { font: inherit; padding: .6rem 1.2rem; }
</style>
</head>
<body>
<h1><a href="/" style="color: inherit; text-decoration: none">hiyocord</a></h1>
<p>${escape(message)}</p>
${details ? `<pre>${escape(details)}</pre>` : ""}
${form ? `<form method="post" action="/login" autocomplete="off">
<input type="hidden" name="kind" value="${escape(form.kind)}">
${form.fields.map((it) => `<label for="${it.name}">${escape(it.label)}</label>
<input id="${it.name}" name="${it.name}" type="${it.secret ? "password" : "text"}" required pattern="${escape(it.pattern.source)}" value="${escape(it.value ?? "")}" aria-describedby="${it.name}-help">
<small id="${it.name}-help">${escape(it.help)}</small>`).join("\n")}
<button>${escape(form.label)}</button>
</form>
${WAIT}` : ""}
${links ? `<ul>${links.map(({ href, label }) => `<li><a href="${escape(href)}">${escape(label)}</a></li>`).join("")}</ul>` : ""}
</body>
</html>`;
}
