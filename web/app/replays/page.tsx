import type { Metadata } from "next";
import { Watch } from "@/components/Watch";

export const metadata: Metadata = { title: "Replays" };

export default function Page() {
  return <Watch />;
}
