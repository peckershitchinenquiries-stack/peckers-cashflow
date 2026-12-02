"use client";

import * as React from "react";
import type { PreviewSection, TenantPreview, XeroPreview } from "@/lib/integrations/xero-preview";

function ukDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

function money(value: number | string): string {
  const n = typeof value === "number" ? value : Number(value);
  if (Number.isNaN(n)) return String(value);
  return n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function Block<T>({ title, section, children }: { title: string; section: PreviewSection<T>; children: (data: T) => React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <h4 className="text-sm font-semibold text-text-primary mb-2">{title}</h4>
      {section.ok ? children(section.data) : <p className="text-sm text-danger break-words">Couldn&apos;t load: {section.error}</p>}
    </div>
  );
}

function Rows({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-2 gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="text-text-muted">{k}</dt>
          <dd className="text-text-primary break-words">{v}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

function Tenant({ t }: { t: TenantPreview }) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-base font-semibold text-text-primary">{t.tenantName}</h3>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Block title="Organisation" section={t.organisation}>
          {(o) => (
            <Rows
              rows={[
                ["Legal name", o.legalName ?? "—"],
                ["Type", o.organisationType ?? "—"],
                ["Currency", o.baseCurrency ?? "—"],
                ["Financial year ends", o.financialYearEnd ?? "—"],
                ["Created in Xero", ukDate(o.createdInXero)],
                ["Books locked up to", ukDate(o.periodLockDate)],
              ]}
            />
          )}
        </Block>

        <Block title="How far back the data goes" section={t.history}>
          {(h) => (
            <Rows
              rows={[
                ["Earliest bank transaction", ukDate(h.earliestBankTransaction)],
                ["Earliest supplier bill", ukDate(h.earliestBill)],
              ]}
            />
          )}
        </Block>

        <Block title="Tracking categories (store split?)" section={t.trackingCategories}>
          {(cats) =>
            cats.length === 0 ? (
              <p className="text-sm text-text-muted">None set up — costs are not split by category.</p>
            ) : (
              <ul className="text-sm flex flex-col gap-1">
                {cats.map((c) => (
                  <li key={c.name}>
                    <span className="text-text-primary font-medium">{c.name}</span>
                    {c.status !== "ACTIVE" && <span className="text-text-muted"> ({c.status.toLowerCase()})</span>}
                    <span className="text-text-muted">: {c.options.join(", ") || "no options"}</span>
                  </li>
                ))}
              </ul>
            )
          }
        </Block>

        <Block title="Bank balances (today)" section={t.bankBalances}>
          {(rows) =>
            rows.length === 0 ? (
              <p className="text-sm text-text-muted">No bank accounts.</p>
            ) : (
              <Rows rows={rows.map((r) => [r.account, money(r.closing)])} />
            )
          }
        </Block>
      </div>

      <Block title="Profit & loss" section={t.profitAndLoss}>
        {(pl) => (
          <>
            <p className="text-xs text-text-muted mb-2">{pl.period}</p>
            {pl.lines.length === 0 ? (
              <p className="text-sm text-text-muted">No figures for this month.</p>
            ) : (
              <table className="w-full text-sm">
                <tbody>
                  {pl.lines.map((l, i) => (
                    <tr key={i} className={l.total ? "font-semibold text-text-primary" : "text-text-muted"}>
                      <td className="py-0.5 pr-3">{l.label}</td>
                      <td className="py-0.5 text-right tabular-nums">{money(l.value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </Block>

      <Block title="Latest supplier bills" section={t.latestBills}>
        {(bills) =>
          bills.length === 0 ? (
            <p className="text-sm text-text-muted">No bills.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-text-muted">
                    <th className="font-normal pr-3">Supplier</th>
                    <th className="font-normal pr-3">Date</th>
                    <th className="font-normal pr-3">Due</th>
                    <th className="font-normal pr-3">Status</th>
                    <th className="font-normal text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="text-text-primary">
                  {bills.map((b, i) => (
                    <tr key={i}>
                      <td className="py-0.5 pr-3">{b.supplier}</td>
                      <td className="py-0.5 pr-3 whitespace-nowrap">{ukDate(b.date)}</td>
                      <td className="py-0.5 pr-3 whitespace-nowrap">{ukDate(b.due)}</td>
                      <td className="py-0.5 pr-3">{b.status.toLowerCase()}</td>
                      <td className="py-0.5 text-right tabular-nums">{money(b.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Block>

      <Block title="Chart of accounts" section={t.accounts}>
        {(a) => (
          <details className="text-sm">
            <summary className="cursor-pointer text-text-muted">
              {a.total} active accounts ({a.byClass.map((c) => `${c.cls.toLowerCase()} ${c.count}`).join(", ")}) — show income &amp; expense accounts
            </summary>
            <ul className="mt-2 columns-1 sm:columns-2 text-text-primary">
              {a.names.map((n, i) => (
                <li key={i}>
                  <span className="text-text-muted">{n.code ? `${n.code} ` : ""}</span>
                  {n.name}
                  <span className="text-text-muted"> · {n.cls.toLowerCase()}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Block>
    </div>
  );
}

export function XeroPreviewPanel({ preview }: { preview: XeroPreview }) {
  return (
    <div className="mt-4 flex flex-col gap-5">
      <p className="text-xs text-text-muted">
        Read straight from Xero just now. Nothing was saved.
      </p>
      {preview.tenants.map((t) => (
        <Tenant key={t.tenantName} t={t} />
      ))}
    </div>
  );
}
