import type { Metadata } from "next";
import { Planner } from "@/components/Planner";

export const metadata: Metadata = { title: "Your place" };

export default function Page() {
  return <Planner />;
}
