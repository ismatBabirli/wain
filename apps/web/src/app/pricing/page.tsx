import type { Metadata } from "next";
import { SiteNav } from "@/components/home/SiteNav";
import { MACHINES, PLANS, machineById } from "@/lib/plans";
import styles from "./pricing.module.css";

export const metadata: Metadata = {
  title: "Wain Cloud pricing",
  description: "See Wain Cloud plans and machine usage rates. Wain Cloud is in limited access.",
};

const FOOTER_LINKS = [
  { label: "Pricing", href: "/pricing" },
  { label: "Cloud terms", href: "/docs/reference/cloud-terms" },
  { label: "Privacy", href: "/docs/reference/privacy" },
  { label: "Refund policy", href: "/docs/reference/refund-policy" },
  { label: "Support", href: "/help" },
];

export default function Pricing() {
  return (
    <div data-pricing className={`${styles.page} min-h-screen font-inter antialiased`}>
      <a className={styles.skip} href="#content">Skip to content</a>
      <header className="px-4 pt-6">
        <SiteNav bare current="pricing" />
      </header>
      <main id="content" className={styles.content} tabIndex={-1}>
        <div className={styles.intro}>
          <h1>Wain Cloud pricing</h1>
          <p>Run coding tasks on Cloud machines. Plans and usage are billed per Wain organization, with no per-seat fees.</p>
          <p className={styles.access}>Wain Cloud is in limited access.</p>
        </div>
        <section className={styles.plans} aria-label="Cloud plans">
          {Object.values(PLANS).map((plan) => (
            <article key={plan.id} className={styles.plan}>
              <h2>{plan.name}</h2>
              <p className={styles.price}>
                <strong>${plan.priceCents / 100}</strong>{" "}
                <span>{plan.priceCents ? "USD / month, plus tax" : "USD · no subscription"}</span>
              </p>
              <ul role="list">
                <li>{plan.includedCents ? `$${plan.includedCents / 100} of machine time each month` : "Machine usage paid with credit"}</li>
                <li>Up to {plan.awake} machines awake at once</li>
                <li>Machines up to {machineById(plan.largest)!.name}</li>
                <li>Cloud bot machines {plan.bots ? "included" : "unavailable"}</li>
              </ul>
            </article>
          ))}
        </section>
        <p className={styles.note}>Included machine time resets monthly. Cloud uses included time before any prepaid credit.</p>
        <section className={styles.rates} aria-labelledby="usage">
          <h2 id="usage">Machine usage rates</h2>
          <p>Machines are billed only while awake. Rates are in USD.</p>
          <dl>
            {MACHINES.map((machine) => (
              <div key={machine.id}>
                <dt>{machine.name}</dt>
                <dd>${(machine.perHourCents / 100).toFixed(2)} / hour</dd>
              </div>
            ))}
          </dl>
        </section>
      </main>
      <footer className={`${styles.content} ${styles.footer}`}>
        <nav aria-label="Footer">
          {FOOTER_LINKS.map(({ label, href }) => <a key={href} href={href}>{label}</a>)}
        </nav>
      </footer>
    </div>
  );
}
