import * as React from "react";
import Link from "next/link";
import { Logo } from "@/components/layout/Logo";
import { BackLink } from "./BackLink";
import { LEGAL } from "@/lib/legal";

export function LegalPage({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <main className="min-h-screen w-full px-4 pt-[calc(env(safe-area-inset-top)+1.5rem)] pb-[calc(env(safe-area-inset-bottom)+2.5rem)]">
      <div className="mx-auto w-full max-w-2xl">
        <div className="flex items-center justify-between mb-8">
          <BackLink />
          <Logo tagline="Management software" />
        </div>

        <h1 className="text-2xl font-semibold tracking-tight text-text-primary">{title}</h1>
        {intro && <div className="text-sm text-text-muted mt-2">{intro}</div>}

        <div className="mt-6 space-y-6 text-[15px] leading-relaxed text-text-subtle [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-text-primary [&_h2]:mb-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1.5 [&_p+p]:mt-2 [&_p+ul]:mt-2 [&_ul+p]:mt-2 [&_strong]:text-text-primary [&_a]:text-gold [&_a]:underline [&_a]:underline-offset-2">
          {children}
        </div>

        <div className="mt-10 pt-5 border-t border-border flex flex-wrap gap-x-5 gap-y-2 text-xs text-text-muted">
          <span>© 2026 {LEGAL.companyName}</span>
          <Link href="/privacy" className="hover:text-gold transition-colors">Privacy policy</Link>
          <Link href="/support" className="hover:text-gold transition-colors">Support</Link>
        </div>
      </div>
    </main>
  );
}

export function Section({ title, id, children }: { title: string; id?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-6">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

// A detail not filled in yet shows as a highlighted [PLACEHOLDER], so it can't
// go live unnoticed.
export function Detail({ value, placeholder }: { value: string | null; placeholder: string }) {
  if (value) return <>{value}</>;
  return <mark className="bg-warning/20 text-warning rounded px-1">[{placeholder}]</mark>;
}

export function ContactEmail() {
  if (!LEGAL.contactEmail) return <Detail value={null} placeholder="CONTACT EMAIL" />;
  return <a href={`mailto:${LEGAL.contactEmail}`}>{LEGAL.contactEmail}</a>;
}
