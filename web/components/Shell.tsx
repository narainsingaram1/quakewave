"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const PAGES = [
  ["/", "Watch"],
  ["/place", "Your place"],
  ["/replays", "Replays"],
  ["/results", "Results"],
  ["/about", "How it works"],
] as const;

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname().replace(/\.html$/, "").replace(/(.)\/$/, "$1");
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <div className="banner" role="note">
        <strong>Research simulation, not a real alert.</strong> For real warnings, use your country&rsquo;s official alert service.
      </div>
      <header className="header">
        <Link href="/" className="brand">
          <svg viewBox="0 0 34 24" aria-hidden="true">
            <path d="M1 12h7l2.4-4 3 13L18 2l3.6 16 2.4-6h9" />
          </svg>
          QuakeWave
        </Link>
        <nav aria-label="Main">
          {PAGES.map(([href, label]) => (
            <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{label}</Link>
          ))}
        </nav>
      </header>
      {children}
    </>
  );
}
