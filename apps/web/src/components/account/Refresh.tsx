"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/// Reads the page again every two seconds for a minute, while a payment
/// waits on Dodo's webhook, then says where it will show.
export function Refresh() {
  const router = useRouter();
  const [late, setLate] = useState(false);
  useEffect(() => {
    let n = 0;
    const id = setInterval(() => {
      if (++n > 30) {
        clearInterval(id);
        setLate(true);
      } else router.refresh();
    }, 2000);
    return () => clearInterval(id);
  }, [router]);
  return <>{late ? "It will show on the Billing page once Dodo confirms it." : "Waiting for Dodo to confirm it…"}</>;
}
