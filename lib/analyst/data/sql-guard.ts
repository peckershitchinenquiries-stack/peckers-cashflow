// Defence in depth for run_readonly_query. The real guard is the database:
// analyst_reader / analyst_vm_reader can only SELECT from their analyst_ro /
// analyst_vm views and every query runs in a READ ONLY transaction. These checks just refuse obvious misuse early with
// a clear message. Pure, no imports, so it can be unit-tested on its own.

export const MAX_SQL_LENGTH = 8000;

const FORBIDDEN_WORDS = [
  "insert", "update", "delete", "merge", "upsert", "truncate", "alter", "create", "drop",
  "grant", "revoke", "copy", "call", "do", "execute", "prepare", "deallocate", "listen",
  "notify", "unlisten", "lock", "vacuum", "analyze", "analyse", "cluster", "reindex",
  "refresh", "comment", "security", "set", "reset", "begin", "commit", "rollback",
  "savepoint", "release", "discard", "load", "import", "checkpoint", "into",
];

// Other schemas (incl. Ask's own `analyst` storage and the Xero `integrations`
// tables, which share the VM project) and catalogue/dynamic-SQL functions. The
// roles cannot read them anyway; this keeps a model on the documented views.
const FORBIDDEN_PATTERNS: Array<[RegExp, string]> = [
  [/\b(public|auth|storage|extensions|vault|graphql|graphql_public|realtime|supabase_functions|supabase_migrations|net|cron|pgsodium|information_schema|analyst|integrations)\s*\./, "Only the analyst_ro (PMS) and analyst_vm (VM Analytics) views can be queried."],
  [/\bpg_\w+/, "System catalogue tables and pg_ functions are not allowed."],
  [/\b(set_config|query_to_xml\w*|table_to_xml\w*|cursor_to_xml\w*|schema_to_xml\w*|database_to_xml\w*|xpath\w*|dblink\w*|lo_\w+|nextval|setval|txid_\w+|current_setting)\s*\(/, "That function is not allowed."],
  [/\bfor\s+(no\s+key\s+)?(update|share|key\s+share)\b/, "Row locking is not allowed."],
];

/** Blanks comments and string contents; keeps quoted identifiers' text without the quotes. */
function maskSql(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth++; i += 2; continue; }
        if (sql[i] === "*" && sql[i + 1] === "/") { depth--; i += 2; continue; }
        i++;
      }
      if (depth > 0) throw new Error("Unclosed /* comment.");
      out += " ";
      continue;
    }
    if (c === "$" && /^\$[A-Za-z_]*\$/.test(sql.slice(i))) {
      throw new Error("Dollar-quoted strings are not allowed; use 'single quotes'.");
    }
    if (c === "'") {
      const prev = out.slice(-1);
      const prev2 = out.slice(-2, -1);
      const escapeString = (prev === "e" || prev === "E") && !/[A-Za-z0-9_]/.test(prev2);
      i++;
      while (i < n) {
        if (escapeString && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          break;
        }
        i++;
      }
      if (i >= n) throw new Error("Unclosed 'string'.");
      i++;
      out += "''";
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let ident = "";
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { ident += '"'; j += 2; continue; }
          break;
        }
        ident += sql[j];
        j++;
      }
      if (j >= n) throw new Error('Unclosed "identifier".');
      out += ` ${ident} `;
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Returns the statement with any trailing semicolons removed, or throws with a
 * message fit to show the caller.
 */
export function checkReadOnlySql(raw: string): string {
  const sql = String(raw ?? "").trim().replace(/[;\s]+$/, "");
  if (!sql) throw new Error("Write one SELECT query.");
  if (sql.length > MAX_SQL_LENGTH) throw new Error(`Query is ${sql.length} characters; the limit is ${MAX_SQL_LENGTH}.`);

  const masked = maskSql(sql).toLowerCase();
  if (masked.includes(";")) throw new Error("Only one statement is allowed (remove the extra ';').");
  if (!/^\s*\(*\s*(select|with)\b/.test(masked)) throw new Error("Only SELECT (or WITH … SELECT) queries are allowed.");

  for (const word of FORBIDDEN_WORDS) {
    if (new RegExp(`\\b${word}\\b`).test(masked)) {
      throw new Error(`"${word.toUpperCase()}" is not allowed: this tool only reads.`);
    }
  }
  for (const [re, msg] of FORBIDDEN_PATTERNS) {
    if (re.test(masked)) throw new Error(msg);
  }
  return sql;
}
