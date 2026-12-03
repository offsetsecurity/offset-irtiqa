import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { VNode } from "preact";
import { html } from "./html.js";
import { heatmap } from "./charts.js";
import { Modal, Field } from "./Modal.js";
import {
  risks, riskToInput, RISK_STATUSES, RISK_TREATMENTS, pack,
  type Risk, type RiskInput, type RiskBand, type RiskSummary, type ApiError,
} from "../persistence/apiClient.js";
import { RISK_BAND_COLOR, since, plural } from "./format.js";
import { LinkPicker } from "./LinkPicker.js";
import { useTarget, settle, goBack, focusFix, type Target } from "./deepLink.js";
import { suggestControls } from "./suggest.js";
import type { LinkOption } from "./Register.js";

const BANDS: RiskBand[] = ["critical", "elevated", "acceptable"];
/** Rows per page when the server pages the register. */
const PAGE = 100;
/** Above this many risks the register is paged by the server (0.3.1 item 7). */
const BIG = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCORES = [1, 2, 3, 4, 5];

const blank = (): RiskInput => ({
  title: "", description: "", category: "", likelihood: 3, impact: 3,
  resLikelihood: null, resImpact: null, treatment: "Mitigate", status: "Open",
  owner: "", reviewDate: null, acceptedBy: null,
});

/**
 * The risk register.
 *
 * Scores are never computed here — inherent, residual and band all come from
 * the API, so this table and the dashboard can never tell different stories.
 */
export function Risks({ canEdit, controls = [], itemLabel = "control" }: {
  canEdit: boolean;
  /** What a risk can be treated by. */
  controls?: LinkOption[];
  itemLabel?: string;
}): VNode {
  const [rows, setRows] = useState<Risk[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [band, setBand] = useState("");

  const [editing, setEditing] = useState<Risk | null>(null);
  // Opened from a link such as the Golden thread's fix buttons.
  const target = useTarget("risks");
  const [opened, setOpened] = useState<Target | null>(null);
  const [draft, setDraft] = useState<RiskInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  /** The sample library, used only to suggest controls for a risk somebody types in. */
  const [samples, setSamples] = useState<Awaited<ReturnType<typeof pack.samples>> | null>(null);
  useEffect(() => {
    let live = true;
    pack.samples().then((s) => live && setSamples(s)).catch(() => { /* a pack without samples just gets no suggestions */ });
    return () => { live = false; };
  }, []);

  /**
   * Big-list mode (0.3.1 item 7): more than BIG risks are paged, searched and
   * filtered by the server, and the heat map, the counts and the duplicate
   * note come from the summary of the whole register. Below that the whole
   * register is loaded and everything happens here, as before.
   */
  const [big, setBig] = useState<{ total: number; all: number; summary: RiskSummary } | null>(null);
  const [sentQ, setSentQ] = useState("");
  const [moreBusy, setMoreBusy] = useState(false);
  /** A new search or filter's first page is on its way: Show more waits for it. */
  const [pageBusy, setPageBusy] = useState(false);
  /** A page that could not be read; the rows already shown stay. */
  const [pageError, setPageError] = useState("");
  /** Each load takes a number; a late answer to an older load is dropped. */
  const current = useRef(0);
  /** The latest linked risk asked for; an older answer is dropped. */
  const linkAsk = useRef(0);

  async function firstLoad(): Promise<void> {
    const ticket = ++current.current;
    const fresh = (): boolean => ticket === current.current;
    const narrowed = Boolean(q.trim() || status || band);
    const first = await risks.page({ limit: PAGE, q, status, band });
    if (!fresh()) return;
    if (first.all <= BIG) {
      const all = first.all <= PAGE && !narrowed ? first.risks : (await risks.list()).risks;
      if (!fresh()) return;
      setBig(null);
      setRows(all);
      return;
    }
    const summary = await risks.summary();
    if (!fresh()) return;
    setSentQ(q);
    setBig({ total: first.total, all: first.all, summary });
    setRows(first.risks);
  }

  /** Big-list mode: a page for the current search and filters, and a fresh summary. */
  async function serverPage(offset: number): Promise<void> {
    const ticket = ++current.current;
    if (!offset) setPageBusy(true);
    setPageError("");
    let r: Awaited<ReturnType<typeof risks.page>>;
    let summary: RiskSummary;
    try {
      [r, summary] = await Promise.all([risks.page({ limit: PAGE, offset, q: sentQ, status, band }), risks.summary()]);
    } catch (err) {
      if (ticket === current.current) { setPageError((err as Error).message); setPageBusy(false); }
      return;
    }
    if (ticket !== current.current) return;
    setPageBusy(false);
    setBig({ total: r.total, all: r.all, summary });
    setRows((prev) => {
      if (!offset) return r.risks;
      const have = new Set(prev.map((row) => row.id));
      return [...prev, ...r.risks.filter((row) => !have.has(row.id))];
    });
  }

  const reload = async (): Promise<void> => (big ? serverPage(0) : firstLoad());

  useEffect(() => {
    let live = true;
    firstLoad()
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
  }, [sentQ, status, band]);

  async function showMore(): Promise<void> {
    setMoreBusy(true);
    try { await serverPage(rows.length); } finally { setMoreBusy(false); }
  }

  const shown = useMemo(() => {
    if (big) return rows;
    const needle = q.trim().toLowerCase();
    return rows.filter(
      (r) =>
        (!status || r.status === status) &&
        (!band || r.band === band) &&
        (!needle ||
          r.title.toLowerCase().includes(needle) ||
          r.category.toLowerCase().includes(needle) ||
          r.owner.toLowerCase().includes(needle)),
    );
  }, [rows, q, status, band, big]);

  /**
   * Built from the rows on screen, so it always agrees with the table. A big
   * register has only a page on screen: its heat map is the whole register's.
   */
  const cells = useMemo(() => {
    if (big) return big.summary.heatmap;
    const counts: Record<string, number> = {};
    for (const r of shown) {
      const key = `${r.impact}x${r.likelihood}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }, [shown, big]);

  function open(risk: Risk | null): void {
    setEditing(risk);
    setDraft(risk ? riskToInput(risk) : blank());
    setFormError("");
  }

  const close = (): void => {
    setEditing(null);
    setDraft(null);
    const from = opened;
    setOpened(null);
    goBack(from);
  };

  // Leaving the screen makes any linked answer still on its way a late one.
  useEffect(() => () => { linkAsk.current++; }, []);

  useEffect(() => {
    if (!target || target.id === "thread" || !rows.length) return;
    const row = rows.find((r) => r.id === target.id || String(r.seq) === target.id);
    settle("risks");
    const show = (found: Risk): void => {
      setOpened(target);
      open(found);
      if (target.fix) focusFix(target.fix);
    };
    if (row) { linkAsk.current++; show(row); return; }
    if (!big) { setError("That risk is no longer in the register."); return; }
    // A big register has only a page loaded: read the risk on its own. A
    // problem is said inside the screen, and an answer that comes after the
    // person has moved on is dropped.
    if (!UUID.test(target.id)) {
      setPageError(`Risk #${target.id} is not on this page. Search for it by its title.`);
      return;
    }
    const ask = ++linkAsk.current;
    risks.get(target.id)
      .then((r) => { if (ask === linkAsk.current) show(r.risk); })
      .catch((err: ApiError) => ask === linkAsk.current && setPageError(err.status === 404 ? "That risk is no longer in the register." : err.message));
  }, [target, rows]);
  const set = (patch: Partial<RiskInput>): void =>
    setDraft((d) => (d ? { ...d, ...patch } : d));

  async function submit(e: Event): Promise<void> {
    e.preventDefault();
    if (!draft) return;

    // The server enforces this too; catching it here saves a round trip and
    // explains itself next to the field that is wrong.
    if (draft.status === "Accepted" && !draft.acceptedBy?.trim()) {
      setFormError("An accepted risk needs a named person who accepted it.");
      return;
    }

    setBusy(true);
    setFormError("");
    try {
      if (editing) await risks.update(editing.id, draft);
      else await risks.create(draft);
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
      await risks.remove(editing.id);
      await reload();
      close();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (loading) return html`<div class="card pad muted">Loading…</div>`;
  if (error) return html`<div class="card pad err">${error}</div>`;

  const scoreChip = (value: number, chipBand: RiskBand): VNode =>
    html`<span class="score" style=${`background:${RISK_BAND_COLOR[chipBand]}`}>${value}</span>`;

  const bandOf = (score: number): RiskBand =>
    score >= 20 ? "critical" : score >= 12 ? "elevated" : "acceptable";

  // Risks that share a title: usually one added twice, which splits its links in two.
  const twins: { title: string; seqs: number[] }[] = big
    ? big.summary.twins
    : Object.values(rows.reduce<Record<string, Risk[]>>((acc, r) => {
        const key = r.title.trim().toLowerCase();
        (acc[key] ??= []).push(r);
        return acc;
      }, {})).filter((g) => g.length > 1).map((g) => ({ title: g[0]!.title, seqs: g.map((r) => r.seq) }));
  /** The band and status numbers: the rows on screen, or the whole of a big register. */
  const bandCount = (b: string): number => (big ? big.summary.byBand[b] ?? 0 : shown.filter((r) => r.band === b).length);
  const statusCount = (s: string): number => (big ? big.summary.byStatus[s] ?? 0 : shown.filter((r) => r.status === s).length);

  return html`<>
    ${twins.length
      ? html`<div class="card pad dup-note" role="status" style="margin-bottom:16px">
          <b>${twins.length === 1 ? "One risk is" : `${twins.length} risks are`} in the register twice.</b>
          ${twins.map((g) => html` <span>${g.seqs.map((n) => `#${n}`).join(" and ")} ${g.seqs.length === 2 ? "are both" : "are all"} "${g.title}".</span>`)}
          <span> Open the newer one and delete it, or rename it if it is a different risk.</span>
        </div>`
      : null}
    <div class="grid two" style="margin-bottom:16px">
      <div class="card pad">
        <div class="section-title"><h2>Inherent risk profile</h2>
          <span class="muted" style="font-size:12px">${big ? `All ${big.summary.total} plotted` : `${shown.length} plotted`}</span>
        </div>
        ${heatmap(cells, (impact, likelihood) => {
          setQ("");
          setStatus("");
          // A big register has a page loaded and the map counts all of it:
          // show the cell's band, worked out by the server, instead.
          if (big) { setBand(bandOf(impact * likelihood)); return; }
          setBand("");
          // Nudge the table towards the cell the user clicked.
          const match = rows.find((r) => r.impact === impact && r.likelihood === likelihood);
          if (match) open(match);
        })}
      </div>

      <div class="card pad">
        <div class="section-title"><h2>By band</h2></div>
        <div class="legend">
          ${BANDS.map((b) => html`
            <div>
              <span class="dot" style=${`background:${RISK_BAND_COLOR[b]}`}></span>
              <span style="text-transform:capitalize">${b}</span>
              <b>${bandCount(b)}</b>
            </div>`)}
        </div>
        <div class="section-title" style="margin:20px 0 12px"><h2>By status</h2></div>
        <div class="legend">
          ${RISK_STATUSES.map((s) => html`
            <div>
              <span class="dot" style="background:#D3D8E1"></span>
              <span>${s}</span>
              <b>${statusCount(s)}</b>
            </div>`)}
        </div>
      </div>
    </div>

    <div class="card pad">
      <div class="toolbar">
        <input type="search" maxLength=${200} aria-label="Search risks" placeholder="Search risks…" value=${q}
               onInput=${(e: Event) => setQ((e.target as HTMLInputElement).value)} />
        <select aria-label="Status" value=${status} onChange=${(e: Event) => setStatus((e.target as HTMLSelectElement).value)}>
          <option value="">All statuses</option>
          ${RISK_STATUSES.map((s) => html`<option value=${s}>${s}</option>`)}
        </select>
        <select aria-label="Band" value=${band} onChange=${(e: Event) => setBand((e.target as HTMLSelectElement).value)}>
          <option value="">All bands</option>
          ${BANDS.map((b) => html`<option value=${b} style="text-transform:capitalize">${b}</option>`)}
        </select>
        <div class="toolbar-note muted">${big ? `${shown.length} of ${big.total}` : `${shown.length} of ${rows.length}`}</div>
        ${canEdit
          ? html`<button class="btn primary" onClick=${() => open(null)}>Add risk</button>`
          : null}
      </div>

      <table>
        <thead>
          <tr>
            <th style="width:52px">#</th>
            <th>Risk</th>
            <th style="width:150px">Owner</th>
            <th style="width:110px">Treatment</th>
            <th style="width:70px;text-align:right">Inherent</th>
            <th style="width:70px;text-align:right">Residual</th>
            <th style="width:100px">Updated</th>
          </tr>
        </thead>
        <tbody>
          ${shown.map((r) => html`
            <tr key=${r.id} class=${canEdit ? "clickable" : ""}
                onClick=${canEdit ? () => open(r) : undefined}>
              <td class="muted">${r.seq}</td>
              <td>
                <div>${r.title}</div>
                <div class="muted" style="font-size:11.5px">
                  ${r.category || "Uncategorised"} · ${r.status}
                  ${r.control_ids.length ? ` · ${r.control_ids.length} linked` : ""}
                </div>
              </td>
              <td class="muted">${r.owner || "—"}</td>
              <td class="muted">${r.treatment}</td>
              <td style="text-align:right">${scoreChip(r.inherent, r.band)}</td>
              <td style="text-align:right">${scoreChip(r.residual, bandOf(r.residual))}</td>
              <td class="muted">${since(r.updated_at)}</td>
            </tr>`)}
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
        ? html`<p class="muted" style="padding:16px 4px">No risks match those filters.</p>`
        : null}
    </div>

    ${draft
      ? html`<${Modal}
          title=${editing ? `Risk ${editing.seq}` : "Add risk"}
          submitLabel=${editing ? "Save changes" : "Add risk"}
          busy=${busy}
          error=${formError}
          onClose=${close}
          onSubmit=${submit}
          onDelete=${editing ? remove : undefined}
        >
          <div class="form-grid">
            <${Field} label="Title" wide=${true}>
              <input required maxLength=${300} value=${draft.title}
                     onInput=${(e: Event) => set({ title: (e.target as HTMLInputElement).value })} />
            <//>
            <${Field} label="Category">
              <input value=${draft.category ?? ""} placeholder="e.g. Third party"
                     onInput=${(e: Event) => set({ category: (e.target as HTMLInputElement).value })} />
            <//>
            <${Field} label="Owner">
              <input data-fix="owner" value=${draft.owner ?? ""}
                     onInput=${(e: Event) => set({ owner: (e.target as HTMLInputElement).value })} />
            <//>

            <${Field} label="Likelihood" hint="1 rare, 5 almost certain">
              <select value=${String(draft.likelihood)}
                      onChange=${(e: Event) => set({ likelihood: Number((e.target as HTMLSelectElement).value) })}>
                ${SCORES.map((n) => html`<option value=${n}>${n}</option>`)}
              </select>
            <//>
            <${Field} label="Impact" hint="1 negligible, 5 severe">
              <select value=${String(draft.impact)}
                      onChange=${(e: Event) => set({ impact: Number((e.target as HTMLSelectElement).value) })}>
                ${SCORES.map((n) => html`<option value=${n}>${n}</option>`)}
              </select>
            <//>

            <${Field} label="Residual likelihood" hint="after treatment; blank if unchanged">
              <select value=${draft.resLikelihood == null ? "" : String(draft.resLikelihood)}
                      onChange=${(e: Event) => {
                        const v = (e.target as HTMLSelectElement).value;
                        set({ resLikelihood: v === "" ? null : Number(v) });
                      }}>
                <option value="">—</option>
                ${SCORES.map((n) => html`<option value=${n}>${n}</option>`)}
              </select>
            <//>
            <${Field} label="Residual impact" hint="after treatment; blank if unchanged">
              <select value=${draft.resImpact == null ? "" : String(draft.resImpact)}
                      onChange=${(e: Event) => {
                        const v = (e.target as HTMLSelectElement).value;
                        set({ resImpact: v === "" ? null : Number(v) });
                      }}>
                <option value="">—</option>
                ${SCORES.map((n) => html`<option value=${n}>${n}</option>`)}
              </select>
            <//>

            <${Field} label="Treatment">
              <select value=${draft.treatment}
                      onChange=${(e: Event) => set({ treatment: (e.target as HTMLSelectElement).value })}>
                ${RISK_TREATMENTS.map((t) => html`<option value=${t}>${t}</option>`)}
              </select>
            <//>
            <${Field} label="Status">
              <select value=${draft.status}
                      onChange=${(e: Event) => set({ status: (e.target as HTMLSelectElement).value })}>
                ${RISK_STATUSES.map((s) => html`<option value=${s}>${s}</option>`)}
              </select>
            <//>

            ${draft.status === "Accepted"
              ? html`<${Field} label="Accepted by" wide=${true}
                       hint="Required. Accepting a risk is a decision someone owns.">
                  <input required value=${draft.acceptedBy ?? ""}
                         onInput=${(e: Event) => set({ acceptedBy: (e.target as HTMLInputElement).value })} />
                <//>`
              : null}

            <${Field} label=${`${plural(itemLabel)[0]!.toUpperCase()}${plural(itemLabel).slice(1)} that treat this risk`} wide=${true}
                     hint="What reduces this risk. A risk you are reducing with nothing linked here shows as broken on the Golden thread.">
              <div data-fix="controls"><${LinkPicker} options=${controls} value=${draft.controlIds ?? []}
                             suggested=${suggestControls(draft.title, draft.category ?? "", samples, controls)}
                             onChange=${(ids: string[]) => set({ controlIds: ids })}
                             placeholder=${`Search ${plural(itemLabel)} to link…`} /></div>
            <//>
            <${Field} label="Description" wide=${true}>
              <textarea rows="3" value=${draft.description ?? ""}
                        onInput=${(e: Event) => set({ description: (e.target as HTMLTextAreaElement).value })}></textarea>
            <//>

            <div class="preview wide">
              <span>Inherent <b>${(draft.likelihood ?? 0) * (draft.impact ?? 0)}</b></span>
              <span> · Residual <b>${(draft.resLikelihood ?? draft.likelihood ?? 0) * (draft.resImpact ?? draft.impact ?? 0)}</b></span>
              <span class="muted"> — the server recalculates both on save</span>
            </div>
          </div>
        <//>`
      : null}
  </>`;
}
