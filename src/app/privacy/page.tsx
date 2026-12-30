import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description:
    "Privacy policy and data deletion instructions for Abitzu CRM — A BIT of Zillion Universe.",
  robots: { index: true, follow: true },
};

export default function PrivacyPage() {
  return (
    <main className="mx-auto min-h-screen w-full max-w-3xl px-6 py-12">
      <div className="mb-8 flex items-center gap-4">
        <div className="flex items-center justify-center overflow-hidden rounded-xl bg-white px-3 py-2 ring-1 ring-border">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/abitzu-logo.jpg"
            alt="Abitzu — A BIT of Zillion Universe"
            className="h-16 w-auto object-contain"
          />
        </div>
        <div>
          <h1 className="text-2xl font-semibold text-foreground">
            Abitzu CRM Privacy Policy
          </h1>
          <p className="text-sm text-muted-foreground">
            A BIT of Zillion Universe
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-6 text-sm leading-6 text-foreground">
        <section>
          <h2 className="mb-2 text-base font-semibold">What Abitzu CRM is</h2>
          <p>
            Abitzu CRM is a customer relationship management tool used by
            Abitzu and its business customers to manage WhatsApp enquiries
            for salon and spa software. It stores contact details, message
            history, and enquiry notes so our team can respond to and
            follow up on enquiries.
          </p>
        </section>

        <section>
          <h2 className="mb-2 text-base font-semibold">Data we collect</h2>
          <p>
            When you message a business using Abitzu CRM on WhatsApp, we may
            store your name, phone number, message content, and details you
            share with us (such as your salon or spa name and city). We use
            this data only to respond to your enquiry, arrange demos, and
            provide support. We do not sell your personal data.
          </p>
        </section>

        <section>
          <h2 className="mb-2 text-base font-semibold">How data is shared</h2>
          <p>
            Messages are delivered through Meta&apos;s WhatsApp Business
            Platform. Data is stored with our hosting and database
            providers solely to operate the service. We share data with
            third parties only where needed to run Abitzu CRM or where
            required by law. If you came to us from an ad on Facebook or
            Instagram and our team finds that our software fits your
            business, we tell Meta that the ad led to a suitable enquiry, so
            that our ads reach similar businesses. We send only Meta&apos;s
            own reference for the ad click, not your name, phone number or
            messages.
          </p>
        </section>

        <section>
          <h2 className="mb-2 text-base font-semibold">Data deletion</h2>
          <p>
            To request deletion of your data, email{" "}
            <a className="underline" href="mailto:admin@abitzu.com">
              admin@abitzu.com
            </a>{" "}
            from an address we can reply to, mentioning the phone number you
            used on WhatsApp. We will delete your contact record and message
            history from Abitzu CRM and confirm by email.
          </p>
        </section>

        <section>
          <h2 className="mb-2 text-base font-semibold">Contact</h2>
          <p>
            Questions about this policy:{" "}
            <a className="underline" href="mailto:admin@abitzu.com">
              admin@abitzu.com
            </a>
            .
          </p>
        </section>
      </div>
    </main>
  );
}
