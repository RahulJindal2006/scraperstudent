"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, del, formatWhen, getJson, postJson, putJson } from "@/lib/client";
import type { ContactedEntry, UploadParse } from "@/lib/contacted/parse";
import type { ContactedListRow } from "@/lib/contacted/store";
import type { UserSettings } from "@/lib/providers/keys";
import { Button, Check, Dialog, ErrorNote, Notice, Section } from "./ui";

type Counts = { fresh: number; existing: number; invalid: number };
type PastePreview = { kind: "paste"; entries: ContactedEntry[]; counts: Counts };
type FilePreview = { kind: "file"; counts: Counts } & UploadParse;
type Preview = PastePreview | FilePreview;

const SOURCE_LABELS: Record<string, string> = { pasted: "Pasted", file: "File", marked: "Marked in app" };
const PAGE = 100;

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function Contacted() {
  const [mode, setMode] = useState<"paste" | "file">("paste");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const [rows, setRows] = useState<ContactedListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [filtered, setFiltered] = useState(0);
  const [query, setQuery] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [settings, setSettings] = useState<UserSettings | null>(null);

  const load = useCallback(async (q: string, offset = 0) => {
    const d = await getJson<{ rows: ContactedListRow[]; total: number; filtered: number }>(`/api/contacted?q=${encodeURIComponent(q)}&limit=${PAGE}&offset=${offset}`);
    setRows((prev) => (offset ? [...prev, ...d.rows] : d.rows));
    setTotal(d.total);
    setFiltered(d.filtered);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load(query).catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load the list.")), 200);
    return () => clearTimeout(t);
  }, [query, load]);

  useEffect(() => {
    getJson<UserSettings>("/api/settings").then(setSettings).catch(() => {});
  }, []);

  async function previewFile(f: File, opts: { emailColumn?: number | null; includeNotContacted?: boolean } = {}) {
    const form = new FormData();
    form.set("file", f);
    if (opts.emailColumn !== undefined && opts.emailColumn !== null) form.set("emailColumn", String(opts.emailColumn));
    if (opts.includeNotContacted) form.set("includeNotContacted", "1");
    return api<FilePreview>("/api/contacted/preview", { method: "POST", body: form });
  }

  async function runPreview(opts: { emailColumn?: number | null; includeNotContacted?: boolean } = {}) {
    setBusy("preview");
    setError(null);
    setSaved(null);
    try {
      if (mode === "paste") setPreview(await postJson<PastePreview>("/api/contacted/preview", { text }));
      else if (file) setPreview(await previewFile(file, opts));
    } catch (e) {
      setPreview(null);
      setError(e instanceof Error ? e.message : "Could not read that.");
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (!preview) return;
    setBusy("save");
    setError(null);
    try {
      const out = await postJson<{ added: number; existing: number }>("/api/contacted", {
        entries: preview.entries,
        source: preview.kind === "file" ? "file" : "pasted",
        sourceDetail: preview.kind === "file" ? preview.fileName : null,
      });
      setSaved(`Added ${plural(out.added, "person", "people")} to your list.${out.existing ? ` ${plural(out.existing, "was", "were")} already on it.` : ""}`);
      setPreview(null);
      setText("");
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      await load(query);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: string) {
    await del(`/api/contacted?id=${id}`);
    await load(query);
  }

  async function clearAll() {
    setBusy("clear");
    try {
      await del("/api/contacted?all=1");
      setConfirmClear(false);
      await load(query);
    } finally {
      setBusy(null);
    }
  }

  const filePreview = preview?.kind === "file" ? preview : null;
  const includeAll = Boolean(filePreview && filePreview.statusColumn !== null && filePreview.skippedByStatus === 0 && Object.keys(filePreview.statusCounts).some((s) => /^(not contacted|\(blank\))$/i.test(s)));

  return (
    <div className="space-y-9">
      <div>
        <h1 className="text-[1.9rem]">Already contacted</h1>
        <p className="mt-2 max-w-[46rem] text-ink-soft">
          People you have already emailed. Nobody on this list is ever returned by a search or included in an export, and they are checked before any credit is spent on them. The list is private to your account.
        </p>
      </div>

      <Section title="Add people">
        <div className="mb-3 flex gap-1" role="tablist" aria-label="How to add people">
          {(["paste", "file"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => {
                setMode(m);
                setPreview(null);
                setError(null);
              }}
              className={`rounded-[3px] px-3 py-1.5 font-semibold ${mode === m ? "bg-ink text-white" : "hover:bg-wash"}`}
            >
              {m === "paste" ? "Paste addresses" : "Upload a file"}
            </button>
          ))}
        </div>

        {mode === "paste" ? (
          <div>
            <label htmlFor="paste" className="mb-1 block font-semibold">
              Paste emails in any format
            </label>
            <textarea
              id="paste"
              rows={6}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setPreview(null);
              }}
              placeholder={"One per line, separated by commas or semicolons, or a block copied from Gmail:\nJane Doe <jane@company.com>, sam@other.com"}
              className="field"
            />
            <p className="mt-1 text-[0.9rem] text-ink-soft">Every valid address is picked out. Everything else is ignored.</p>
          </div>
        ) : (
          <div>
            <label htmlFor="file" className="mb-1 block font-semibold">
              CSV or Excel file
            </label>
            <input
              id="file"
              ref={fileInput}
              type="file"
              accept=".csv,.xlsx,.txt,.tsv"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
              }}
              className="field"
            />
            <p className="mt-1 max-w-[46rem] text-[0.9rem] leading-snug text-ink-soft">
              Works with any list that has an email column, including a tracker exported from ScraperStudent. If the file has an Outreach status column, only rows you have marked as contacted are imported.
            </p>
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button onClick={() => runPreview()} busy={busy === "preview"} disabled={mode === "paste" ? !text.trim() : !file}>
            Preview
          </Button>
          <span className="text-ink-soft">Nothing is saved until you confirm.</span>
        </div>

        <div className="mt-3 space-y-3">
          <ErrorNote error={error} />
          {saved ? <Notice tone="ok">{saved}</Notice> : null}
        </div>

        {preview ? (
          <div className="mt-4 border border-ink bg-white p-4">
            <p className="text-[1.15rem] font-bold">
              {preview.counts.fresh.toLocaleString()} new, {preview.counts.existing.toLocaleString()} already on the list, {plural(preview.counts.invalid, preview.kind === "file" ? "row" : "line", preview.kind === "file" ? "rows" : "lines")} that{" "}
              {preview.counts.invalid === 1 ? "wasn't a valid email" : "weren't valid emails"}
            </p>

            {filePreview ? (
              <div className="mt-3 grid gap-x-8 gap-y-3 md:grid-cols-2">
                <div>
                  <label htmlFor="email-col" className="mb-1 block font-semibold">
                    Email column
                  </label>
                  <select id="email-col" className="field" value={filePreview.emailColumn ?? ""} onChange={(e) => runPreview({ emailColumn: Number(e.target.value), includeNotContacted: includeAll })}>
                    {filePreview.emailColumn === null ? <option value="">No email column found</option> : null}
                    {filePreview.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h || `Column ${i + 1}`}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[0.9rem] text-ink-soft">
                    Detected automatically{filePreview.sheetName ? ` on the “${filePreview.sheetName}” sheet` : ""}. Change it if it is wrong.
                  </p>
                </div>
                <div className="leading-snug">
                  <p className="font-semibold">Also imported when present</p>
                  <p className="text-ink-soft">
                    Name: {filePreview.nameColumn !== null ? filePreview.headers[filePreview.nameColumn] : "not found"}. Company: {filePreview.companyColumn !== null ? filePreview.headers[filePreview.companyColumn] : "not found"}. LinkedIn:{" "}
                    {filePreview.linkedinColumn !== null ? filePreview.headers[filePreview.linkedinColumn] : "not found"}.
                  </p>
                </div>
                {filePreview.statusColumn !== null ? (
                  <div className="md:col-span-2">
                    <p className="leading-snug">
                      This file has a “{filePreview.headers[filePreview.statusColumn]}” column:{" "}
                      {Object.entries(filePreview.statusCounts)
                        .map(([s, n]) => `${n} ${s}`)
                        .join(", ")}
                      .{filePreview.skippedByStatus ? ` ${plural(filePreview.skippedByStatus, "row", "rows")} marked “Not contacted” left out.` : ""}
                    </p>
                    <Check label="Import every row, including ones marked “Not contacted”" checked={includeAll} onChange={(v) => runPreview({ emailColumn: filePreview.emailColumn, includeNotContacted: v })} />
                  </div>
                ) : null}
              </div>
            ) : null}

            {preview.entries.length ? (
              <div className="mt-3 max-h-56 overflow-auto border border-rule">
                <table className="sheet">
                  <thead>
                    <tr>
                      <th>Email</th>
                      <th>Name</th>
                      <th>Company</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.entries.slice(0, 50).map((e) => (
                      <tr key={e.email}>
                        <td>{e.email}</td>
                        <td>{e.name ?? ""}</td>
                        <td>{e.company ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {preview.entries.length > 50 ? <p className="mt-1 text-[0.9rem] text-ink-soft">Showing the first 50 of {preview.entries.length.toLocaleString()}.</p> : null}

            <div className="mt-4 flex flex-wrap gap-2">
              <Button kind="primary" onClick={save} busy={busy === "save"} disabled={!preview.counts.fresh && !preview.counts.existing}>
                Add {plural(preview.counts.fresh, "person", "people")} to my list
              </Button>
              <Button onClick={() => setPreview(null)}>Cancel</Button>
            </div>
          </div>
        ) : null}
      </Section>

      <Section title="Matching">
        <ul className="max-w-[46rem] list-disc space-y-1 pl-5 leading-snug">
          <li>An exact address match is always skipped.</li>
          <li>The same person under a different address is skipped too, by LinkedIn URL or by name and company.</li>
          <li>Before paying for an email, a person whose name fits an address on this list (jane.doe@, jdoe@ and similar shapes) is skipped. Those show up in a search&apos;s Skipped tab, where you can include them anyway.</li>
        </ul>
        {settings ? (
          <div className="mt-3">
            <Check
              label="Also skip other people at companies I've already emailed"
              hint="Off by default. This is the starting value for new searches; each plan has its own switch."
              checked={settings.skipContactedCompanies}
              onChange={async (v) => {
                setSettings({ ...settings, skipContactedCompanies: v });
                setSettings(await putJson<UserSettings>("/api/settings", { skipContactedCompanies: v }));
              }}
            />
          </div>
        ) : null}
      </Section>

      <Section title="Your list" aside={`${total.toLocaleString()} ${total === 1 ? "person" : "people"}`}>
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <div className="min-w-[16rem] flex-1">
            <label htmlFor="search" className="mb-1 block font-semibold">
              Search
            </label>
            <input id="search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Email, name, company or file name" className="field" />
          </div>
          <a href="/api/contacted/export" className="inline-flex rounded-[3px] border border-ink bg-white px-3.5 py-2 font-semibold text-ink hover:bg-wash hover:no-underline">
            Export CSV
          </a>
          <Button kind="danger" onClick={() => setConfirmClear(true)} disabled={!total}>
            Clear all
          </Button>
        </div>

        {total === 0 ? (
          <p className="text-ink-soft">Your list is empty. Paste the addresses you have already emailed, or upload your tracker.</p>
        ) : rows.length === 0 ? (
          <p className="text-ink-soft">Nobody on your list matches “{query}”.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="sheet">
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Name</th>
                  <th>Company</th>
                  <th>Date added</th>
                  <th>Source</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>{r.email}</td>
                    <td>{r.name ?? ""}</td>
                    <td>{r.company ?? ""}</td>
                    <td className="whitespace-nowrap">{formatWhen(r.created_at).slice(0, 10)}</td>
                    <td>
                      {SOURCE_LABELS[r.source] ?? r.source}
                      {r.source_detail ? <span className="text-ink-soft">: {r.source_detail}</span> : null}
                    </td>
                    <td className="text-right">
                      <button type="button" onClick={() => remove(r.id)} className="font-semibold text-stop hover:underline" aria-label={`Delete ${r.email}`}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows.length < filtered ? (
          <div className="mt-3">
            <Button onClick={() => load(query, rows.length)}>Show more ({(filtered - rows.length).toLocaleString()} left)</Button>
          </div>
        ) : null}
      </Section>

      <Dialog
        open={confirmClear}
        title="Clear your whole list?"
        onClose={() => setConfirmClear(false)}
        actions={
          <>
            <Button onClick={() => setConfirmClear(false)}>Keep my list</Button>
            <Button kind="danger" busy={busy === "clear"} onClick={clearAll}>
              Clear all {total.toLocaleString()}
            </Button>
          </>
        }
      >
        <p>All {total.toLocaleString()} people will be removed, and future searches may return them again. Export a CSV first if you want a copy.</p>
      </Dialog>
    </div>
  );
}
