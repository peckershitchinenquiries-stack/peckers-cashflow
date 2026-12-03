// run_readonly_query and describe_analyst_views: the AI Analyst's only direct
// SQL access to PMS, as the analyst_reader role over the analyst_ro views
// (migration 077). The role is the real guard: it can read nothing else and
// writes nothing. Everything here is defence in depth.
import "server-only";
import { Pool, types as pgTypes, type PoolClient, type QueryArrayConfig } from "pg";
import { checkReadOnlySql } from "./sql-guard";
import type { AnalystResult } from "./types";

export const ROW_CAP = 200;
const STATEMENT_TIMEOUT = "5s";

type Column = { name: string; type: string };
export type QueryData = {
  columns: Column[];
  rows: unknown[][];
  row_count: number;
  truncated: boolean;
  row_cap: number;
};

export type ViewColumn = { name: string; type: string; description: string | null };
export type ViewInfo = { view: string; description: string | null; columns: ViewColumn[] };

const TYPE_NAMES: Record<number, string> = {
  16: "boolean", 20: "integer", 21: "integer", 23: "integer", 25: "text", 700: "number",
  701: "number", 1043: "text", 1082: "date", 1083: "time", 1114: "timestamp (UK local)",
  1184: "timestamptz", 1700: "number", 2950: "uuid", 114: "json", 3802: "json",
};

const asNumber = (v: string) => Number(v);
const asText = (v: string) => v;
// Dates and times stay as the database printed them: a JS Date would shift
// the UK local times in the views into the server's time zone.
const PARSERS: Record<number, (v: string) => unknown> = {
  20: asNumber, 1700: asNumber, 1082: asText, 1083: asText, 1114: asText, 1184: asText,
};
const queryTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    PARSERS[oid] ?? pgTypes.getTypeParser(oid, format ?? "text")) as typeof pgTypes.getTypeParser,
};

let pool: Pool | null = null;

function getPool(): Pool {
  if (pool) return pool;
  const raw = process.env.ANALYST_PMS_DB_URL;
  if (!raw) throw new Error("ANALYST_PMS_DB_URL is not set, so the read-only PMS connection is not configured.");
  // sslmode in the URL would override the ssl object below, so TLS is set here only.
  const url = new URL(raw);
  for (const k of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) url.searchParams.delete(k);
  const ca = process.env.ANALYST_PMS_DB_CA?.replace(/\\n/g, "\n");
  pool = new Pool({
    connectionString: url.toString(),
    ssl: ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 8_000,
    application_name: "pms-ai-analyst",
  });
  pool.on("error", () => { /* an idle client dropped; the next query reconnects */ });
  return pool;
}

async function inReadOnlyTxn<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin transaction isolation level repeatable read read only");
    await client.query(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`);
    try {
      return await fn(client);
    } finally {
      await client.query("rollback").catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

function friendlyError(err: unknown): string {
  const e = err as { code?: string; message?: string; position?: string };
  const msg = e?.message ?? String(err);
  switch (e?.code) {
    case "57014": return `The query took longer than ${STATEMENT_TIMEOUT} and was stopped. Narrow the date range or simplify it.`;
    case "25006": return "Refused: this connection is read-only.";
    case "42501": return `Refused: ${msg}. Only the analyst_ro views can be read.`;
    case "42P01": return `${msg}. Call describe_analyst_views for the view names.`;
    case "42703": return `${msg}. Call describe_analyst_views for the column names.`;
    case "42601": return `SQL syntax error: ${msg}${e.position ? ` (near character ${e.position})` : ""}.`;
    case "28P01": return "Could not sign in to PMS as analyst_reader (wrong password in ANALYST_PMS_DB_URL?).";
  }
  return msg;
}

export async function runReadonlyQuery(raw: { sql?: unknown }): Promise<AnalystResult<QueryData>> {
  const tool = "run_readonly_query";
  let sql: string;
  try {
    sql = checkReadOnlySql(String(raw.sql ?? ""));
  } catch (err) {
    return { ok: false, tool, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    // queryMode is in pg >= 8.12 but not in @types/pg. The extended protocol
    // refuses more than one statement on its own.
    const config = {
      text: `select * from (\n${sql}\n) as analyst_q limit ${ROW_CAP + 1}`,
      rowMode: "array",
      queryMode: "extended",
      types: queryTypes,
    } as QueryArrayConfig;
    const res = await inReadOnlyTxn((c) => c.query<unknown[]>(config));
    const truncated = res.rows.length > ROW_CAP;
    const rows = truncated ? res.rows.slice(0, ROW_CAP) : res.rows;
    return {
      ok: true,
      tool,
      scope: { row_cap: String(ROW_CAP) },
      sources: ["PMS analyst_ro views (read-only role analyst_reader)"],
      units: { hours: "hours (decimal)", "*_london": "UK local time" },
      data: {
        columns: res.fields.map((f) => ({ name: f.name, type: TYPE_NAMES[f.dataTypeID] ?? "other" })),
        rows,
        row_count: rows.length,
        truncated,
        row_cap: ROW_CAP,
      },
      missing: [],
      notes: truncated ? [`Only the first ${ROW_CAP} rows are returned; aggregate or filter for a complete answer.`] : [],
    };
  } catch (err) {
    return { ok: false, tool, error: friendlyError(err) };
  }
}

const DESCRIBE_SQL = `
  select c.relname as view,
         obj_description(c.oid, 'pg_class') as view_description,
         a.attname as column,
         format_type(a.atttypid, a.atttypmod) as type,
         col_description(c.oid, a.attnum) as column_description
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_ro'
  join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  where c.relkind = 'v'
  order by c.relname, a.attnum`;

export async function describeAnalystViews(): Promise<AnalystResult<{ schema: string; views: ViewInfo[] }>> {
  const tool = "describe_analyst_views";
  try {
    const res = await inReadOnlyTxn((c) =>
      c.query<{ view: string; view_description: string | null; column: string; type: string; column_description: string | null }>(DESCRIBE_SQL),
    );
    const byView = new Map<string, ViewInfo>();
    for (const r of res.rows) {
      let v = byView.get(r.view);
      if (!v) {
        v = { view: `analyst_ro.${r.view}`, description: r.view_description, columns: [] };
        byView.set(r.view, v);
      }
      v.columns.push({ name: r.column, type: r.type, description: r.column_description });
    }
    const views = Array.from(byView.values());
    return {
      ok: true,
      tool,
      scope: { schema: "analyst_ro" },
      sources: ["PMS view and column comments (migration 077)"],
      units: {},
      data: { schema: "analyst_ro", views },
      missing: views.length === 0 ? ["No analyst_ro views found — has migration 077 been run?"] : [],
      notes: [
        "Write one SELECT over these views; they can be named with or without the analyst_ro. prefix.",
        `Results are capped at ${ROW_CAP} rows and ${STATEMENT_TIMEOUT}.`,
        "The database clock is UTC, so current_date can be the wrong day. For today's UK date use (now() at time zone 'Europe/London')::date; work_date and shift_date are already UK dates.",
      ],
    };
  } catch (err) {
    return { ok: false, tool, error: friendlyError(err) };
  }
}
