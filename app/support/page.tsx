import Link from "next/link";
import { LegalPage, Section, ContactEmail } from "@/components/legal/LegalPage";

export const metadata = {
  title: "Support · Peckers",
  description: "Help with the Peckers Management System (PMS) app and website.",
};

export default function SupportPage() {
  return (
    <LegalPage
      title="Support"
      intro="Help with the Peckers Management System (PMS), on the website and in the Peckers app."
    >
      <Section title="Contact">
        <p>
          For help with PMS, speak to your store manager or email <ContactEmail />. Include your name,
          your store and what you were trying to do.
        </p>
      </Section>

      <Section title="I can't sign in">
        <ul>
          <li>Check you are on the right sign-in screen: crew, cover driver, manager or admin.</li>
          <li>Use the username and password your manager gave you.</li>
          <li>
            Forgotten your password? Use <Link href="/forgot-password">Forgot password</Link>, or ask
            your manager to reset it.
          </li>
          <li>After several wrong attempts, sign-in is paused for a short time. Wait, then try again.</li>
        </ul>
      </Section>

      <Section title="My clock-in was refused">
        <ul>
          <li>
            You need to be at a Peckers store. Allow location for the Peckers app (on iPhone: Settings
            &rsaquo; Peckers &rsaquo; Location &rsaquo; While Using the App) and turn on Precise Location.
          </li>
          <li>
            If you have a booked shift, you can&apos;t clock in before its start time. If your manager asked
            you to start early, they can record it for you.
          </li>
          <li>Forgot to clock in or out? Tell your manager, who can add or correct the entry.</li>
        </ul>
      </Section>

      <Section title="My hours or pay look wrong">
        <p>
          Your manager checks and approves each day&apos;s hours before they are paid. If something is
          wrong, tell your manager as soon as possible, ideally before the weekly payout.
        </p>
      </Section>

      <Section title="I'm not getting shift reminders">
        <p>
          Allow notifications for the Peckers app (on iPhone: Settings &rsaquo; Notifications &rsaquo;
          Peckers), then sign out and sign back in so your phone is registered again.
        </p>
      </Section>

      <Section title="Deleting your account" id="delete-account">
        <p>
          Your PMS account is created by Peckers, so it is closed by Peckers rather than in the app. To
          ask for your account and personal data to be deleted, email <ContactEmail /> or ask your store
          manager. We will close your account and delete the data we are not legally required to keep.
          Pay and tax records must be kept for a period by law; see the{" "}
          <Link href="/privacy">privacy policy</Link>.
        </p>
      </Section>
    </LegalPage>
  );
}
