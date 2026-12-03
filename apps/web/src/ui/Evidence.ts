import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useTarget, settle, goBack, focusFix, type Target } from "./deepLink.js";
import type { VNode } from "preact";
import { html } from "./html.js";
import { Modal, Field } from "./Modal.js";
import {
  evidence, evidenceToInput, controls,
  type Evidence as EvidenceRow, type EvidenceInput, type Freshness, type Control, type ApiError,
} from "../persistence/apiClient.js";
import { plural, localDay } from "./format.js";
import { SummaryBand, type Slice } from "./pageParts.js";

/** The 30-60-90 ladder the API computes. Order matters: worst first. */
const FRESHNESS: { key: Freshness; label: string; colour: string; note: string }[] = [
  { key: "stale", label: "Stale", colour: "#D2333D", note: "older than 90 days" },
  { key: "due", label: "Due", colour: "#D75A12", note: "60–90 days" },
  { key: "ageing", label: "Ageing", colour: "#A15F00", note: "30–60 days" },
  { key: "fresh", label: "Fresh", colour: "#14915A", note: "within 30 days" },
  { key: "unknown", label: "No date", colour: "#97A0B1", note: "never recorded" },
];

const TYPES = ["Document", "Screenshot", "Export", "Report", "Approval", "Minutes", "Assessment", "Log"];

const today = (): string => localDay();
const blank = (): EvidenceInput => ({
  name: "", type: "Document", owner: "", ownerEmail: "", collectedDate: today(),
  nextReview: null, notes: "", controlIds: [],
});

/**
 * The evidence register.
 *
 * Freshness is the whole point: an assessor wants recent proof, and evidence
 * decays. The badge and the age both come from the API so the register and the
 * dashboard cannot disagree about what counts as stale.
 */
/** Bytes, as a person would say them. */
function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The attached document, and the controls for it.
 *
 * Its own component because it holds state per row — which file is being
 * uploaded, and what went wrong — and a single piece of state on the screen
 * would make every row show the same error.
 *
 * The download is an ordinary link rather than a fetch. The server sends the
 * file as an attachment, so the browser saves it without leaving the page,
 * and the session cookie goes along on its own.
 */
function FileCell({
  evidence: e,
  canEdit,
  onChanged,
}: {
  evidence: EvidenceRow;
  canEdit: boolean;
  onChanged: () => void;
}): VNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function pick(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      await evidence.attach(e.id, file);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      // Let the same file be chosen again after a failure.
      input.value = "";
    }
  }

  async function detach(): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await evidence.detach(e.id);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (busy) return html`<span class="muted">Working…</span>`;

  return html`
    ${error ? html`<div class="err" style="margin:0 0 4px">${error}</div>` : null}
    ${e.file_name
      ? html`<div class="file-cell">
          <a href=${evidence.fileUrl(e.id)} download=${e.file_name} title=${e.file_name}>
            ${e.file_name}
          </a>
          <span class="muted">${e.file_size == null ? "" : humanSize(e.file_size)}</span>
          ${canEdit
            ? html`<button class="linkish danger" type="button" onClick=${detach}>Remove</button>`
            : null}
        </div>`
      : canEdit
        ? html`<label class="linkish file-pick">
            Attach a file
            <input type="file" onChange=${pick} />
          </label>`
        : html`<span class="muted">—</span>`}`;
}

/** Rows per page when the server pages the list. */
const PAGE = 100;
/** Above this many items the list is paged by the server (0.3.1 item 7). */
const BIG = 1000;

export function Evidence({ itemLabel, canEdit }: { itemLabel: string; canEdit: boolean }): VNode {
  const [rows, setRows] = useState<EvidenceRow[]>([]);
  const [catalogue, setCatalogue] = useState<Control[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [q, setQ] = useState("");
  const [freshness, setFreshness] = useState("");

  const [editing, setEditing] = useState<EvidenceRow | null>(null);
  // Opened from a link such as the Golden thread's fix buttons.
  const target = useTarget("evidence");
  const [opened, setOpened] = useState<Target | null>(null);
  const [draft, setDraft] = useState<EvidenceInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");

  /**
   * Big-list mode (0.3.1 item 7): more than BIG items are paged, searched and
   * filtered by age by the server, and the age boxes count the whole list from
   * the summary. Below that the whole list is loaded and everything happens
   * here, as before.
   */
  const [big, setBig] = useState<{ total: number; all: number; byFreshness: Record<string, number> } | null>(null);
  const [sentQ, setSentQ] = useState("");
  const [moreBusy, setMoreBusy] = useState(false);
  /** A new search or age's first page is on its way: Show more waits for it. */
  const [pageBusy, setPageBusy] = useState(false);
  /** A page or item that could not be read; the rows already shown stay. */
  const [pageError, setPageError] = useState("");
  /** Each load takes a number; a late answer to an older load is dropped. */
  const current = useRef(0);
  /** The latest linked item asked for; an older answer is dropped. */
  const linkAsk = useRef(0);

  async function firstLoad(): Promise<void> {
    const ticket = ++current.current;
    const fresh = (): boolean => ticket === current.current;
    const narrowed = Boolean(q.trim() || freshness);
    const first = await evidence.page({ limit: PAGE, q, freshness });
    if (!fresh()) return;
    if (first.all <= BIG) {
      const all = first.all <= PAGE && !narrowed ? first.evidence : (await evidence.list()).evidence;
      if (!fresh()) return;
      setBig(null);
      setRows(all);
      return;
    }
    const summary = await evidence.summary();
    if (!fresh()) return;
    setSentQ(q);
    setBig({ total: first.total, all: first.all, byFreshness: summary.byFreshness });
    setRows(first.evidence);
  }

  /** Big-list mode: a page for the current search and age, and a fresh summary. */
  async function serverPage(offset: number): Promise<void> {
    const ticket = ++current.current;
    if (!offset) setPageBusy(true);
    setPageError("");
    let r: Awaited<ReturnType<typeof evidence.page>>;
    let summary: Awaited<ReturnType<typeof evidence.summary>>;
    try {
      [r, summary] = await Promise.all([evidence.page({ limit: PAGE, offset, q: sentQ, freshness }), evidence.summary()]);
    } catch (err) {
      if (ticket === current.current) { setPageError((err as Error).message); setPageBusy(false); }
      return;
    }
    if (ticket !== current.current) return;
    setPageBusy(false);
    setBig({ total: r.total, all: r.all, byFreshness: summary.byFreshness });
    setRows((prev) => {
      if (!offset) return r.evidence;
      const have = new Set(prev.map((row) => row.id));
      return [...prev, ...r.evidence.filter((row) => !have.has(row.id))];
    });
  }

  useEffect(() => {
    let live = true;
    Promise.all([firstLoad(), controls.list()])
      .then(([, c]) => { if (live) setCatalogue(c.controls); })
      .catch((err: Error) => live && setError(err.message))
      .finally(() => live && setLoading(false));
    return () => { live = false; current.current++; };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setSentQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    if (!big) return;
    void serverPage(0);
  }, [sentQ, freshness]);

  const reload = async (): Promise<void> => (big ? serverPage(0) : firstLoad());

  /**
   * A file attached or taken off changes only that row: it is read again on
   * its own and put back in place, so the rows loaded with Show more stay.
   */
  const refreshRow = async (id: string): Promise<void> => {
    try {
      const { evidence: one } = await evidence.get(id);
      setRows((prev) => prev.map((row) => (row.id === id ? one : row)));
    } catch (err) {
      setPageError((err as Error).message);
    }
  };

  async function showMore(): Promise<void> {
    setMoreBusy(true);
    try { await serverPage(rows.length); } finally { setMoreBusy(false); }
  }

  const shown = useMemo(() => {
    if (big) return rows;
    const needle = q.trim().toLowerCase();
    return rows.filter(
      (e) =>
        (!freshness || e.freshness === freshness) &&
        (!needle ||
          e.name.toLowerCase().includes(needle) ||
          e.type.toLowerCase().includes(needle) ||
          e.owner.toLowerCase().includes(needle)),
    );
  }, [rows, q, freshness, big]);

  const byRef = useMemo(() => {
    const map = new Map<string, Control>();
    for (const c of catalogue) map.set(c.id, c);
    return map;
  }, [catalogue]);

  function open(row: EvidenceRow | null): void {
    setEditing(row);
    setDraft(row ? evidenceToInput(row) : blank());
    setFormError("");
  }
  const close = (): void => {
    setEditing(null);
    setDraft(null);
    const from = opened;
    setOpened(null);
    goBack(from);
  };
  const set = (patch: Partial<EvidenceInput>): void =>
    setDraft((d) => (d ? { ...d, ...patch } : d));

  // Leaving the screen makes any linked answer still on its way a late one.
  useEffect(() => () => { linkAsk.current++; }, []);

  useEffect(() => {
    if (!target || !rows.length) return;
    const row = rows.find((e) => e.id === target.id);
    settle("evidence");
    const show = (found: EvidenceRow): void => {
      setOpened(target);
      open(found);
      if (target.fix) focusFix(target.fix);
    };
    if (row) { linkAsk.current++; show(row); return; }
    if (!big) { setError("That evidence is no longer recorded."); return; }
    // A big list has only a page loaded: read the item on its own. A problem
    // is said inside the screen; a late answer is dropped.
    const ask = ++linkAsk.current;
    evidence.get(target.id)
      .then((r) => { if (ask === linkAsk.current) show(r.evidence); })
      .catch((err: ApiError) => ask === linkAsk.current && setPageError(err.status === 404 ? "That evidence is no longer recorded." : err.message));
  }, [target, rows]);

  async function submit(e: Event): Promise<void> {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setFormError("");
    try {
      if (editing) await evidence.update(editing.id, draft);
      else await evidence.create(draft);
      await reload();
      close();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!editing) return;
    setBusy(true);
    try {
      await evidence.remove(editing.id);
      await reload();
      close();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** Toggle one control on the draft's link list. */
  const toggleLink = (id: string): void =>
    setDraft((d) => {
      if (!d) return d;
      const linked = new Set(d.controlIds ?? []);
      if (linked.has(id)) linked.delete(id);
      else linked.add(id);
      return { ...d, controlIds: [...linked] };
    });

  if (loading) return html`<div class="card pad muted">Loading…</div>`;
  if (error) return html`<div class="card pad err">${error}</div>`;

  /** How many items are of one age: in the whole list (a big list counts it on the server). */
  const ageCount = (k: string): number => (big ? big.byFreshness[k] ?? 0 : rows.filter((e) => e.freshness === k).length);

  const meta = (key: Freshness): (typeof FRESHNESS)[number] =>
    FRESHNESS.find((f) => f.key === key) ?? FRESHNESS[FRESHNESS.length - 1]!;

  return html`<>
    <${SummaryBand}
      lead=${html`<b>${ageCount("fresh")} of ${big ? big.all : rows.length}</b>pieces of evidence are fresh<small>collected in the last 30 days</small>`}
      slices=${([["fresh", "good"], ["ageing", "info"], ["due", "warn"], ["stale", "bad"], ["unknown", "none"]] as const).map(([k, tone]) => ({
        label: `${meta(k).label} · ${meta(k).note}`,
        value: ageCount(k),
        tone,
        on: freshness === k,
        onPick: () => setFreshness(freshness === k ? "" : k),
      })) as Slice[]}
      note="An auditor wants recent proof: stale items need a newer copy." />

    <div class="card pad">
      <div class="toolbar">
        <input type="search" maxLength=${200} aria-label="Search evidence" placeholder="Search evidence…" value=${q}
               onInput=${(e: Event) => setQ((e.target as HTMLInputElement).value)} />
        <select aria-label="Age" value=${freshness} onChange=${(e: Event) => setFreshness((e.target as HTMLSelectElement).value)}>
          <option value="">All ages</option>
          ${FRESHNESS.map((f) => html`<option value=${f.key}>${f.label}</option>`)}
        </select>
        <div class="toolbar-note muted" aria-live="polite">${big ? `${shown.length} of ${big.total}` : `${shown.length} of ${rows.length}`}</div>
        ${canEdit
          // Proof is added where it proves something, so it is linked as it arrives.
          ? html`<span class="ev-where muted">To add evidence, open a <a href="#/controls">control</a> and use Upload a file.</span>`
          : null}
      </div>

      <table>
        <thead>
          <tr>
            <th>Evidence</th>
            <th style="width:120px">Type</th>
            <th style="width:150px">Owner</th>
            <th style="width:120px">Collected</th>
            <th style="width:110px">Age</th>
            <th style="width:90px">Linked</th>
            <th style="width:210px">Document</th>
          </tr>
        </thead>
        <tbody>
          ${shown.map((e) => {
            const f = meta(e.freshness);
            return html`
              <tr key=${e.id} class=${canEdit ? "clickable" : ""}
                  onClick=${canEdit ? () => open(e) : undefined}>
                <td>
                  <div>${e.name}</div>
                  ${e.notes
                    ? html`<div class="muted" style="font-size:11.5px">${e.notes}</div>`
                    : null}
                </td>
                <td class="muted">${e.type}</td>
                <td class="muted">${e.owner || "—"}</td>
                <td class="muted">${e.collected_date ?? "—"}</td>
                <td>
                  <span class="pill" style=${`background:${f.colour}1a;color:${f.colour}`}>
                    ${f.label}${e.age_days == null ? "" : ` · ${e.age_days}d`}
                  </span>
                </td>
                <td class="muted">${e.control_ids.length || "—"}</td>
                <td onClick=${(ev: Event) => ev.stopPropagation()}>
                  <${FileCell} evidence=${e} canEdit=${canEdit} onChanged=${() => refreshRow(e.id)} />
                <//>
              </tr>`;
          })}
        </tbody>
      </table>

      ${pageError ? html`<div class="err" role="alert">${pageError}</div>` : null}
      ${big && shown.length < big.total
        ? html`<div class="reg-more">
            <button type="button" class="btn" disabled=${moreBusy || pageBusy} onClick=${() => void showMore()}>
              ${moreBusy ? "Loading…" : `Show ${Math.min(PAGE, big.total - shown.length)} more`}
            </button>
            <span class="muted">${big.total - shown.length} not shown yet</span>
          </div>`
        : null}

      ${shown.length === 0
        ? html`<p class="muted" style="padding:16px 4px">${(big ? big.all : rows.length) === 0
            ? "No evidence recorded yet."
            : html`No evidence matches those filters. <button type="button" class="btn small ghost" onClick=${() => { setQ(""); setFreshness(""); }}>Clear all</button>`}</p>`
        : null}
    </div>

    ${draft
      ? html`<${Modal}
          title=${editing ? "Evidence" : "Add evidence"}
          submitLabel=${editing ? "Save changes" : "Add evidence"}
          busy=${busy}
          error=${formError}
          onClose=${close}
          onSubmit=${submit}
          onDelete=${editing ? remove : undefined}
        >
          <div class="form-grid">
            <${Field} label="Name" wide=${true}>
              <input required maxLength=${300} value=${draft.name}
                     onInput=${(e: Event) => set({ name: (e.target as HTMLInputElement).value })} />
            <//>
            <${Field} label="Type">
              <select value=${draft.type}
                      onChange=${(e: Event) => set({ type: (e.target as HTMLSelectElement).value })}>
                ${TYPES.map((t) => html`<option value=${t}>${t}</option>`)}
              </select>
            <//>
            <${Field} label="Owner">
              <input value=${draft.owner ?? ""}
                     onInput=${(e: Event) => set({ owner: (e.target as HTMLInputElement).value })} />
            <//>
            <${Field} label="Collected" hint="drives the freshness badge">
              <input type="date" data-fix="collected" value=${draft.collectedDate ?? ""}
                     onInput=${(e: Event) => {
                       const v = (e.target as HTMLInputElement).value;
                       set({ collectedDate: v === "" ? null : v });
                     }} />
            <//>
            <${Field} label="Next review"
                      hint=${draft.ownerEmail
                        ? "A reminder goes out three days before, on the day, and while it stays overdue."
                        : "Add an email below and this date starts chasing somebody."}>
              <input type="date" value=${draft.nextReview ?? ""}
                     onInput=${(e: Event) => {
                       const v = (e.target as HTMLInputElement).value;
                       set({ nextReview: v === "" ? null : v });
                     }} />
            <//>
            ${/*
                Beside the review date rather than beside the owner's name, so
                the pair that actually does something sits together. A name with
                no address chases nobody, and an address with no date is silent.
            */ null}
            <${Field} label="Email reminders to"
                      hint="Leave blank and nothing is sent.">
              <input type="email" placeholder="name@yourcompany.com"
                     value=${draft.ownerEmail ?? ""}
                     onInput=${(e: Event) =>
                       set({ ownerEmail: (e.target as HTMLInputElement).value })} />
            <//>
            <${Field} label="Notes" wide=${true}>
              <textarea rows="2" value=${draft.notes ?? ""}
                        onInput=${(e: Event) => set({ notes: (e.target as HTMLTextAreaElement).value })}></textarea>
            <//>

            <${Field} label=${`Proves which ${plural(itemLabel).toLowerCase()}`} wide=${true}
                      hint="Evidence with nothing linked is what shows up as a gap on the dashboard.">
              <div class="link-picker">
                ${(draft.controlIds ?? []).map((id) => {
                  const c = byRef.get(id);
                  return html`
                    <button type="button" class="chip" onClick=${() => toggleLink(id)}
                            title="Remove this link">
                      ${c ? c.ref : id.slice(0, 8)} ×
                    </button>`;
                })}
                <select value="" onChange=${(e: Event) => {
                  const select = e.target as HTMLSelectElement;
                  if (select.value) toggleLink(select.value);
                  select.value = "";
                }}>
                  <option value="">Add a link…</option>
                  ${catalogue
                    .filter((c) => !(draft.controlIds ?? []).includes(c.id))
                    .map((c) => html`<option value=${c.id}>${c.ref} — ${c.title.slice(0, 70)}</option>`)}
                </select>
              </div>
            <//>
          </div>
        <//>`
      : null}
  </>`;
}
