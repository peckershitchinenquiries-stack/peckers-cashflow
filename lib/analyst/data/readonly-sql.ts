// run_readonly_query and describe_analyst_views: the AI Analyst's only direct
// SQL access, to two databases: PMS as analyst_reader over the analyst_ro views
// (migrations 077/078), and the VM Analytics project as analyst_vm_reader over
// the analyst_vm views (docs/sql/ai-analyst/004). Each role is the real guard:
// it can read nothing else and writes nothing. Everything here is defence in depth.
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
export type ViewInfo = { view: string; database: AnalystDb; description: string | null; columns: ViewColumn[] };

export type AnalystDb = "pms" | "vm";

type DbConfig = {
  urlEnv: string;
  caEnv: string;
  schema: string;
  role: string;
  appName: string;
  label: string;
  setup: string;
};

const DBS: Record<AnalystDb, DbConfig> = {
  pms: {
    urlEnv: "ANALYST_PMS_DB_URL",
    caEnv: "ANALYST_PMS_DB_CA",
    schema: "analyst_ro",
    role: "analyst_reader",
    appName: "pms-ai-analyst",
    label: "PMS analyst_ro views (read-only role analyst_reader)",
    setup: "migrations 077/078",
  },
  vm: {
    urlEnv: "ANALYST_VM_DB_URL",
    caEnv: "ANALYST_VM_DB_CA",
    schema: "analyst_vm",
    role: "analyst_vm_reader",
    appName: "vm-ai-analyst",
    label: "VM Analytics analyst_vm views of Vita Mojo sales (read-only role analyst_vm_reader)",
    setup: "docs/sql/ai-analyst/004_analyst_vm_readonly.sql",
  },
};

export function parseDb(v: unknown, sql = ""): AnalystDb {
  if (v === "pms" || v === "vm") return v;
  if (v != null && v !== "") throw new Error(`database must be "pms" or "vm", got "${String(v)}".`);
  // Omitted: the schema prefix decides, PMS otherwise (the console's old calls).
  return /\banalyst_vm\s*\./i.test(sql) ? "vm" : "pms";
}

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

const pools: Partial<Record<AnalystDb, Pool>> = {};

function getPool(db: AnalystDb): Pool {
  const existing = pools[db];
  if (existing) return existing;
  const cfg = DBS[db];
  const raw = process.env[cfg.urlEnv];
  if (!raw) throw new Error(`${cfg.urlEnv} is not set, so the read-only ${db === "vm" ? "VM Analytics" : "PMS"} connection is not configured.`);
  // sslmode in the URL would override the ssl object below, so TLS is set here only.
  const url = new URL(raw);
  for (const k of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) url.searchParams.delete(k);
  const ca = process.env[cfg.caEnv]?.replace(/\\n/g, "\n");
  const pool = new Pool({
    connectionString: url.toString(),
    ssl: ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
    // The staff tools and the brief run several fixed queries side by side.
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 8_000,
    application_name: cfg.appName,
  });
  pool.on("error", () => { /* an idle client dropped; the next query reconnects */ });
  pools[db] = pool;
  return pool;
}

async function inReadOnlyTxn<T>(db: AnalystDb, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool(db).connect();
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

function friendlyError(err: unknown, db: AnalystDb): string {
  const e = err as { code?: string; message?: string; position?: string };
  const msg = e?.message ?? String(err);
  const cfg = DBS[db];
  const other = DBS[db === "vm" ? "pms" : "vm"];
  switch (e?.code) {
    case "57014": return `The query took longer than ${STATEMENT_TIMEOUT} and was stopped. Narrow the date range or simplify it.`;
    case "25006": return "Refused: this connection is read-only.";
    case "42501": return `Refused: ${msg}. Only the ${cfg.schema} views can be read on database "${db}".`;
    case "42P01": return `${msg}. On database "${db}" only ${cfg.schema} views exist; ${other.schema} views need database "${db === "vm" ? "pms" : "vm"}". Call describe_analyst_views for the names.`;
    case "42703": return `${msg}. Call describe_analyst_views for the column names.`;
    case "42601": return `SQL syntax error: ${msg}${e.position ? ` (near character ${e.position})` : ""}.`;
    case "28P01": return `Could not sign in as ${cfg.role} (wrong password in ${cfg.urlEnv}?).`;
  }
  return msg;
}

export async function runReadonlyQuery(raw: { sql?: unknown; database?: unknown }): Promise<AnalystResult<QueryData>> {
  const tool = "run_readonly_query";
  let sql: string;
  let db: AnalystDb;
  try {
    sql = checkReadOnlySql(String(raw.sql ?? ""));
    db = parseDb(raw.database, sql);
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
    const res = await inReadOnlyTxn(db, (c) => c.query<unknown[]>(config));
    const truncated = res.rows.length > ROW_CAP;
    const rows = truncated ? res.rows.slice(0, ROW_CAP) : res.rows;
    return {
      ok: true,
      tool,
      scope: { database: db, row_cap: String(ROW_CAP) },
      sources: [DBS[db].label],
      units: db === "vm"
        ? { net_sales: "GBP net", gross_sales: "GBP gross", "*_pct": "0-100", "*_orders": "count" }
        : { hours: "hours (decimal)", "*_london": "UK local time" },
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
    return { ok: false, tool, error: friendlyError(err, db) };
  }
}

/**
 * Code-written, parameterised SELECTs for the curated tools. Same read-only
 * role and transaction as run_readonly_query; never model SQL.
 */
export async function queryAnalystViews<T extends Record<string, unknown>>(sql: string, params: unknown[], db: AnalystDb = "pms"): Promise<T[]> {
  try {
    const res = await inReadOnlyTxn(db, (c) => c.query<T>({ text: sql, values: params, types: queryTypes }));
    return res.rows;
  } catch (err) {
    throw new Error(friendlyError(err, db));
  }
}

const describeSql = (schema: string) => `
  select c.relname as view,
         obj_description(c.oid, 'pg_class') as view_description,
         a.attname as column,
         format_type(a.atttypid, a.atttypmod) as type,
         col_description(c.oid, a.attnum) as column_description
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = '${schema}'
  join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  where c.relkind = 'v'
  order by c.relname, a.attnum`;

type DescribeRow = { view: string; view_description: string | null; column: string; type: string; column_description: string | null };

async function describeDb(db: AnalystDb): Promise<ViewInfo[]> {
  const { schema } = DBS[db];
  const res = await inReadOnlyTxn(db, (c) => c.query<DescribeRow>(describeSql(schema)));
  const byView = new Map<string, ViewInfo>();
  for (const r of res.rows) {
    let v = byView.get(r.view);
    if (!v) {
      v = { view: `${schema}.${r.view}`, database: db, description: r.view_description, columns: [] };
      byView.set(r.view, v);
    }
    v.columns.push({ name: r.column, type: r.type, description: r.column_description });
  }
  return Array.from(byView.values());
}

/** Both databases' views; one that can't be read is reported missing, not fatal. */
export async function describeAnalystViews(): Promise<AnalystResult<{ schemas: string[]; views: ViewInfo[] }>> {
  const tool = "describe_analyst_views";
  const dbs: AnalystDb[] = ["pms", "vm"];
  const settled = await Promise.allSettled(dbs.map((db) => describeDb(db)));
  const views: ViewInfo[] = [];
  const missing: string[] = [];
  settled.forEach((r, i) => {
    const db = dbs[i];
    const cfg = DBS[db];
    if (r.status === "rejected") {
      missing.push(`Database "${db}" (${cfg.schema}) could not be read: ${friendlyError(r.reason, db)}`);
    } else if (r.value.length === 0) {
      missing.push(`No ${cfg.schema} views found on database "${db}" — has ${cfg.setup} been run?`);
    } else {
      views.push(...r.value);
    }
  });
  if (views.length === 0) return { ok: false, tool, error: missing.join(" ") };
  return {
    ok: true,
    tool,
    scope: { schemas: "analyst_ro (database pms), analyst_vm (database vm)" },
    sources: ["View and column comments: PMS migrations 077/078 and docs/sql/ai-analyst/004"],
    units: {},
    data: { schemas: dbs.map((db) => DBS[db].schema), views },
    missing,
    notes: [
      'Write one SELECT over ONE database\'s views and pass database "pms" for analyst_ro or "vm" for analyst_vm. The two cannot be joined in one query.',
      `Results are capped at ${ROW_CAP} rows and ${STATEMENT_TIMEOUT}.`,
      "The database clock is UTC, so current_date can be the wrong day. For today's UK date use (now() at time zone 'Europe/London')::date; work_date, shift_date and business_date are already UK dates.",
    ],
  };
}
