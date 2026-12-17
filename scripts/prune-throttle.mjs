#!/usr/bin/env node
/**
 * Entfernt alte Zeilen aus `message_throttle`.
 *
 * Der IP-Hash im Rate-Limiter rotiert täglich (src/lib/utils/rateLimit.ts).
 * Zeilen aus vergangenen Tagen zeigen also auf einen Hash, der nie wieder
 * getroffen wird — sie sind toter Ballast. Für das laufende Fenster zählt nur
 * die letzte Minute, ein Sicherheitsabstand von zwei Tagen ist reichlich.
 *
 *   docker compose run --rm migrate node scripts/prune-throttle.mjs
 */
import { runScript, withAdminClient } from "./lib/db.mjs";

const RETAIN_DAYS = Number.parseInt(process.env.THROTTLE_RETAIN_DAYS ?? "2", 10) || 2;

async function main() {
  await withAdminClient(async (client) => {
    const { rowCount } = await client.query(
      `DELETE FROM message_throttle WHERE window_start < now() - ($1 || ' days')::interval`,
      [RETAIN_DAYS],
    );
    console.log(
      rowCount === 0
        ? "keine veralteten Throttle-Zeilen"
        : `${rowCount} veraltete Throttle-Zeile(n) entfernt`,
    );
  });
}

runScript(main);
