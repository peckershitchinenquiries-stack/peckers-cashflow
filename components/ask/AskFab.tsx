"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { ChatIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import { askWidgetSetupAction } from "@/app/actions/analyst-ask";
import { ChatPanel, type QuickQuestion } from "./ChatPanel";

type Setup = { providerLabel: string | null; quickQuestions: QuickQuestion[] };

export function AskFab() {
  const pathname = usePathname();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [setup, setSetup] = React.useState<Setup | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  const close = React.useCallback(() => setOpen(false), []);

  async function openChat() {
    if (setup) return setOpen(true);
    setLoading(true);
    try {
      const res = await askWidgetSetupAction();
      if (!res.ok) return toast.error(res.error);
      setSetup({ providerLabel: res.providerLabel, quickQuestions: res.quickQuestions });
      setOpen(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  // /ask has its own full chat.
  if (pathname === "/ask" || pathname?.startsWith("/ask/")) return null;
  return (
    <>
      {/* Room at the page end so the button never sits over the last row's controls. */}
      <div aria-hidden className="h-12 print:hidden" />
      {/* On body, so page-level styles (the screen-enter animation on <main>'s children) never touch the window. */}
      {mounted &&
        createPortal(
          <>
            {!open && (
              <button
                type="button"
                onClick={openChat}
                disabled={loading}
                aria-label="Ask the AI Analyst"
                title="Ask the AI Analyst"
                className={cn(
                  "print:hidden fixed z-30 right-4 md:right-6 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:bottom-6 inline-flex items-center justify-center gap-2 h-12 w-12 sm:w-auto sm:px-4 rounded-full bg-gold text-black font-semibold text-sm shadow-lg shadow-black/30 hover:brightness-110 active:scale-95 transition",
                  loading && "animate-pulse",
                )}
              >
                <ChatIcon size={20} />
                <span className="hidden sm:inline">Ask</span>
              </button>
            )}
            {setup && <ChatPanel compact open={open} onClose={close} providerLabel={setup.providerLabel} quickQuestions={setup.quickQuestions} />}
          </>,
          document.body,
        )}
    </>
  );
}
