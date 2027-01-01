import { type FormEvent, useState } from "react";
import { type Field, FORMS, type SetupKind } from "../../shared/forms.ts";
import { startLogin } from "../api.ts";

const TEXT = {
  install: { title: "新しく配置する", submit: "Cloudflareにログインして配置する" },
  repair: { title: "自動更新を直す", submit: "Cloudflareにログインして直す" },
};

export function SetupForm({ kind }: { kind: SetupKind }) {
  const [isSubmitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = Object.fromEntries(
      Array.from(new FormData(event.currentTarget), ([name, value]) => [name, String(value)]),
    );
    setSubmitting(true);
    setError("");
    try {
      window.location.assign(await startLogin(kind, values));
    } catch (e) {
      setError((e as Error).message);
      setSubmitting(false);
    }
  };

  return (
    <section className="card">
      <h1>{TEXT[kind].title}</h1>
      {kind === "install" && (
        <p>
          先に
          <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">
            Discord Developer Portal
          </a>
          でアプリを作り、値を写してください。
        </p>
      )}
      <form onSubmit={submit} autoComplete="off">
        {FORMS[kind].map((field) => (
          <FieldInput key={field.name} field={field} />
        ))}
        {error && (
          <p className="message message-error" role="alert">
            {error}
          </p>
        )}
        <p className="message">次の画面では、配置するアカウントを1つだけ選んでください。</p>
        <button type="submit" className="button" disabled={isSubmitting}>
          {TEXT[kind].submit}
        </button>
      </form>
    </section>
  );
}

function FieldInput({ field }: { field: Field }) {
  const { name, label, help, pattern, isSecret, defaultValue } = field;
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <input
        id={name}
        name={name}
        type={isSecret ? "password" : "text"}
        required
        pattern={pattern}
        defaultValue={defaultValue}
        aria-describedby={`${name}-help`}
      />
      <small id={`${name}-help`}>{help}</small>
    </div>
  );
}
