"use client";
import { cityStatus, type CityStatus } from "@/lib/countdown";
import { useNow, useSession } from "@/lib/hooks";
import type { Session } from "@/lib/session";
import type { City } from "@/lib/types";

/**
 * The countdown, drawn as a California freeway mileage sign. On the road the
 * number is miles to the city; here it is seconds until the city shakes.
 */
export function Sign({ session, cities }: { session: Session; cities: City[] }) {
  useSession(session);
  const now = useNow(session);
  const quake = session.main();
  const rows = cityStatus(quake, cities, now);
  const live = rows.length > 0;
  return (
    <section className="sign" aria-labelledby="sign-title">
      <h2 id="sign-title" className="sign__title">{live ? "Seconds until shaking" : "No alert"}</h2>
      <ul className="sign__rows">
        {live
          ? rows.map((r) => <Row key={r.city.id} r={r} />)
          : cities.map((c) => (
              <li key={c.id} className="sign__row sign__row--idle">
                <span>{c.name}</span>
              </li>
            ))}
      </ul>
      {quake?.coverageReduced && <p className="sign__note">Coverage reduced here. New alerts are on hold.</p>}
    </section>
  );
}

function Row({ r }: { r: CityStatus }) {
  return (
    <li className={`sign__row sign__row--${r.outlook}`}>
      <span>{r.city.name}</span>
      {r.outlook === "counting" && (
        <span className="sign__number">
          {r.left}
          <span className="sr-only"> seconds</span>
        </span>
      )}
      {r.outlook === "shaking" && <span className="sign__word sign__word--now">Shaking now</span>}
      {r.outlook === "late" && <span className="sign__word">No warning possible</span>}
      {r.outlook === "passed" && <span className="sign__word">Had {Math.floor(r.warning)} s</span>}
    </li>
  );
}
