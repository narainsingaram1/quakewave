/** Where the gateway is. Empty means "the site that served this page". */
export const GATEWAY = process.env.NEXT_PUBLIC_GATEWAY ?? "";

export async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, init);
  const body = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok || body === null) throw new Error(body?.error ?? "The server did not answer as expected.");
  return body;
}

export const api = {
  get: <T,>(path: string) => json<T>(GATEWAY + path, { credentials: "include" }),
  send: <T,>(method: "POST" | "DELETE", path: string, body?: unknown) =>
    json<T>(GATEWAY + path, {
      method,
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
};

export function socketUrl(): string {
  const base = GATEWAY || window.location.origin;
  return `${base.replace(/^http/, "ws")}/ws`;
}

/** True when this page has a gateway behind it, false on the public static site. */
export async function hasGateway(): Promise<boolean> {
  try {
    const s = await json<{ service?: string }>(`${GATEWAY}/api/status`, { signal: AbortSignal.timeout(2500) });
    return s.service === "quakewave";
  } catch {
    return false;
  }
}
