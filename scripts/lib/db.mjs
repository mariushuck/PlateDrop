import pg from "pg";

/**
 * Führt `fn` mit einer Owner-Verbindung (`DATABASE_ADMIN_URL`) aus und schließt
 * sie danach. Die Wartungsskripte brauchen den Owner: die App-Rolle sähe wegen
 * RLS nur die Zeilen des jeweiligen Nutzers.
 */
export async function withAdminClient(fn) {
  const connectionString = process.env.DATABASE_ADMIN_URL;
  if (!connectionString) {
    throw new Error("DATABASE_ADMIN_URL ist nicht gesetzt.");
  }

  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Startet `main`; ein Fehler erscheint als Meldung auf stderr und setzt Exit-Code 1. */
export function runScript(main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
