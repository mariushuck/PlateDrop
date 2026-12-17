#!/usr/bin/env node
/**
 * Vergibt oder entzieht Admin-Rechte.
 *
 * Admin-Rechte sind über die Anwendung bewusst nicht änderbar — das Feld ist in
 * better-auth als `input: false` deklariert und keine Server Action fasst es an.
 * Der einzige Weg führt über dieses Skript mit Owner-Zugang zur Datenbank:
 *
 *   docker compose run --rm migrate node scripts/set-admin.mjs halter@example.com
 *   docker compose run --rm migrate node scripts/set-admin.mjs halter@example.com --revoke
 */
import { runScript, withAdminClient } from "./lib/db.mjs";

async function main() {
  const args = process.argv.slice(2);
  const revoke = args.includes("--revoke");
  const email = args
    .find((arg) => !arg.startsWith("--"))
    ?.trim()
    .toLowerCase();

  if (!email) {
    throw new Error(
      "Bitte eine E-Mail-Adresse angeben: node scripts/set-admin.mjs <e-mail> [--revoke]",
    );
  }

  await withAdminClient(async (client) => {
    const { rowCount } = await client.query(
      "UPDATE users SET is_admin = $1 WHERE lower(email) = $2",
      [!revoke, email],
    );

    if (rowCount === 0) {
      throw new Error(`Kein Konto mit der Adresse ${email} gefunden.`);
    }

    console.log(revoke ? `Admin-Rechte entzogen: ${email}` : `Admin-Rechte vergeben: ${email}`);
  });
}

runScript(main);
