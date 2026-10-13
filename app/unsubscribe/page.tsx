/**
 * The page the footer's unsubscribe link opens. One page, one button, no login and no questions:
 * CAN-SPAM allows asking for nothing beyond a single page visit. Opening the page changes nothing
 * (link scanners open links); the button POSTs to /api/unsubscribe, which applies it immediately.
 * The page never shows the address the token belongs to.
 */
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isUnsubscribeToken } from "@/lib/outreach/compliance";

export const dynamic = "force-dynamic";
export const metadata = { title: "Unsubscribe · SupplyChainPulse", robots: { index: false } };

function Message({ title, body }: { title: string; body: string }) {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-16">
      <Card>
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{body}</CardDescription>
        </CardHeader>
      </Card>
    </main>
  );
}

export default async function UnsubscribePage({ searchParams }: PageProps<"/unsubscribe">) {
  const { token, status } = await searchParams;

  if (status === "done") {
    return (
      <Message
        title="You have been unsubscribed"
        body="You will not receive further outreach emails from SupplyChainPulse at this address. This took effect immediately."
      />
    );
  }
  if (status === "invalid" || !isUnsubscribeToken(token)) {
    return (
      <Message
        title="This unsubscribe link is not valid"
        body="Open the unsubscribe link from the most recent email you received. Every email carries one."
      />
    );
  }

  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-16">
      <Card>
        <CardHeader>
          <CardTitle>Unsubscribe from SupplyChainPulse outreach</CardTitle>
          <CardDescription>
            You will stop receiving project and regulatory outreach emails at the address this link was sent to.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form method="post" action="/api/unsubscribe">
            <input type="hidden" name="token" value={token} />
            <button
              type="submit"
              className="inline-flex h-9 w-full items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              Unsubscribe
            </button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
