"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { changeOwnPassword } from "@/app/actions/self";
import { signOutAction } from "@/app/actions/auth";
import { peckersAppPlatform } from "@/lib/is-native-app";
import type { Portal } from "@/lib/types";

/**
 * Full-screen forced password change. Shown via /change-password when a user is
 * still on the temporary password their manager/admin shared. It asks for that
 * password again: this screen is only ever reached from a signed-in session, so
 * they have it, and without it an unattended phone could be taken over here.
 * Same server action as the in-settings card, then on to their portal home.
 */
export function ForcedPasswordChange({
  portal,
  portalHome,
}: {
  portal: Portal;
  portalHome: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [current, setCurrent] = React.useState("");
  const [pw, setPw] = React.useState("");
  const [pw2, setPw2] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  async function save() {
    if (!current) return toast.error("Enter your temporary password");
    if (pw.length < 8) return toast.error("Use at least 8 characters");
    if (pw !== pw2) return toast.error("Passwords don't match");
    setBusy(true);
    try {
      const res = await changeOwnPassword({ current_password: current, new_password: pw });
      if (!res.ok) {
        toast.error(res.error);
        setBusy(false);
        return;
      }
      if (!res.flagCleared) {
        // Password changed, but the must-change flag couldn't be cleared —
        // navigating home would just bounce back here. Surface it instead.
        toast.error(
          "Password changed, but your account couldn't be updated. Please contact your admin.",
        );
        setBusy(false);
        return;
      }
      toast.success("Password updated");
      // In the app, home opens with the optional profile photo step. It can't
      // run here: middleware redirects /change-password away once the flag is
      // cleared, which would swallow the upload's server action.
      router.replace(peckersAppPlatform() ? `${portalHome}?welcome=photo` : portalHome);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Input
        type="password"
        label="Temporary password"
        value={current}
        onChange={(e) => setCurrent(e.target.value)}
        autoComplete="current-password"
        hint="The one you just signed in with."
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
        }}
      />
      <Input
        type="password"
        label="New password"
        value={pw}
        onChange={(e) => setPw(e.target.value)}
        autoComplete="new-password"
        hint="At least 8 characters."
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
        }}
      />
      <Input
        type="password"
        label="Confirm new password"
        value={pw2}
        onChange={(e) => setPw2(e.target.value)}
        autoComplete="new-password"
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
        }}
      />
      <Button onClick={save} loading={busy} className="w-full">
        Set new password
      </Button>
      <form action={signOutAction}>
        <input type="hidden" name="portal" value={portal} />
        <button
          type="submit"
          className="w-full text-xs text-text-muted hover:text-gold transition-colors mt-1"
        >
          Sign out instead
        </button>
      </form>
    </div>
  );
}
