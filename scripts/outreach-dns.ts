/**
 * The DNS records that decide whether anything you send is read.
 *
 *   npm run outreach:dns            # the records this configuration needs, and what is published
 *   npm run outreach:dns -- --check # exit 1 unless SPF, DKIM and DMARC all pass
 *
 * Everything else in the outreach path can be right — the consent basis recorded, the footer
 * appended, the unsubscribe honoured in seconds — and the message still lands in spam if the
 * domain cannot prove it sent it. Since February 2024 Gmail and Yahoo require SPF and DKIM and
 * DMARC of bulk senders, plus the one-click unsubscribe this system already sends.
 *
 * Nothing here changes any DNS. Publishing a record is a change to the organisation's domain, and
 * that is not this system's to make — it prints what is needed and reports what it finds.
 */
import { checkDns, requiredRecords } from "@/lib/email/dns";
import { isEmailConfigured, loadEmailConfig } from "@/lib/email/providers";

const has = (name: string): boolean => process.argv.includes(`--${name}`);

const MARK: Record<string, string> = {
  ok: "  ok     ",
  missing: "  MISSING",
  wrong: "  WRONG  ",
  unchecked: "  ?      ",
};

async function main(): Promise<void> {
  if (!isEmailConfigured()) {
    throw new Error("EMAIL_FROM_ADDRESS is not set, so there is no sending domain to check. See .env.example.");
  }
  const config = loadEmailConfig();
  const dnsConfig = {
    provider: config.EMAIL_PROVIDER,
    fromAddress: config.EMAIL_FROM_ADDRESS,
    dkimSelector: config.EMAIL_DKIM_SELECTOR ?? null,
    dmarcReportTo: config.DMARC_REPORT_EMAIL ?? null,
  };

  if (requiredRecords(dnsConfig).length === 0) {
    console.log(
      `Provider is "${config.EMAIL_PROVIDER}", which sends nothing, so no sender authentication is needed.\n` +
        "Set EMAIL_PROVIDER to postmark, resend or ses and run this again before sending for real.",
    );
    return;
  }

  const report = await checkDns(dnsConfig);
  console.log(`\nSending domain ${report.domain} via ${report.provider}\n`);

  for (const finding of report.findings) {
    console.log(`${MARK[finding.status]} ${finding.purpose}`);
    console.log(`           ${finding.type} at ${finding.name}`);
    if (finding.value !== null) console.log(`           publish: ${finding.value}`);
    if (finding.found !== null) console.log(`           found:   ${finding.found}`);
    if (finding.detail !== null) console.log(`           ${finding.detail}`);
    if (finding.status !== "ok") console.log(`           ${finding.why}`);
    console.log("");
  }

  if (report.authenticated) {
    console.log("All three check out. Mail from this domain can be authenticated by a receiver.\n");
  } else {
    console.log(
      "Until these are published, a real provider's mail from this domain will be filed as spam,\n" +
        "and a domain that earns that reputation keeps it after the records are fixed. The sender\n" +
        "refuses to run while this is true; EMAIL_SKIP_DNS_CHECK_REASON overrides it, in writing.\n",
    );
  }

  if (has("check")) process.exitCode = report.authenticated ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
