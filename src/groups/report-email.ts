import { REASON_LABELS, type ReportNotice, type ReportNotifier } from "./reports.js";

/** On Resend's verified domain. Not a mailbox: nobody reads replies. */
const FROM = "Steady reports <reports@mail.jnnabugwu.dev>";
const URL = "https://api.resend.com/emails";
/** Someone is waiting for their report to go through. */
const TIMEOUT_MS = 2_000;

/** `code` reaches the log (`failureReason`), like `RESEND_403`. Resend's own message doesn't: it can quote the email. */
class ResendError extends Error {
  readonly code: string;
  constructor(status: number) {
    super("Resend refused the email");
    this.code = `RESEND_${status}`;
  }
}

/** Emails Jordan that a report is waiting, through Resend. Plain text, with the id, the reason and how to read the rest. */
export class ReportEmailer implements ReportNotifier {
  constructor(
    private readonly apiKey: string,
    private readonly to: string,
    private readonly url: string = URL,
    private readonly timeoutMs: number = TIMEOUT_MS,
  ) {}

  async notify({ reportId, reason }: ReportNotice): Promise<void> {
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": `report-${reportId}`,
        "user-agent": "steady-backend",
      },
      body: JSON.stringify({
        from: FROM,
        to: [this.to],
        subject: `Steady report: ${REASON_LABELS[reason]}`,
        text: [
          "Someone reported a name in Groups. The app told them we'd look within 2 days.",
          `Reason: ${REASON_LABELS[reason]}\nReport: ${reportId}`,
          `To see it, from steady-backend:\nvercel env run -e production -- npm run reports -- show ${reportId}`,
        ].join("\n\n"),
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await response.body?.cancel();
    if (!response.ok) throw new ResendError(response.status);
  }
}
