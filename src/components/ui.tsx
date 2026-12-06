"use client";

import { useEffect, useId, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "primary" | "plain" | "danger" | "quiet"; busy?: boolean; small?: boolean };

export function Button({ kind = "plain", busy, small, className, children, disabled, ...rest }: ButtonProps) {
  const look = {
    primary: "bg-ink text-white border-ink hover:bg-head",
    plain: "bg-white text-ink border-ink hover:bg-wash",
    danger: "bg-white text-stop border-stop hover:bg-stop-wash",
    quiet: "bg-transparent text-link border-transparent hover:underline px-0",
  }[kind];
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      className={cx(
        "inline-flex items-center justify-center rounded-[3px] border font-semibold leading-tight disabled:cursor-not-allowed disabled:opacity-50",
        small ? "px-2.5 py-1 text-[0.87rem]" : "px-3.5 py-2",
        look,
        className,
      )}
    >
      {busy ? "Working…" : children}
    </button>
  );
}

export function Label({ htmlFor, children, hint }: { htmlFor?: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-1 block font-semibold">
      {children}
      {hint ? <span className="ml-2 font-normal text-ink-soft">{hint}</span> : null}
    </label>
  );
}

export function TextField({ label, hint, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label?: ReactNode; hint?: ReactNode }) {
  const id = useId();
  return (
    <div className={className}>
      {label ? (
        <Label htmlFor={id} hint={hint}>
          {label}
        </Label>
      ) : null}
      <input id={id} {...rest} className="field" />
    </div>
  );
}

export function TextArea({ label, hint, className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label?: ReactNode; hint?: ReactNode }) {
  const id = useId();
  return (
    <div className={className}>
      {label ? (
        <Label htmlFor={id} hint={hint}>
          {label}
        </Label>
      ) : null}
      <textarea id={id} {...rest} className="field" />
    </div>
  );
}

export function Select({ label, className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { label?: ReactNode }) {
  const id = useId();
  return (
    <div className={className}>
      {label ? <Label htmlFor={id}>{label}</Label> : null}
      <select id={id} {...rest} className="field">
        {children}
      </select>
    </div>
  );
}

export function Check({ label, hint, checked, onChange, disabled, type = "checkbox", name }: { label: ReactNode; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; type?: "checkbox" | "radio"; name?: string }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5 py-1">
      <input id={id} type={type} name={name} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-[0.2rem] h-4 w-4 shrink-0 accent-ink" />
      <label htmlFor={id} className={cx("leading-snug", disabled && "text-ink-soft")}>
        {label}
        {hint ? <span className="block text-[0.9rem] text-ink-soft">{hint}</span> : null}
      </label>
    </div>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: "info" | "ok" | "warn" | "stop"; title?: ReactNode; children?: ReactNode }) {
  const look = {
    info: "border-rule bg-wash",
    ok: "border-ok bg-ok-wash",
    warn: "border-warn bg-warn-wash",
    stop: "border-stop bg-stop-wash",
  }[tone];
  return (
    <div role={tone === "stop" ? "alert" : "status"} className={cx("rounded-[3px] border-l-4 px-3.5 py-2.5", look)}>
      {title ? <p className="font-semibold">{title}</p> : null}
      {children ? <div className={cx(title ? "mt-0.5" : "", "leading-snug")}>{children}</div> : null}
    </div>
  );
}

/** A status word with a shape as well as a colour, so it never depends on colour alone. */
export function Mark({ tone, children, title }: { tone: "ok" | "warn" | "stop" | "muted" | "info"; children: ReactNode; title?: string }) {
  const look = {
    ok: "text-ok",
    warn: "text-warn",
    stop: "text-stop",
    muted: "text-ink-soft",
    info: "text-ink",
  }[tone];
  const sign = { ok: "●", warn: "▲", stop: "■", muted: "○", info: "●" }[tone];
  return (
    <span title={title} className={cx("inline-flex items-baseline gap-1.5 whitespace-nowrap font-semibold", look)}>
      <span aria-hidden className="text-[0.62em]">
        {sign}
      </span>
      {children}
    </span>
  );
}

export function Section({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("border-t border-rule pt-5", className)}>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-[1.2rem]">{title}</h2>
        {aside ? <div className="text-ink-soft">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Dialog({ open, title, children, onClose, actions }: { open: boolean; title: string; children: ReactNode; onClose: () => void; actions: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onCancel={onClose} className="m-auto w-[min(34rem,92vw)] rounded-[4px] border border-ink bg-white p-0 text-ink backdrop:bg-ink/40">
      <div className="px-5 pb-4 pt-4">
        <h2 className="text-[1.2rem]">{title}</h2>
        <div className="mt-2 space-y-2 leading-snug">{children}</div>
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-rule bg-wash px-5 py-3">{actions}</div>
    </dialog>
  );
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return <p className="py-6 text-ink-soft">{what}…</p>;
}

export function ErrorNote({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return <Notice tone="stop">{error}</Notice>;
}

export { cx };
