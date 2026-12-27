import "@fontsource/barlow/400.css";
import "@fontsource/barlow/500.css";
import "@fontsource/barlow/600.css";
import "@fontsource/barlow/700.css";
import "@fontsource/barlow-condensed/500.css";
import "@fontsource/barlow-condensed/600.css";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Shell } from "@/components/Shell";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "QuakeWave", template: "%s | QuakeWave" },
  description: "How much earthquake warning could you get, anywhere on Earth? Real earthquakes, real stations, and a working detector. A research simulation.",
  icons: { icon: "/icon.svg" },
};
export const viewport: Viewport = { themeColor: "#f6b91a", width: "device-width", initialScale: 1 };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body><Shell>{children}</Shell></body>
    </html>
  );
}
