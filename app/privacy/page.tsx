import Link from "next/link";
import { LegalPage, Section, Detail, ContactEmail } from "@/components/legal/LegalPage";
import { LEGAL } from "@/lib/legal";

export const metadata = {
  title: "Privacy policy · Peckers",
  description: "How Peckers Management System (PMS) uses staff personal data.",
};

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy policy" intro={<>Last updated {LEGAL.policyUpdated}</>}>
      <p>
        This policy explains what personal data the Peckers Management System (PMS) holds about you,
        why, who can see it, and the choices you have. PMS is the internal software Peckers uses for
        clocking in and out, rotas, hours approval and pay. It covers the PMS website and the Peckers
        app for iPhone and Android.
      </p>

      <Section title="Who we are">
        <p>
          PMS is run by <strong>{LEGAL.companyName}</strong>, trading as {LEGAL.tradingName}
          {" "}(company number <Detail value={LEGAL.companyNumber} placeholder="COMPANY NUMBER" />),
          registered at <Detail value={LEGAL.registeredAddress} placeholder="REGISTERED ADDRESS" />.
        </p>
        <p>
          Our stores are run by companies in the Peckers group ({LEGAL.groupCompanies.join(" and ")}).
          If you work in a Peckers store, you are employed by one of them. {LEGAL.companyName} and the
          company that employs you are together responsible (joint controllers) for your personal data
          in PMS.
        </p>
        <p>
          For any privacy question or request, email <ContactEmail />.
        </p>
      </Section>

      <Section title="Who this covers">
        <p>
          Everyone who uses PMS through their work for Peckers: crew, cover drivers, managers and
          administrators. PMS is not open to the public; accounts are created by Peckers, not by
          signing up.
        </p>
      </Section>

      <Section title="What we collect">
        <ul>
          <li>
            <strong>Account and employment details:</strong> your name, username, contact email,
            phone number, date of birth, gender, job role, home store, start date and employment status.
          </li>
          <li>
            <strong>Pay details:</strong> your pay rates, bank account name, bank name, account number
            and sort code, and the records of your pay.
          </li>
          <li>
            <strong>Work records:</strong> your rota shifts, days off and leave, clock-in and clock-out
            times, the store you worked at, hours worked, deliveries made, and any corrections or
            approvals a manager makes to them (including who made them).
          </li>
          <li>
            <strong>Location:</strong> your precise location, taken <strong>only at the moment you press
            clock in or clock out</strong>, to confirm you are at a Peckers store. PMS does not track
            your location at any other time and does not use location in the background.
          </li>
          <li>
            <strong>Profile photo (optional):</strong> a photo you choose to add to your profile.
          </li>
          <li>
            <strong>Notification details:</strong> if you allow notifications, a device token so we can
            send you shift reminders.
          </li>
          <li>
            <strong>Security records:</strong> sign-in attempts (including the IP address used, to block
            repeated failed sign-ins) and a log of important changes made in PMS.
          </li>
        </ul>
        <p>
          We do not use your data for advertising, we do not track you across other apps or websites,
          and we do not sell your data.
        </p>
      </Section>

      <Section title="Why we use it">
        <ul>
          <li>
            <strong>To employ and pay you</strong> (performance of your employment contract): rotas,
            recording and approving your hours, and paying your wages.
          </li>
          <li>
            <strong>To meet legal obligations:</strong> keeping payroll, tax and National Insurance
            records required by HMRC.
          </li>
          <li>
            <strong>For our legitimate interests:</strong> confirming that clock-ins happen at the store,
            keeping PMS secure, preventing fraud, and running and reporting on the business.
          </li>
          <li>
            <strong>With your consent:</strong> your profile photo and notifications. You can remove the
            photo in your profile and turn notifications off in your phone&apos;s settings at any time.
          </li>
        </ul>
      </Section>

      <Section title="Who can see it">
        <p>
          You can see your own details, hours and pay in PMS. Managers and administrators see what they
          need to run rotas, approve hours and pay staff. Bank details are only shown to administrators
          and managers on the staff profile screen.
        </p>
        <p>We use trusted service providers who process data for us, under contract, to run PMS:</p>
        <ul>
          <li><strong>Supabase:</strong> database, sign-in and file storage.</li>
          <li><strong>Vercel:</strong> website hosting.</li>
          <li><strong>Google Firebase and Apple Push Notification service:</strong> delivering notifications.</li>
          <li><strong>Resend:</strong> sending account emails, such as password resets.</li>
          <li>
            <strong>Anthropic:</strong> an AI reporting tool used by administrators, which may process
            staff names, hours and pay figures to answer business questions. It does not use this data
            to train its models.
          </li>
        </ul>
        <p>
          Some of these providers may process data outside the UK. Where they do, the transfer is
          protected by UK-approved safeguards such as the UK International Data Transfer Agreement or
          the UK Extension to the EU-US Data Privacy Framework.
        </p>
        <p>We may also share data where the law requires it, for example with HMRC.</p>
      </Section>

      <Section title="How long we keep it">
        <ul>
          <li>
            <strong>Employment, work and pay records</strong> (including the location recorded with each
            clock-in and clock-out): while you work for Peckers and for {LEGAL.retentionYears} years after
            you leave, as required for payroll and tax records.
          </li>
          <li>
            <strong>Profile photo:</strong> until you remove it or your account is closed.
          </li>
          <li>
            <strong>Notification token:</strong> until you sign out, turn notifications off, or your
            account is closed.
          </li>
          <li>
            <strong>Security records:</strong> only as long as needed to keep PMS secure.
          </li>
        </ul>
      </Section>

      <Section title="Your rights">
        <p>Under UK data protection law you have the right to:</p>
        <ul>
          <li>ask for a copy of the personal data we hold about you;</li>
          <li>ask us to correct anything that is wrong;</li>
          <li>ask us to delete your data, or to restrict or stop using it;</li>
          <li>object to how we use it, and receive your data in a portable format.</li>
        </ul>
        <p>
          To use any of these rights, email <ContactEmail />. We will reply within one month. Some
          records, such as pay and tax records, must be kept by law even after a deletion request; we
          will tell you if that applies.
        </p>
        <p>
          If you are unhappy with how we handle your data, you can complain to the Information
          Commissioner&apos;s Office at{" "}
          <a href="https://ico.org.uk/make-a-complaint/" target="_blank" rel="noopener noreferrer">ico.org.uk</a>.
        </p>
      </Section>

      <Section title="Deleting your account" id="delete-account">
        <p>
          Your PMS account is created by Peckers, so it is closed by Peckers. To ask for your account to
          be deleted, email <ContactEmail /> or ask your store manager. We will close your account and
          delete the data we are not legally required to keep. See{" "}
          <Link href="/support#delete-account">Support</Link> for details.
        </p>
      </Section>

      <Section title="Changes to this policy">
        <p>
          If we change this policy we will update the date at the top of this page and, for significant
          changes, tell staff directly.
        </p>
      </Section>
    </LegalPage>
  );
}
