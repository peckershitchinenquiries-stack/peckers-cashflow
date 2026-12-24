"use client";

import Link from "next/link";

// Opened from inside the app there is no browser back button, so offer one.
// Opened directly (App Store listing, a shared link) there is no history to go
// back to, so it falls through to the sign-in page instead.
export function BackLink() {
  return (
    <Link
      href="/"
      onClick={(e) => {
        if (window.history.length > 1) {
          e.preventDefault();
          window.history.back();
        }
      }}
      className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full border border-border bg-surface text-sm text-text-subtle hover:text-gold transition-colors"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="15 18 9 12 15 6" />
      </svg>
      Back
    </Link>
  );
}
