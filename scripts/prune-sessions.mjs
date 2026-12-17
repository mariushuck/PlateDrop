#!/usr/bin/env node
/**
 * Entfernt abgelaufene Sitzungen.
 *
 * better-auth legt in `sessions."ipAddress"` die IP-Adresse der Anmeldung im
 * Klartext ab und räumt abgelaufene Zeilen von sich aus nie weg — sie blieben
 * sonst unbegrenzt liegen. Die IP selbst bleibt bewusst erhalten: Sie ist der
 * Schlüssel, mit dem better-auth Anmeldeversuche bremst. Begrenzt wird also
 * nicht die Erhebung, sondern die Aufbewahrung.
 *
 * Abgelaufene Sitzungen sind ohnehin wertlos: Sie taugen weder zur Anmeldung
 * noch zur Rate-Limit-Auswertung.
 *
 *   docker compose run --rm migrate node scripts/prune-sessions.mjs
 */
import { runScript, withAdminClient } from "./lib/db.mjs";

async function main() {
  await withAdminClient(async (client) => {
    const { rowCount } = await client.query('DELETE FROM sessions WHERE "expiresAt" < now()');

    console.log(
      rowCount === 0
        ? "keine abgelaufenen Sitzungen"
        : `${rowCount} abgelaufene Sitzung(en) entfernt`,
    );
  });
}

runScript(main);
