import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { readConfig } from "../src/config.js";
import { ReportEmailer } from "../src/groups/report-email.js";
import { tellNotifier } from "../src/groups/reports.js";

const REPORT = { reportId: "3f0c2f0e-8f0e-4a53-9d43-1c1f6a3f1c11", reason: "impersonation" } as const;

/** Against a real HTTP server that answers with Resend's status codes; the server isn't Resend. */
describe("the email about a report", () => {
  let server: Server;
  let url: string;
  let status: number | "hang";
  let requests: { headers: Record<string, unknown>; body: string }[];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        requests.push({ headers: { ...request.headers, method: request.method }, body });
        if (status !== "hang") response.writeHead(status, { "content-type": "application/json" }).end('{"message":"to someone@example.com"}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/emails`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    status = 200;
    requests = [];
  });

  test("has the id, the reason and how to read the rest, once per report", async () => {
    expect(await tellNotifier(new ReportEmailer("re_test", "jordan@example.com", url), REPORT)).toBeNull();
    expect(requests[0]!.headers).toMatchObject({
      method: "POST",
      authorization: "Bearer re_test",
      "content-type": "application/json",
      "idempotency-key": `report-${REPORT.reportId}`,
    });
    expect(JSON.parse(requests[0]!.body)).toEqual({
      from: "Steady reports <reports@mail.jnnabugwu.dev>",
      to: ["jordan@example.com"],
      subject: "Steady report: pretending to be someone",
      text: `Someone reported a name in Groups. The app told them we'd look within 2 days.

Reason: pretending to be someone
Report: ${REPORT.reportId}

To see it, from steady-backend:
vercel env run -e production -- npm run reports -- show ${REPORT.reportId}`,
    });
  });

  test("a refusal, no answer and no connection each have a reason for the log, without Resend's message", async () => {
    for (const refused of [401, 403, 422, 429, 500]) {
      status = refused;
      expect(await tellNotifier(new ReportEmailer("re_test", "jordan@example.com", url), REPORT)).toBe(`RESEND_${refused}`);
    }
    status = "hang";
    expect(await tellNotifier(new ReportEmailer("re_test", "jordan@example.com", url, 100), REPORT)).toBe("no_answer");
    expect(await tellNotifier(new ReportEmailer("re_test", "jordan@example.com", "http://127.0.0.1:1/"), REPORT)).toMatch(/^(unexpected|ECONNREFUSED)$/);
  });

  test("needs both the key and the address", () => {
    expect(readConfig({ RESEND_API_KEY: "re_test" }).reportEmail).toBeUndefined();
    expect(readConfig({ REPORTS_EMAIL_TO: "jordan@example.com" }).reportEmail).toBeUndefined();
    expect(readConfig({ RESEND_API_KEY: "re_test\n", REPORTS_EMAIL_TO: " jordan@example.com" }).reportEmail).toEqual({ apiKey: "re_test", to: "jordan@example.com" });
  });
});
