"use client";
import Link from "next/link";
import { cityStatus, placeStatus, type Status } from "@/lib/countdown";
import { useNow, useSession } from "@/lib/hooks";
import type { Place } from "@/lib/place";
import type { Session } from "@/lib/session";
import { shakingEffect, shakingWord } from "@/lib/shaking";
import type { TravelTimes } from "@/lib/traveltime";
import type { City } from "@/lib/types";

/**
 * The countdown, drawn as a California freeway mileage sign. On the road the
 * number is miles to the city; here it is seconds until the city shakes.
 */
export function Sign({ session, cities, times, place }: { session: Session; cities: City[]; times: TravelTimes; place: Place | null }) {
  useSession(session);
  const now = useNow(session);
  const quake = session.main();
  // A city chosen as "your place" has the yellow panel, so it needs no second row.
  const others = place ? cities.filter((c) => c.lat !== place.lat || c.lon !== place.lon) : cities;
  const rows = cityStatus(quake, others, now);
  const mine = placeStatus(quake, place, times, now);
  const live = rows.length > 0;
  return (
    <section className="sign" aria-labelledby="sign-title">
      <h2 id="sign-title" className="sign__title">{live ? "Seconds until shaking" : "No alert"}</h2>
      {place && <Mine place={place} r={mine} />}
      <ul className="sign__rows">
        {live
          ? rows.map((r) => <Row key={r.id} r={r} />)
          : others.map((c) => (
              <li key={c.id} className="sign__row sign__row--idle">
                <span>{c.name}</span>
              </li>
            ))}
      </ul>
      {!place && <Link href="/place" className="sign__add">Add your place</Link>}
      {quake?.coverageReduced && <p className="sign__note">Coverage reduced here. New alerts are on hold.</p>}
    </section>
  );
}

/** The visitor's place, on the yellow panel California uses for "exit only". */
function Mine({ place, r }: { place: Place; r: Status | null }) {
  return (
    <div className="mine">
      <p className="mine__name"><Link href="/place">{place.name}</Link></p>
      {r && (
        <>
          <p className="mine__what">
            {r.outlook === "counting" ? `${shakingWord(r.mmi)} shaking coming` : r.outlook === "shaking" ? `${shakingWord(r.mmi)} shaking now` : r.outlook === "late" ? `${shakingWord(r.mmi)} shaking, no warning` : `Had ${Math.floor(r.warning)} s before ${shakingWord(r.mmi).toLowerCase()} shaking`}
          </p>
          {r.outlook === "counting" && <p className="mine__number">{r.left}<span className="sr-only"> seconds</span></p>}
          <p className="mine__effect">{shakingEffect(r.mmi)}</p>
        </>
      )}
    </div>
  );
}

function Row({ r }: { r: Status }) {
  return (
    <li className={`sign__row sign__row--${r.outlook}`}>
      <span>{r.name}{r.outlook === "counting" && <small className="sign__force">{shakingWord(r.mmi)}</small>}</span>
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
