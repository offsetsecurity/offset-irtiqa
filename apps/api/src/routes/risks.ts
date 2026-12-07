import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { patchOf, personName } from "../lib/schema.js";
import { query, withTransaction } from "../db/pool.js";
import { canRead, canWrite, requireAuth, assertCanWrite } from "../auth/rbac.js";
import { audit } from "../audit/audit.js";
import { badRequest, notFound, HttpError } from "../lib/errors.js";
import { assertUnchanged, changedMeanwhile, versioned } from "../lib/record-version.js";
import { limitSearch, searchText, searchWhere } from "../lib/search.js";

const idParam = z.object({ id: z.string().uuid() });
const score = z.number().int().min(1).max(5);

const TREATMENTS = ["Mitigate", "Accept", "Transfer", "Avoid"] as const;
const STATUSES = ["Open", "Treated", "Accepted", "Closed"] as const;

const riskBody = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(10_000).default(""),
  category: z.string().max(80).default(""),
  likelihood: score,
  impact: score,
  resLikelihood: score.nullish(),
  resImpact: score.nullish(),
  treatment: z.enum(TREATMENTS).default("Mitigate"),
  status: z.enum(STATUSES).default("Open"),
  owner: personName(200).default(""),
  reviewDate: z.string().date().nullish(),
  acceptedBy: personName(200).nullish(),
  acceptedDate: z.string().date().nullish(),
  controlIds: z.array(z.string().uuid()).max(500).default([]),
});

const riskPatch = patchOf(riskBody);

/** The band of the inherent score, in SQL, so a list can be filtered by it in the database. */
const BAND_SQL = `case
    when (r.likelihood * r.impact) >= 20 then 'critical'
    when (r.likelihood * r.impact) >= 12 then 'elevated'
    else 'acceptable'
  end`;

/** Inherent and residual scores, plus the band the heat map colours by. */
const SCORES = `
  (r.likelihood * r.impact) as inherent,
  (coalesce(r.res_likelihood, r.likelihood) * coalesce(r.res_impact, r.impact)) as residual,
  case
    when (r.likelihood * r.impact) >= 20 then 'critical'
    when (r.likelihood * r.impact) >= 12 then 'elevated'
    else 'acceptable'
  end as band`;

const CONTROL_IDS = `
  (select json_group_array(rc.control_id)
     from risk_controls rc where rc.risk_id = r.id) as control_ids_json`;

interface RiskRow {
  id: string;
  control_ids_json: string | null;
  [key: string]: unknown;
}

const hydrate = (row: RiskRow): Record<string, unknown> => {
  const { control_ids_json, ...rest } = row;
  return { ...rest, control_ids: JSON.parse(control_ids_json ?? "[]") };
};

async function replaceLinks(
  tx: { query: typeof query },
  riskId: string,
  controlIds: string[],
): Promise<void> {
  await tx.query("delete from risk_controls where risk_id = $1", [riskId]);
  for (const controlId of controlIds) {
    await tx.query("insert or ignore into risk_controls (risk_id, control_id) values ($1, $2)", [
      riskId,
      controlId,
    ]);
  }
}

/**
 * Refuses a second risk with the same title. Two copies of one risk split its
 * controls and evidence between them, and the register reads as if it were two
 * problems. Case and spacing do not make a different risk.
 */
async function refuseDuplicate(title: string, exceptId?: string): Promise<void> {
  const { rows } = await query<{ seq: number }>(
    `select seq from risks where lower(trim(title)) = lower(trim($1)) ${exceptId ? "and id <> $2" : ""} limit 1`,
    exceptId ? [title, exceptId] : [title],
  );
  if (rows[0]) throw new HttpError(409, `There is already a risk called this: #${rows[0].seq}. Open that one instead.`);
}

export async function riskRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/risks", { preHandler: canRead }, async (request, reply) => {
    const q = z
      .object({
        status: z.enum(STATUSES).optional(),
        band: z.enum(["critical", "elevated", "acceptable"]).optional(),
        owner: z.string().optional(),
        q: searchText,
        limit: z.coerce.number().int().min(1).max(500).optional(),
        offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
      })
      .parse(request.query);
    // `limit` and `offset` are optional. The screens never send them and get
    // the whole list as before; a client may ask for one page, so the database
    // reads one page and not every row (a list of 5,000 was 2 to 3 MB; go-live
    // gate for 0.3.0, G13; the same as Offset Assure).
    // A risk register of more than 1,000 is searched and filtered here, a page
    // at a time, rather than in the browser (0.3.1 item 7). The band is worked
    // out in SQL, so it can be filtered with a page.
    const paged = q.limit !== undefined;

    const where: string[] = [];
    const params: unknown[] = [];
    if (q.status) {
      params.push(q.status);
      where.push(`r.status = $${params.length}`);
    }
    if (q.owner) {
      params.push(q.owner);
      where.push(`r.owner = $${params.length}`);
    }
    if (q.band) {
      params.push(q.band);
      where.push(`${BAND_SQL} = $${params.length}`);
    }
    if (q.q) {
      limitSearch(request, reply);
      where.push(searchWhere(["r.title", "r.category", "r.owner"], q.q, params));
    }

    const whereSql = where.length ? `where ${where.join(" and ")}` : "";
    const ORDER = "order by (r.likelihood * r.impact) desc, r.seq, r.id";
    // A page is chosen by id first, so the scores and links are worked out
    // for its rows only, not for every row before the sort.
    const { rows } = paged
      ? await query<RiskRow>(
          `with page as (
             select r.id, row_number() over (${ORDER}) as n
               from risks r ${whereSql} ${ORDER}
              limit $${params.length + 1} offset $${params.length + 2})
           select r.*, ${SCORES}, ${CONTROL_IDS}
             from page join risks r on r.id = page.id
            order by page.n`,
          [...params, q.limit, q.offset ?? 0],
        )
      : await query<RiskRow>(
          `select r.*, ${SCORES}, ${CONTROL_IDS} from risks r ${whereSql} ${ORDER}`,
          params,
        );

    const hydrated = rows.map(hydrate);
    if (paged) {
      const total = (await query<{ n: number }>(`select count(*) as n from risks r ${whereSql}`, params)).rows[0]?.n ?? 0;
      const all = (await query<{ n: number }>("select count(*) as n from risks")).rows[0]?.n ?? 0;
      return { risks: hydrated, total: Number(total), all: Number(all) };
    }
    return { risks: hydrated };
  });

  /** Registered before /:id so the literal path wins. */
  app.get("/api/v1/risks/summary", { preHandler: canRead }, async () => {
    const { rows } = await query<{
      band: string; status: string; likelihood: number; impact: number; n: number;
    }>(
      `select case
                when (r.likelihood * r.impact) >= 20 then 'critical'
                when (r.likelihood * r.impact) >= 12 then 'elevated'
                else 'acceptable'
              end as band,
              r.status, r.likelihood, r.impact, count(*) as n
         from risks r
        group by band, r.status, r.likelihood, r.impact`,
    );

    const byBand: Record<string, number> = { critical: 0, elevated: 0, acceptable: 0 };
    const byStatus: Record<string, number> = {};
    const heatmap: Record<string, number> = {};

    for (const r of rows) {
      byBand[r.band] = (byBand[r.band] ?? 0) + r.n;
      byStatus[r.status] = (byStatus[r.status] ?? 0) + r.n;
      const cell = `${r.impact}x${r.likelihood}`;
      heatmap[cell] = (heatmap[cell] ?? 0) + r.n;
    }

    // Titles held by more than one risk (case and spacing aside): the screen
    // warns about them without loading every risk.
    const { rows: twinRows } = await query<{ title: string; seqs: string }>(
      `select min(trim(title)) as title, json_group_array(seq) as seqs
         from risks group by lower(trim(title)) having count(*) > 1
        order by min(seq)`,
    );

    return {
      byBand,
      byStatus,
      heatmap,
      twins: twinRows.map((t) => ({ title: t.title, seqs: (JSON.parse(t.seqs) as number[]).sort((a, b) => a - b) })),
      total: Object.values(byStatus).reduce((a, b) => a + b, 0),
    };
  });

  /**
   * What a pick-list shows: each risk's number, title and category, in the
   * register's order. The whole register, with descriptions, scores and links,
   * was 2.2 MB at 5,000 risks (0.3.1 item 7). Also before /:id.
   */
  app.get("/api/v1/risks/options", { preHandler: canRead }, async () => {
    const { rows } = await query<{ id: string; seq: number; title: string; category: string }>(
      `select r.id, r.seq, r.title, r.category from risks r
        order by (r.likelihood * r.impact) desc, r.seq, r.id`,
    );
    return { risks: rows };
  });

  app.get("/api/v1/risks/:id", { preHandler: canRead }, async (request) => {
    const { id } = idParam.parse(request.params);
    const { rows } = await query<RiskRow>(
      `select r.*, ${SCORES}, ${CONTROL_IDS} from risks r where r.id = $1`,
      [id],
    );
    if (!rows[0]) throw notFound("Risk not found.");
    return { risk: hydrate(rows[0]) };
  });

  app.post("/api/v1/risks", { preHandler: canWrite }, async (request, reply) => {
    requireAuth(request);
    assertCanWrite(request.user.role);
    const body = riskBody.parse(request.body);

    if (body.status === "Accepted" && !body.acceptedBy) {
      throw badRequest("An accepted risk needs a named person who accepted it.");
    }
    await refuseDuplicate(body.title);

    const id = randomUUID();

    const created = await withTransaction(async (tx) => {
      // SQLite has no identity column, so the display sequence is allocated
      // inside the write transaction where it cannot race.
      const { rows: seqRows } = await tx.query<{ next: number }>(
        "select coalesce(max(seq), 0) + 1 as next from risks",
      );
      const seq = seqRows[0]?.next ?? 1;

      const { rows } = await tx.query(
        `insert into risks (id, seq, title, description, category, likelihood, impact,
                            res_likelihood, res_impact, treatment, status, owner,
                            review_date, accepted_by, accepted_date)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning *`,
        [
          id, seq, body.title, body.description, body.category, body.likelihood, body.impact,
          body.resLikelihood ?? null, body.resImpact ?? null, body.treatment, body.status,
          body.owner, body.reviewDate ?? null, body.acceptedBy ?? null, body.acceptedDate ?? null,
        ],
      );
      await replaceLinks(tx, id, body.controlIds);
      return rows[0]!;
    });

    await audit(request, { action: "Risk added", entity: "risk", entityId: id, after: created });
    reply.code(201);
    return { risk: created };
  });

  app.patch("/api/v1/risks/:id", { preHandler: canWrite }, async (request) => {
    requireAuth(request);
    assertCanWrite(request.user.role);
    const { id } = idParam.parse(request.params);
    const body = riskPatch.parse(request.body);

    const { rows: existing } = await query<Record<string, unknown>>(
      "select * from risks where id = $1",
      [id],
    );
    const before = existing[0];
    if (!before) throw notFound("Risk not found.");
    assertUnchanged(request, before);
    if (body.title !== undefined) await refuseDuplicate(body.title, id);

    if ((body.status ?? before["status"]) === "Accepted" && !(body.acceptedBy ?? before["accepted_by"])) {
      throw badRequest("An accepted risk needs a named person who accepted it.");
    }

    const COLUMN: Record<string, string> = {
      title: "title", description: "description", category: "category",
      likelihood: "likelihood", impact: "impact", resLikelihood: "res_likelihood",
      resImpact: "res_impact", treatment: "treatment", status: "status", owner: "owner",
      reviewDate: "review_date", acceptedBy: "accepted_by", acceptedDate: "accepted_date",
    };

    const updated = await withTransaction(async (tx) => {
      const entries = Object.entries(body).filter(([k]) => k in COLUMN);
      let row = before;
      if (entries.length) {
        const sets = entries.map(([k], i) => `${COLUMN[k]} = $${i + 2}`);
        const params: unknown[] = [id, ...entries.map(([, v]) => v ?? null)];
        const same = versioned(request, before, sets, params);
        const { rows } = await tx.query<Record<string, unknown>>(
          `update risks set ${sets.join(", ")} where id = $1${same} returning *`,
          params,
        );
        if (!rows[0]) throw changedMeanwhile();
        row = rows[0];
      }
      if (body.controlIds !== undefined) await replaceLinks(tx, id, body.controlIds);
      return row;
    });

    await audit(request, {
      action: "Risk updated",
      entity: "risk",
      entityId: id,
      before,
      after: updated,
    });
    return { risk: updated };
  });

  app.delete("/api/v1/risks/:id", { preHandler: canWrite }, async (request, reply) => {
    requireAuth(request);
    assertCanWrite(request.user.role);
    const { id } = idParam.parse(request.params);
    const { rows } = await query("delete from risks where id = $1 returning *", [id]);
    if (!rows[0]) throw notFound("Risk not found.");
    await audit(request, { action: "Risk deleted", entity: "risk", entityId: id, before: rows[0] });
    reply.code(204);
  });
}
