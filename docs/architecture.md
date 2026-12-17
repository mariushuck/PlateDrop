# Technische Dokumentation

PlateDrop ist eine Web-App, mit der sich anonym Nachrichten an deutsche Kennzeichen senden lassen.
Lesen darf sie nur, wer das Kennzeichen nachweislich besitzt. Diese Asymmetrie — **öffentlich
schreiben, authentifiziert lesen** — ist die zentrale Entwurfsvorgabe; nahezu jede Entscheidung im
System dient ihr.

Seit Migration `0014` gibt es dazu Organisationen für Privatgelände (Firmenparkplätze, Wohnanlagen,
private Parkflächen): Standorte mit eigenem QR-Code, Mitglieder je Standort, Org-Admins. Dort dürfen
angemeldete Mitglieder als Absender erkennbar sein und – wenn die Organisation es erlaubt – Freitext
schreiben; Org-Admins verwalten, lesen aber keine Nachrichten. Die Grundregel bleibt: lesen darf nur
der freigegebene Halter, und öffentliche und Organisations-Bereiche sind strikt getrennt.

Das Dokument beschreibt, wie das System aufgebaut ist und warum. Für den Betrieb siehe die
[Admin-Anleitung](admin.md).

---

## 1. Überblick

Die Anwendung läuft vollständig selbst betrieben. Es gibt keinen verwalteten Dienst: Datenbank,
Authentifizierung, Dateiablage und Mailversand liegen alle in eigenen Containern.

```mermaid
flowchart LR
    Browser["Browser"]
    Proxy["proxy — Caddy<br/>TLS, Port 80/443"]
    Web["web — Next.js 16<br/>Server Components,<br/>Server Actions"]
    DB[("db — PostgreSQL 18<br/>Volume pgdata")]
    Vol[("Volume proofs<br/>Beweisfotos")]
    SMTP["SMTP<br/>Mailpit / Relay"]
    Migrate["migrate<br/>One-shot"]
    Notifier["notifier<br/>Outbox-Versand"]

    Browser -->|HTTPS| Proxy
    Proxy -->|HTTP| Web
    Web -->|"pg-Pool, Rolle platedrop_app"| DB
    Web -->|Dateisystem| Vol
    Web -->|nodemailer| SMTP
    Migrate -->|"Rolle platedrop_owner"| DB
    Notifier -->|"Rolle platedrop_owner,<br/>notification_outbox"| DB
    Notifier -->|nodemailer| SMTP
    Migrate -.->|"läuft vor web"| Web
```

| Container | Aufgabe |
| --- | --- |
| `db` | PostgreSQL 18. Hält Nutzer, Sitzungen, Kennzeichen, Nachrichten und die Rate-Limit-Fenster. |
| `migrate` | Läuft einmal vor `web`, legt die App-Rolle an und spielt offene Migrationen ein. Beendet sich danach. |
| `web` | Die Anwendung. Rendert serverseitig, nimmt Mutationen über Server Actions entgegen. Healthcheck gegen `/api/health`. |
| `notifier` | Dauerprozess `scripts/notifier.mjs`. Holt fällige Einträge aus `notification_outbox` und verschickt die Benachrichtigungs-Mails (seit `0013`). Getrennt von `web`, damit die Antwortzeit des öffentlichen Formulars nicht verrät, ob hinter einem Kennzeichen ein Konto steht. |
| `proxy` | Caddy, optional über das Compose-Profil `proxy`. TLS-Terminierung, HSTS, holt Zertifikate selbst. |
| `backup` | Nur in Produktion, Compose-Profil `backup`. Einmaliger Lauf von `scripts/backup.sh`: Dump plus Foto-Archiv ins Volume `backups`. |

`web`, `migrate` und `notifier` teilen sich dasselbe Image: Der standalone-Build von Next.js enthält
bereits `pg`, ein zweites Image wäre reiner Ballast. Für den Notifier kopiert das Dockerfile
zusätzlich `nodemailer` (die App bündelt es in ihre Server-Chunks) und den Nachrichtenkatalog. Über `migrate` laufen auch die Wartungsskripte
(`docker compose run --rm migrate node scripts/…`), weil der Service als Owner verbindet und das
Foto-Volume eingebunden hat.

---

## 2. Schichten und Verantwortungen

```mermaid
flowchart TD
    CC["Client Components<br/>Formulare, Knöpfe"]
    SC["Server Components<br/>Seiten, Layouts"]
    SA["Server Actions<br/>alle Mutationen"]
    SESS["lib/auth/session.ts<br/>requireUser / requireAdmin"]
    CTX["lib/db/context.ts<br/>withUser / withAnon"]
    Q["lib/db/queries.ts<br/>sämtliches SQL"]
    RLS["PostgreSQL<br/>RLS-Policies"]

    CC -->|"Aufruf"| SA
    SC --> SESS
    SA --> SESS
    SC --> Q
    SA --> Q
    Q --> CTX
    CTX -->|"Transaktion mit<br/>app.user_id"| RLS
```

| Schicht | Verantwortung |
| --- | --- |
| Client Components | Nur Interaktion: Eingaben entgegennehmen, Zustand anzeigen. **Kein Datenbankzugriff.** |
| Server Components | Daten für die Darstellung laden, Zugang absichern. |
| Server Actions | Eingaben validieren, Mutationen ausführen. Der einzige Schreibweg. |
| `session.ts` | Wer fragt gerade, und darf er das? |
| `queries.ts` | Sämtliches SQL der Anwendung, gebündelt an einer Stelle. |
| `context.ts` | Öffnet die Transaktion und teilt der Datenbank die Identität des Anfragenden mit. |
| Policies | Setzen durch, welche Zeilen dabei überhaupt sichtbar sind. |

**Warum Client Components nicht an die Datenbank dürfen.** Unter Supabase sprachen sie über PostgREST
direkt mit der Datenbank; RLS war dabei die einzige Schranke. Ohne PostgREST gibt es diesen Weg
nicht mehr: Die Zugangsdaten zur Datenbank liegen ausschließlich serverseitig, und in Produktion ist
der Datenbank-Port überhaupt nicht nach außen exponiert. (In der Entwicklung mappt das Override
`localhost:5432` für Werkzeuge wie `psql` — für den Browser ändert das nichts, er hat keine
Zugangsdaten.) Daten kommen deshalb beim Rendern in die Seite, und interaktive Teile
sind kleine Client Components darunter.

---

## 3. Request-Wege

### Server Actions sind der einzige Weg für Mutationen

Nachricht senden, Kennzeichen beanspruchen, Foto hochladen, Freigabe erteilen, Datenexport,
Kontolöschung, alle Auth-Formulare — alles läuft über Server Actions. Für Schreibzugriffe gibt es
bewusst **keine** API-Routen.

### Drei Route Handler als bewusste Ausnahmen

| Route | Warum sie existiert |
| --- | --- |
| [`/api/auth/[...all]`](../src/app/api/auth/[...all]/route.ts) | better-auth braucht sie. Die Links in Bestätigungs- und Reset-Mails müssen auf eine URL zeigen, nicht auf eine Server Action. |
| [`/api/proofs/[...path]`](../src/app/api/proofs/[...path]/route.ts) | **Nur GET, verändert nichts.** Ein `<img>`-Tag braucht eine URL. Prüft bei jedem Abruf Sitzung und Berechtigung neu. |
| [`/api/health`](../src/app/api/health/route.ts) | **Nur GET, verändert nichts.** Container-Healthcheck und Uptime-Monitor brauchen eine URL. Führt `SELECT 1` aus, antwortet 200 oder 503, dazu `outboxLagSeconds`. |

Der Aushang für Standorte ist bewusst **kein** weiterer Route Handler: eine druckbare Seite mit
serverseitig erzeugtem QR-SVG, gedruckt oder als PDF gespeichert über den Browser.

Die Regel „keine API-Routen" gilt für Mutationen. Keine der Ausnahmen schreibt etwas — abgesehen
von better-auth selbst, das über seine Endpunkte Token bestätigt.

### Routen der Anwendung

| Route | Beschreibung | Zugriff |
| --- | --- | --- |
| `/` | Anonyme Nachricht an ein Kennzeichen senden | öffentlich |
| `/login` | Anmeldung und Registrierung | öffentlich |
| `/forgot-password` | Passwort-Reset anfordern | öffentlich |
| `/reset-password` | Neues Passwort setzen, Token aus der E-Mail | öffentlich |
| `/s/[token]` | Nachricht an ein Fahrzeug auf einem Gelände (Ziel des Standort-QR), Beitritt beantragen | öffentlich; Beitritt angemeldet |
| `/dashboard` | Kennzeichen verwalten (öffentlich und je Organisation), Gelände, Nachrichten lesen | angemeldet |
| `/dashboard/settings` | Benachrichtigungen, Anzeigename, E-Mail und Passwort ändern, Daten exportieren, Konto löschen | angemeldet |
| `/admin` | Offene Verifizierungen (öffentliche Kennzeichen) und Meldungen | angemeldet + Admin |
| `/o/[slug]/admin` | Verwaltung einer Organisation: Beitritte, Kennzeichen, Standorte, Fuhrparkliste, Einstellungen, Statistik | angemeldet + Org-Admin, sonst 404 |
| `/o/[slug]/admin/sites/[siteId]/aushang` | Druckbarer Aushang mit QR-Code | angemeldet + Org-Admin |
| `/betreiber` | Seite für Betreiber privater Gelände, Pilot anfragen | öffentlich |
| `/impressum`, `/datenschutz` | Rechtliches | öffentlich |
| `/api/auth/[...all]` | better-auth-Endpunkte | öffentlich |
| `/api/proofs/[...path]` | Beweisfoto ausliefern | Halter oder Admin, pro Abruf geprüft |
| `/api/health` | Erreichbarkeit der Datenbank | öffentlich, liefert nur `{"status": …}` |

### Kennzeichen-Normalisierung

Jedes Kennzeichen durchläuft vor jedem Datenbankzugriff `parsePlate` aus
[`plateUtils.ts`](../src/lib/utils/plateUtils.ts). Gespeichert wird die Form
`ORTSKÜRZEL-BUCHSTABEN-ZAHL`, optional mit `E` oder `H`: aus `ka ab 1234` wird `KA-AB-1234`.
Ortskürzel dürfen Umlaute enthalten (`TÖL`, `MÜ`), die Zahl beginnt nie mit einer Null.

**Die Trennstriche sind Teil des Werts.** Bis Migration 0008 wurde `KAAB1234` gespeichert. Dabei
fallen verschiedene Kennzeichen zusammen: `K-AB 1234` (Köln) und `KA-B 1234` (Karlsruhe) wurden
beide zu `KAB1234`, und wer eines davon verifizierte, las die Nachrichten an das andere. Fehlt in
der Eingabe die Trennung zwischen Ortskürzel und Buchstaben, probiert `parsePlate` alle
Aufteilungen durch: Ist genau eine gültig, wird sie übernommen (`BM123` → `B-M-123`), sonst lehnt
das Formular die Eingabe mit der Bitte um ein Trennzeichen ab. Ein `CHECK` auf `verified_plates`
und `messages` setzt dasselbe Muster in der Datenbank durch, sodass kein Schreibweg die
Normalisierung umgehen kann.

Das ist keine Kosmetik. Nachrichten und Kennzeichen werden über `plate_number` verknüpft — würden
Schreib- und Lesepfad unterschiedlich normalisieren, fände der Join in `listMessagesForUser` nichts
mehr, und Halter sähen ihre Nachrichten nicht.

---

## 4. Datenmodell

```mermaid
erDiagram
    users ||--o{ sessions : "hat"
    users ||--o{ accounts : "hat"
    users ||--o{ verified_plates : "beansprucht"
    verified_plates }o..o{ messages : "verknuepft ueber plate_number"
    messages ||--o{ message_reports : "gemeldet als"
    users ||--o{ message_reports : "meldet"
    users ||--o| notification_settings : "stellt ein"
    messages ||--o{ notification_outbox : "loest aus"

    users {
        text id PK
        text email UK
        boolean emailVerified
        boolean is_admin
    }
    sessions {
        text id PK
        text userId FK
        text token UK
        timestamptz expiresAt
        text ipAddress
    }
    accounts {
        text id PK
        text userId FK
        text providerId
        text password "scrypt-Hash"
    }
    verifications {
        text id PK
        text identifier
        text value
        timestamptz expiresAt
    }
    verified_plates {
        uuid id PK
        text user_id FK
        text plate_number
        boolean is_verified
        text verification_status
        text verification_code
        text proof_image_url
        timestamptz paused_until
    }
    messages {
        uuid id PK
        text plate_number
        text_array message_types
        text message_text
        timestamptz created_at
        timestamptz hidden_at
        timestamptz read_at
    }
    notification_settings {
        text user_id PK
        boolean email_enabled
        smallint quiet_start
        smallint quiet_end
    }
    notification_outbox {
        bigint id PK
        uuid message_id FK
        text user_id FK
        integer attempts
        timestamptz sent_at
    }
    message_reports {
        uuid id PK
        uuid message_id FK
        text reporter_id FK
        text reason
        timestamptz resolved_at
    }
    message_throttle {
        text ip_hash PK
        timestamptz window_start
        integer count
    }
```

`messages` und `verified_plates` sind **nicht** über einen Fremdschlüssel verbunden, sondern nur über
den gemeinsamen Wert in `plate_number`. Das ist Absicht: Eine Nachricht existiert unabhängig davon,
ob das Kennzeichen jemals beansprucht wird, und sie trägt keinerlei Spur ihres Absenders.

### Tabellen von better-auth

Erzeugt aus der Konfiguration in [`server.ts`](../src/lib/auth/server.ts), festgehalten in
[`0002_auth.sql`](../db/migrations/0002_auth.sql). Die Spaltennamen stehen in camelCase und brauchen
in SQL doppelte Anführungszeichen.

| Tabelle | Inhalt |
| --- | --- |
| `users` | Konto: E-Mail, Bestätigungsstatus, Anzeigename, `is_admin` |
| `sessions` | Aktive Sitzungen mit Token, Ablauf, IP-Adresse und User-Agent |
| `accounts` | Zugangsverfahren; für E-Mail/Passwort steht hier der scrypt-Hash |
| `verifications` | Kurzlebige Token für Bestätigung, Reset und E-Mail-Wechsel |

`is_admin` ist ein Zusatzfeld auf `users`, deklariert als `input: false` — better-auth verwirft es
aus jedem Request-Payload. Eine eigene `profiles`-Tabelle wie unter Supabase gibt es nicht mehr.

### Fachtabellen

Definiert in [`0003_app_tables.sql`](../db/migrations/0003_app_tables.sql).

**`verified_plates`** — ein beanspruchtes Kennzeichen.

| Spalte | Bedeutung |
| --- | --- |
| `user_id` | Halter, `ON DELETE CASCADE` |
| `plate_number` | kanonisch (`KA-AB-1234`, per CHECK erzwungen). Eindeutig ist nur der freigegebene Claim (`verified_plates_one_approved`, `0011`); offene Claims mehrerer Nutzer dürfen nebeneinander stehen, derselbe Nutzer hat je Kennzeichen höchstens einen offenen (`verified_plates_one_open_per_user`) |
| `is_verified` | Erst wenn `true`, sind Nachrichten lesbar. Per CHECK an `verification_status = 'approved'` gekoppelt (`0011`) |
| `verification_status` | `pending`, `approved`, `rejected`, `expired` (ohne Foto nach 7 Tagen, `prune-claims.mjs`) oder `superseded` (durch einen neuen Halter abgelöst), per CHECK erzwungen |
| `verification_code` | Code im Format `XX-XXXX`, den der Halter aufs Foto legt. Projektweit eindeutig (`0006`) |
| `proof_image_url` | Objektpfad im Volume, nie eine öffentliche URL |

Der Bestätigungscode ist das einzige Geheimnis, das einen Anspruch an das Foto hinter der
Windschutzscheibe bindet. [`verificationCode.ts`](../src/lib/utils/verificationCode.ts) erzeugt ihn
deshalb mit `crypto.randomInt` statt `Math.random`, aus einem Alphabet ohne die verwechselbaren
Zeichen `0/O` und `1/I` — der Code wird von Hand geschrieben und vom Foto abgelesen. Kollidiert ein
Code mit dem Unique-Constraint, würfelt `claimPlate` bis zu fünfmal neu.

`paused_until` (`0012`) pausiert die Benachrichtigungen für ein Kennzeichen. Gesetzt wird es nur
über `app.set_plate_pause()`, nie per UPDATE (siehe §5).

**`messages`** — eine anonyme Nachricht. Ein CHECK begrenzt den Text auf 1 bis 500 Zeichen und
spiegelt damit die Validierung der Server Action auf Datenbankebene. `hidden_at` (`0012`) setzt der
Empfänger beim Ausblenden oder Melden; der Inhalt bleibt bis zur Löschfrist
(`MESSAGE_RETENTION_DAYS`, Pflicht) erhalten, damit eine Meldung prüfbar bleibt.

Seit `0013` trägt eine Nachricht einen Typ aus
[`catalog.json`](../src/lib/messages/catalog.json), seit `0015` mehrere: `message_types text[]`,
per `messages_types_check` auf eine nicht leere Teilmenge des Katalogs begrenzt (ein Unit-Test
gleicht Liste und Katalog ab). Der Katalog gliedert die Gründe in Kategorien; eine Nachricht mit
mehreren Gründen bleibt eine Zeile, also eine Mail und ein Zähler in beiden Rate-Limits. Dazu
kommt `read_at` (gesetzt, sobald der Empfänger sie im Dashboard sieht).
`message_text` ist nur noch für Altbestand gefüllt; anonyme Absender schreiben keinen Freitext.
`messages_has_content` verlangt Typ oder Text.

**`notification_settings`** (`0013`) — je Nutzer E-Mail an/aus und Ruhezeiten (volle Stunden,
Europe/Berlin). Ohne Zeile gelten die Standards (an, keine Ruhezeit).

**`notification_outbox`** (`0013`) — eine Zeile je fälliger Benachrichtigung: Kennzeichen, Gründe (`message_types`, seit `0015`),
Versuche, nächster Versuch, `sent_at`. RLS an, keine Policy, kein Grant für die App-Rolle; nur der
Trigger und der Notifier (als Owner) kommen heran. `prune-outbox.mjs` löscht erledigte Einträge
nach 30 Tagen.

### Organisationen (`0014`)

PlateDrop für Privatgelände: ein Betreiber hat Standorte, Mitglieder gehören zu Standorten.

| Tabelle | Inhalt |
| --- | --- |
| `organizations` | Name, `slug` (URL der Verwaltung), `show_sender`, `allow_free_text`. Angelegt und gelöscht nur per Skript. |
| `org_sites` | Standort mit `token` (128 Bit base64url, `src/lib/tags/token.ts`) für den QR-Code, `disabled_at`. `UNIQUE (id, org_id)` ist Ziel des zusammengesetzten Fremdschlüssels aus `messages`. |
| `org_admins` | wer eine Organisation verwaltet; vergeben per `scripts/create-org.mjs`. |
| `site_members` | Mitgliedschaft je Standort, `pending` bis zur Bestätigung durch einen Org-Admin. |
| `org_plate_allowlist` | Fuhrpark- oder Parkausweisliste: ein Claim auf ein gelistetes Kennzeichen gilt sofort (Trigger `app.approve_allowlisted_claim`). |

`verified_plates.org_id` ordnet ein Kennzeichen einer Organisation zu (`NULL` = öffentlich). Die
Unique-Indizes aus `0011` gelten jetzt je Bereich (`NULLS NOT DISTINCT`): dieselbe Nummer darf
öffentlich und in einer Organisation je einen freigegebenen Halter haben. Org-Kennzeichen brauchen
weder Foto noch Bestätigungscode.

`messages` trägt `org_id`, `site_id` (beide gesetzt oder beide `NULL`, Fremdschlüssel
`(site_id, org_id) → org_sites (id, org_id)`) und `sender_id` (angemeldeter Absender über einen
Standort). Die App-Rolle darf `sender_id` nicht lesen (spaltenscharfes `SELECT`); den Namen gibt
`app.message_sender_name()` nur heraus, wenn die Organisation Absender zeigt.

**`message_reports`** (`0012`) — Meldungen von Empfängern an den Betreiber (Melde- und
Abhilfeverfahren nach DSA). Eine Meldung je Nachricht und Melder; Grund aus einer festen Liste
(`src/lib/messages/reportReasons.ts`). Fällt mit der Nachricht per Kaskade weg.

**`message_throttle`** — das rollierende Fenster je Absender. Enthält nur den gesalzenen Hash, nie
eine IP-Adresse.

---

## 5. Sicherheitsmodell

Das Kernversprechen wird auf **zwei voneinander unabhängigen Ebenen** durchgesetzt. Für ein Leck
müssten beide gleichzeitig versagen.

### Ebene 1: Row Level Security

Unter Supabase setzte PostgREST die Policies durch. Ohne PostgREST verbindet sich die Anwendung mit
genau einer Rolle — RLS wäre wirkungslos, wenn diese Rolle zu viel dürfte. Drei Dinge verhindern das:

1. **Die App-Rolle ist schwach.** `platedrop_app` besitzt keine Tabelle, hat kein `BYPASSRLS`, ist
   kein Superuser und bekommt nur die nötigen Grants. Nur unter diesen Bedingungen greifen Policies
   überhaupt gegenüber der Anwendung.
2. **Die Identität kommt pro Transaktion.** `withUser()` in
   [`context.ts`](../src/lib/db/context.ts) öffnet eine Transaktion und setzt die Nutzer-ID als
   Session-Variable. Die Policies lesen sie über `app.current_user_id()`.
3. **Die Variable ist transaktionslokal.** `set_config(..., true)` bindet den Wert an die
   Transaktion. Mit COMMIT oder ROLLBACK verschwindet er und kann nicht an die nächste Anfrage
   durchsickern, die dieselbe Verbindung aus dem Pool erhält.

Punkt 3 ist der subtilste. Ein Integrationstest greift deshalb bewusst **am Kontext vorbei** direkt
auf den Pool zu und prüft, dass dort nichts zurückbleibt — eine Prüfung über `withAnon` würde ein
Durchsickern verdecken, weil sie die Variable selbst neu setzt.

### Die Policies im Einzelnen

Grundstock aus [`0004_policies.sql`](../db/migrations/0004_policies.sql); `0009`, `0011` und `0012`
ändern und ergänzen (jeweils vermerkt).

**`verified_plates`**

| Policy | Wirkung |
| --- | --- |
| `verified_plates_select_own` | Ein Nutzer sieht nur Zeilen mit seiner eigenen `user_id`. Anonyme sehen nichts. |
| `verified_plates_select_admin` | Admins sehen alle Zeilen — Grundlage der Freigabe-Ansicht. |
| `verified_plates_insert_own` | Anlegen nur auf eigenen Namen **und** nur mit `is_verified = false` und Status `pending`. Ohne die letzten beiden Bedingungen könnte sich jemand beim Anlegen selbst freischalten. |
| `verified_plates_update_proof_only` | Ändern nur an eigenen Zeilen, und das Ergebnis muss weiterhin unverifiziert sein mit Status `pending` oder `rejected`. Praktisch bleibt damit nur das Nachreichen des Fotos. Das gilt auch nach einer Ablehnung: Der Halter kann ein neues Foto nachreichen, wodurch der Status auf `pending` zurückspringt und das Kennzeichen wieder beim Admin erscheint. |
| `verified_plates_update_admin` | Admins dürfen freigeben und ablehnen. |
| `verified_plates_delete_own` | Ein Nutzer darf eigene Kennzeichen entfernen (Dashboard, `removePlate`). |

Seit `0011` darf `platedrop_app` auf `verified_plates` nur noch `proof_image_url`,
`verification_status` und `is_verified` ändern. `plate_number` und `user_id` sind für jede
Policy unerreichbar; vorher hätte ein Halter sein offenes Kennzeichen per UPDATE umschreiben können.

**`messages`**

| Policy | Wirkung |
| --- | --- |
| `messages_insert_public` | Jede Person darf schreiben, ohne Konto, ohne Login – der Kern der App. Seit `0013` nur ohne Freitext (`message_text IS NULL`). Der Grant erlaubt nur `INSERT (plate_number, message_types, message_text)` (Spalte seit `0015` umbenannt, der Grant hängt an der Spalte); Zeitpunkt, `hidden_at` und `read_at` setzt die Datenbank, sonst ließe sich das Stundenlimit je Kennzeichen mit einem rückdatierten `created_at` umgehen. |
| `messages_select_if_verified_owner` | Lesen nur, wenn `app.can_read_message(plate_number, created_at)` gilt: eine Zeile in `verified_plates` gehört dem Anfragenden, lautet auf dasselbe Kennzeichen, trägt `is_verified = true`, **und** die Nachricht ist frühestens 30 Tage vor dem Anspruch eingegangen (`app.message_read_since(vp.created_at)`, Migration 0009). Kennzeichen werden neu vergeben; ein neuer Halter soll nicht lesen, was an den Vorbesitzer ging. Die Bedingung steht seit `0012` an genau einer Stelle (die Funktion); `listMessagesForUser` und `exportUserData` filtern zusätzlich mit derselben Grenze. |
| `messages_update_hide_own` | Ändern nur durch den Empfänger (dieselbe Funktion). Der Grant erlaubt ausschließlich `UPDATE (hidden_at, read_at)`; Text, Typ, Kennzeichen und Zeitpunkt bleiben unveränderlich. |
| `messages_select_reported_admin` | Ein Admin liest eine Nachricht nur, wenn sie gemeldet wurde. Alle übrigen bleiben auch für ihn unsichtbar. |
| `messages_delete_reported_admin` | Löschen nur durch einen Admin und nur gemeldete Nachrichten. Empfänger und Absender können nicht löschen. |

**`message_reports`**

| Policy | Wirkung |
| --- | --- |
| `message_reports_insert_recipient` | Melden nur auf eigenen Namen und nur Nachrichten, die der Melder lesen darf. |
| `message_reports_select_own` / `_select_admin` | Der Melder sieht seine Meldungen, ein Admin alle. |
| `message_reports_update_admin` | Nur ein Admin schließt eine Meldung (`UPDATE (resolved_at)`). |

**Pausieren ohne UPDATE-Recht.** `paused_until` setzt die `SECURITY DEFINER`-Funktion
`app.set_plate_pause(plate, until)` nur an der eigenen Zeile. Eine UPDATE-Policy für freigegebene
Kennzeichen wäre gefährlich: Sie gilt für die ganze Zeile, und der Halter könnte damit auch
`proof_image_url` auf ein fremdes Beweisfoto setzen und es über `canReadProof` abrufen.

### Mandantentrennung (`0014`)

Die Lesebedingung bleibt an einer Stelle: `app.can_read_message(plate, created_at, org_id, site_id)`
verlangt zusätzlich zum Bisherigen `vp.org_id IS NOT DISTINCT FROM m.org_id` – eine öffentliche
Nachricht erreicht nie das Org-Kennzeichen mit derselben Nummer und umgekehrt – und bei einer
Standort-Nachricht eine **aktive** Mitgliedschaft des Halters an genau diesem Standort. Dieselbe
Regel nutzen der Outbox-Trigger und in `queries.ts` das Fragment `RECIPIENT_MATCH`.

| Regel | Umsetzung |
| --- | --- |
| Org-Admins verwalten, lesen aber keine Nachrichten | keine SELECT-Policy auf `messages` für sie; Statistik nur über `app.org_weekly_stats()` (Zahlen je Woche und Standort) |
| Org-Admins nur der eigenen Organisation | Helfer `app.is_org_admin(org)`, `app.site_org(site)` (`SECURITY DEFINER`); Policies auf allen Org-Tabellen und `verified_plates_select_org_admin` / `_update_org_admin` |
| Beitritt nur beantragen | `site_members_request_own`: nur eigener Eintrag, nur `pending`, nur aktive Standorte; bestätigen darf nur der Org-Admin |
| Org-Kennzeichen nur für Mitglieder | `verified_plates_insert_own` verlangt bei `org_id` `app.is_org_member()` |
| Absender nur sich selbst | `messages_insert_public`: `sender_id IS NULL OR sender_id = app.current_user_id()`, Standort aktiv |
| Freitext nur für Mitglieder, wenn erlaubt | `message_text` nur mit `sender_id`, Standort und `app.may_send_free_text(site)` |
| Offboarding wirkt sofort | Lesen hängt an der aktiven Mitgliedschaft; Trigger `app.expire_plates_without_membership` setzt Org-Kennzeichen auf `expired`, sobald keine aktive Mitgliedschaft in der Organisation bleibt |
| Öffentliches Formular ohne Tabellenzugriff | `app.site_by_token(token)` löst genau ein Token auf |

Das Stundenlimit je Kennzeichen zählt jetzt je Bereich, damit Spam an ein öffentliches Kennzeichen
nicht den Firmenparkplatz mit derselben Nummer blockiert.

### Warum die Auth-Tabellen ohne RLS laufen

Auf `users`, `sessions`, `accounts` und `verifications` ist RLS **nicht** aktiviert. Das ist Absicht:
better-auth muss Nutzer anlegen und Sitzungen prüfen, bevor überhaupt ein Nutzerkontext existiert —
bei der Registrierung und bei jedem Login gibt es noch keine `app.user_id`. Diese Tabellen erreicht
ausschließlich die Auth-Bibliothek; die Anwendung fasst sie nie direkt an.

Damit ein künftiger Query-Fehler die fehlende RLS nicht zum Selbst-Hochstufen nutzen kann, darf die
App-Rolle auf `users` seit [`0007_users_column_grants.sql`](../db/migrations/0007_users_column_grants.sql)
nur noch die Spalten ändern, die better-auth tatsächlich schreibt (`name`, `email`,
`"emailVerified"`, `image`, `"updatedAt"`). Ein `UPDATE users SET is_admin = true` scheitert als
`platedrop_app` am Grant; das Flag setzt nur [`set-admin.mjs`](../scripts/set-admin.mjs) als Owner.

`app.is_admin()` liest `users` als `SECURITY DEFINER`. So können die Policies das Admin-Flag prüfen,
ohne der App-Rolle dafür eigene Leserechte auf die Nutzertabelle zu geben.

### Ebene 2: Anwendungsschicht

Jede Funktion in [`queries.ts`](../src/lib/db/queries.ts) filtert **zusätzlich** explizit nach
`user_id`, obwohl die Policy das bereits täte. Die Admin-Abfragen — `listPendingVerifications`,
`setPlateVerification` und der Admin-Zweig von `canReadProof` — tragen stattdessen
`app.is_admin()` im SQL. Admin-Server-Actions prüfen `isAdmin` aus der Session, bevor sie die
Datenbank überhaupt fragen. Geschützte Seiten rufen `requireUser()` oder `requireAdmin()` auf.

Ein vergessener Filter allein führt damit zu keinem Leck, eine fehlerhafte Policy allein ebenso
wenig.

### Beweisfotos

Die Dateien liegen im Volume `proofs` unter `<nutzer-id>/<kennzeichen-id>-<zeitstempel>.<endung>`.

- **Der Pfad wird vor jedem Dateizugriff gegen ein striktes Muster geprüft** — zwei Segmente, UUID
  als Präfix, keine Punkte im Dateinamen außer der Endung. Ein `..` kommt dadurch gar nicht erst
  durch. Ein zweiter Test vergleicht zusätzlich den aufgelösten Pfad mit dem Wurzelverzeichnis.
- **Die Endung stammt aus den ersten Bytes der Datei**, nie aus dem übermittelten Dateinamen und
  nicht aus dem Content-Type — beide kommen vom Client und sind frei wählbar. `sniffImageType`
  erkennt JPEG, PNG, WebP und HEIC an ihrer Signatur; alles andere wird abgewiesen. SVG ist nicht
  erlaubt, weil es Skripte enthalten kann.
- **Erst die Eigentümerschaft, dann die Datei.** `uploadProof` prüft mit `plateBelongsToUser`, ob
  das Kennzeichen dem Aufrufer gehört, bevor irgendetwas ins Volume geschrieben wird. Nach dem
  erfolgreichen Eintrag wird das ersetzte Foto entfernt; scheitert der Eintrag, das neue.
  `prune-proofs.mjs` lässt Dateien jünger als eine Stunde liegen, damit es keinen Upload zwischen
  Schreiben und Commit für verwaist hält.
- **Autorisiert wird bei jedem Abruf.** Das ersetzt die früheren Signed URLs von Supabase: Statt
  einen Link zehn Minuten lang gültig zu halten, prüft der Route Handler jedes Mal neu. Wird ein
  Kennzeichen abgelehnt oder gelöscht, endet der Zugriff sofort.
- Ein unberechtigter Abruf liefert **404, nicht 403** — die Antwort verrät damit nicht, ob der Pfad
  existiert.

### Sitzungs-Cookies

[`server.ts`](../src/lib/auth/server.ts) setzt die Cookie-Attribute explizit, statt sich auf die
Voreinstellungen zu verlassen: `useSecureCookies` (samt `__Secure-`-Präfix), sobald
`BETTER_AUTH_URL` mit `https://` beginnt; `httpOnly`; `sameSite: "lax"`. **Nicht `strict`**, weil die
Links aus Bestätigungs- und Reset-Mails Top-Level-Navigationen von fremder Herkunft sind — mit
`strict` käme die Sitzung dort nicht mit. `trustedOrigins` ist auf den Origin der `BETTER_AUTH_URL`
festgelegt.

Ein **Passwort-Reset beendet alle Sitzungen** des Kontos (`revokeSessionsOnPasswordReset`). Wer
sein Passwort zurücksetzt, tut das oft wegen eines Verdachts; eine übernommene Sitzung soll den
Reset nicht überleben.

**`/api/auth/delete-user` ist über HTTP gesperrt** (`disabledPaths`). better-auth löscht dort bei
einer frischen Sitzung auch ohne Passwort. Gelöscht wird deshalb nur über die Server Action
`deleteAccount`, die das Passwort an `auth.api.deleteUser` weiterreicht — die Sperre gilt nur für
den HTTP-Router, nicht für den serverseitigen Aufruf.

### HTTP-Security-Header

[`next.config.ts`](../next.config.ts) setzt app-weit eine Content-Security-Policy sowie
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
`Permissions-Policy` (Kamera, Mikrofon, Standort aus) und in Produktion HSTS. Der Header
`X-Powered-By` ist abgeschaltet. Caddy setzt HSTS zusätzlich am Rand und entfernt den
`Server`-Header.

Die CSP kommt **ohne Nonce** aus: Die App hat keine Middleware-Schicht, in der pro Anfrage ein Nonce
entstehen könnte. Für Skripte und Styles bleibt deshalb `'unsafe-inline'` nötig (Hydration,
`next/font`), externe Quellen sind trotzdem vollständig gesperrt, ebenso Einbettung in fremde Frames
(`frame-ancestors 'none'`).

### Konfiguration: lieber nicht starten als still ungeschützt

Mehrere Zusagen hängen an Umgebungsvariablen: der gesalzene IP-Hash an `RATE_LIMIT_SALT`, secure
Cookies und Origin-Prüfung an `BETTER_AUTH_URL`, alle Token an `BETTER_AUTH_SECRET`. Sie werden über
`requireEnv` aus [`env.ts`](../src/lib/env.ts) gelesen, das bei fehlendem oder leerem Wert sofort
abbricht. Ein stiller Rückfall auf einen Leerstring ergäbe einen Dienst, der so aussieht, als würde
er schützen. `docker-compose.yml` erzwingt dieselben Variablen zusätzlich mit `${…:?}`.

---

## 6. Rate-Limiting

Zwei unabhängige Ebenen, beide in [`0005_rate_limit.sql`](../db/migrations/0005_rate_limit.sql), und
beide ohne Klartext-IP.

| Ebene | Grenze | Mechanismus |
| --- | --- | --- |
| Je Absender | 10 Nachrichten pro Minute | Funktion `check_message_rate`, pflegt atomar ein rollierendes Fenster in `message_throttle` |
| Je Kennzeichen | 20 Nachrichten pro Stunde | Trigger `enforce_message_rate_limit` vor jedem INSERT |

**Warum zwei.** Das Absenderlimit bremst Massenversand von einer Stelle aus. Es lässt sich aber über
wechselnde IP-Adressen umgehen — deshalb der Deckel je Kennzeichen als Auffanglinie gegen gezieltes
Fluten einer einzelnen Person.

**Warum keine IP gespeichert wird.** Die Server Action bildet in
[`rateLimit.ts`](../src/lib/utils/rateLimit.ts) einen SHA-256-Hash aus IP, einem geheimen Salt und
dem aktuellen Datum. Nur dieser Hash erreicht die Datenbank. Die tägliche Rotation begrenzt, wie
lange sich Anfragen überhaupt korrelieren lassen. Lässt sich keine IP bestimmen, wird die Anfrage
durchgelassen — der Deckel je Kennzeichen greift dann als Auffanglinie.

**Welche IP gezählt wird.** Jeder Proxy hängt die IP seines Gegenübers hinten an `X-Forwarded-For`
an; was davor steht, kann der Client frei erfinden. `getClientIp` liest deshalb den Eintrag an
Position `länge − TRUSTED_PROXY_HOPS` (Standard 1 = der Caddy aus Compose), nie den ersten.
`TRUSTED_PROXY_HOPS=0` schaltet das Vertrauen in den Header ganz ab. Steht der Wert falsch — etwa 1
ohne vorgeschalteten Proxy —, landet entweder jede Anfrage im selben Fenster oder das Absenderlimit
lässt sich per gefälschtem Header umgehen.

Beide Funktionen sind `SECURITY DEFINER` mit festem `search_path`, und `message_throttle` hat weder
Policy noch Grant: An die Tabelle kommt nur die Funktion selbst heran.

---

## 7. Abläufe

### Anonyme Nachricht senden

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as dropMessage
    participant Q as queries.ts
    participant DB as PostgreSQL

    B->>A: Kennzeichen + Nachrichtentyp
    A->>A: parsePlate()
    alt ungueltig oder mehrdeutig
        A-->>B: Hinweis, z. B. Ortskuerzel abtrennen
    else kanonisch, z. B. KA-AB-1234
        A->>A: Typ gegen den Katalog pruefen (kein Freitext)
        A->>A: IP salzen und hashen
        A->>Q: checkMessageRate(hash)
        Q->>DB: check_message_rate()
        DB-->>Q: erlaubt / abgelehnt
        alt Absenderlimit erreicht
            A-->>B: Zu viele Anfragen
        else erlaubt
            A->>Q: insertMessage(kanonische Form)
            Q->>DB: INSERT als anonyme Transaktion
            DB->>DB: CHECK prueft Format, Trigger prueft Kennzeichenlimit
            alt Kennzeichenlimit erreicht
                DB-->>Q: check_violation
                A-->>B: Zu viele Anfragen
            else gespeichert
                DB->>DB: AFTER-INSERT-Trigger legt Outbox-Zeile an (nur fuer freigegebene Halter)
                A-->>B: Erfolg
            end
        end
    end
```

Die Antwort ist für registrierte und unregistrierte Kennzeichen gleich schnell: Der Trigger legt nur
eine Zeile an, verschickt wird außerhalb des Requests.

### Benachrichtigung verschicken

```mermaid
sequenceDiagram
    autonumber
    participant N as notifier
    participant DB as PostgreSQL
    participant S as SMTP

    loop alle NOTIFIER_POLL_MS (5 s)
        N->>DB: faellige Outbox-Zeilen, FOR UPDATE SKIP LOCKED, max. 20
        alt E-Mail inzwischen abgeschaltet
            N->>DB: als erledigt markieren
        else Ruhezeit und kein Grund dringlich
            N->>DB: next_attempt_at = Ende der Ruhezeit
        else senden
            N->>S: Mail mit allen Gründen und Kennzeichen, Link zum Dashboard
            alt zugestellt
                N->>DB: sent_at = now()
            else Fehler
                N->>DB: attempts + 1, Backoff 30 s bis 1 h, nach 10 Versuchen aufgegeben
            end
        end
    end
```

Der Trigger `app.enqueue_notifications()` legt eine Zeile nur an, wenn ein freigegebener Halter
existiert, das Kennzeichen nicht pausiert ist, der Halter E-Mails nicht abgeschaltet hat und für
denselben Halter und dasselbe Kennzeichen in den letzten 15 Minuten keine Zeile entstanden ist,
die schon alle Gründe der neuen Nachricht enthält (Bündeln, `@>`); ein neuer Grund löst also
immer eine Mail aus. Enthält eine Nachricht einen dringlichen Grund (`urgent` im Katalog),
ignoriert sie die Ruhezeiten.

### Kennzeichen verifizieren

```mermaid
sequenceDiagram
    autonumber
    participant H as Halter
    participant App
    participant DB as PostgreSQL
    participant Ad as Admin

    H->>App: Kennzeichen beanspruchen
    App->>DB: INSERT unverifiziert, Status pending
    DB-->>App: Bestaetigungscode XX-XXXX
    App-->>H: Code anzeigen
    Note over H: Code auf Zettel schreiben,<br/>hinter die Scheibe legen,<br/>mit Kennzeichen fotografieren
    H->>App: Foto hochladen
    Note over App: Next nimmt Server-Action-Bodies bis 6 MB an<br/>(experimental.serverActions.bodySizeLimit)
    App->>App: Groesse pruefen (max. 5 MB)
    App->>DB: plateBelongsToUser()
    DB-->>App: eigene Zeile oder nichts
    App->>App: Byte-Signatur pruefen, Endung ableiten
    App->>App: Datei ins Volume schreiben
    App->>DB: Pfad eintragen, Status zurueck auf pending
    App->>App: ersetztes Foto loeschen
    Ad->>App: /admin oeffnen
    App->>DB: offene Verifizierungen laden
    App-->>Ad: Foto, Kennzeichen, Code
    Ad->>App: freigeben
    App->>DB: is_verified = true
    Note over H,DB: Erst jetzt greift<br/>messages_select_if_verified_owner
```

**Konkurrierende Claims (`0011`).** Mehrere Nutzer dürfen dasselbe Kennzeichen gleichzeitig
beanspruchen; ein Nutzer hat höchstens drei offene Claims. Die Antwort auf einen Claim verrät damit
nicht mehr, ob das Kennzeichen schon registriert ist. Bei der Freigabe löst `setPlateVerification`
in einer Transaktion auf: ein bisher freigegebener Halter wird `superseded` (zuerst, sonst greift
der Unique-Index) und bekommt eine Mail, andere offene Claims werden `rejected`. Der Admin sieht an
der Karte, ob es schon einen freigegebenen Halter gibt. Über die CHECK-Kopplung verliert der
abgelöste Halter seinen Lesezugriff sofort; der neue liest ab 30 Tage vor seinem eigenen Anspruch.

Der Halter kann jedes eigene Kennzeichen im Dashboard entfernen (`removePlate` →
`deletePlate`, Policy `verified_plates_delete_own`), etwa nach einem Tippfehler oder einem
Fahrzeugverkauf. Das Beweisfoto wird dabei gelöscht; danach liest er keine Nachrichten mehr an
dieses Kennzeichen.

### Beweisfoto abrufen

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant R as /api/proofs
    participant S as session.ts
    participant Q as canReadProof
    participant DB as PostgreSQL
    participant FS as Volume

    B->>R: GET /api/proofs/<pfad>
    R->>S: Sitzung aus Cookie
    alt nicht angemeldet
        R-->>B: 401
    else angemeldet
        R->>Q: canReadProof(nutzer, pfad)
        Q->>DB: SELECT im Nutzerkontext
        Note over DB: Policies entscheiden:<br/>Halter sieht eigene Zeile,<br/>Admin sieht jede
        DB-->>Q: Zeile oder nichts
        alt nichts gefunden
            R-->>B: 404
        else berechtigt
            R->>FS: Pfad pruefen, Datei lesen
            FS-->>R: Bytes
            R-->>B: 200, Cache-Control private no-store
        end
    end
```

### Registrieren und bestätigen

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as signUp
    participant BA as better-auth
    participant DB as PostgreSQL
    participant M as SMTP

    B->>A: E-Mail + Passwort
    A->>BA: signUpEmail()
    BA->>DB: users + accounts anlegen
    Note over DB: is_admin = false,<br/>per input:false nicht setzbar
    BA->>DB: Verifizierungstoken ablegen
    BA->>M: Bestaetigungsmail
    A-->>B: Hinweis auf die E-Mail
    B->>BA: Link aus der Mail
    BA->>DB: Token pruefen, emailVerified = true
    Note over B,DB: Erst danach ist ein Login moeglich
```

### Nachricht ausblenden und melden

Unter jeder Nachricht im Dashboard stehen „Ausblenden“ und „Melden“. Ausblenden setzt `hidden_at`
(`hideMessage`); die Nachricht verschwindet aus `listMessagesForUser`, bleibt aber bis zur Löschfrist
gespeichert. Das Dashboard zeigt höchstens die neuesten 200 Nachrichten (`MESSAGE_LIST_LIMIT`), der
Datenexport alle. Melden (`reportMessage`) blendet aus und legt in derselben Transaktion eine Zeile in
`message_reports` an. Der Admin sieht offene Meldungen samt Text unter `/admin` und entscheidet:
„Nachricht löschen“ (`deleteReportedMessage`, protokolliert ohne Inhalt per `logger.info`) oder
„Behalten“ (`resolveReport`). Beide Wege prüfen die Admin-Rolle in der Server Action, im SQL
(`app.is_admin()`) und über die Policies.

### Gelände: Beitritt, Freigabe, Nachricht

1. Der Betreiber legt Organisation, ersten Standort und Org-Admin per `scripts/create-org.mjs` an;
   der Org-Admin druckt unter `/o/<slug>/admin` den Aushang.
2. Wer den Code scannt, landet auf `/s/<token>`. Angemeldete Nutzer beantragen dort den Beitritt
   (`joinSite`, Status `pending`); ohne Anmeldung führt der Link über `/login?next=/s/<token>`
   zurück (`safeNextPath` lässt nur Standort-Pfade zu).
3. Der Org-Admin bestätigt; das Mitglied beansprucht im Dashboard sein Kennzeichen für die
   Organisation (`claimOrgPlate`). Steht es auf der Fuhrparkliste, gilt es sofort, sonst gibt der
   Org-Admin frei (`setPlateVerification`, Konkurrenz nur im selben Bereich).
4. Eine Nachricht über `/s/<token>` (`dropSiteMessage`, gleiche Rate-Limits wie `/`) erreicht nur
   aktive Mitglieder dieses Standorts; der Outbox-Trigger benachrichtigt nach derselben Regel.
5. Entfernt der Org-Admin ein Mitglied oder tritt es aus, endet der Lesezugriff sofort, und seine
   Kennzeichen in der Organisation verfallen.
6. Zum Vertragsende exportiert und löscht `scripts/delete-org.mjs` alle Daten der Organisation.

### Datenexport und Kontolöschung

Beides steht jeder angemeldeten Person unter `/dashboard/settings` zur Verfügung (Art. 15, 17 und 20
DSGVO).

**Export.** Die Server Action `exportMyData` liest über `exportUserData` im Nutzerkontext die eigenen
Kennzeichen und die Nachrichten an die eigenen **verifizierten** Kennzeichen — im selben
Lesefenster wie das Dashboard, also ab 30 Tage vor dem jeweiligen Anspruch —, ergänzt die
Kontodaten aus der Session und gibt alles als JSON zurück; der Browser bietet es als Download an.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as deleteAccount
    participant BA as better-auth
    participant FS as Volume
    participant DB as PostgreSQL

    B->>A: Passwort zur Bestaetigung
    A->>BA: deleteUser(password)
    BA->>BA: Passwort pruefen
    BA->>FS: beforeDelete: deleteAllProofsForUser()
    BA->>DB: DELETE FROM users
    Note over DB: Kaskade: sessions, accounts,<br/>verified_plates
    A-->>B: Weiterleitung auf /
```

Nachrichten bleiben bei der Löschung bestehen: Sie hängen nur am Kennzeichen, nicht am Konto, und
tragen keine Spur ihres Absenders. Wie Admins mit Löschanträgen umgehen, die auch diese Nachrichten
betreffen, steht in der [Admin-Anleitung, B8](admin.md#b8-datenschutz-auskunft-und-löschung).

---

## 8. Migrationen

Das Schema besteht aus nummerierten SQL-Dateien in [`db/migrations/`](../db/migrations/), angewandt
von [`scripts/migrate.mjs`](../scripts/migrate.mjs).

| Datei | Inhalt |
| --- | --- |
| `0001_roles_and_schema.sql` | Schema `app`, Funktion `app.current_user_id()`, Rechte der App-Rolle |
| `0002_auth.sql` | Tabellen von better-auth, erzeugt aus der Konfiguration |
| `0003_app_tables.sql` | `verified_plates`, `messages`, `message_throttle` |
| `0004_policies.sql` | RLS-Policies und Grants — das Sicherheitsmodell |
| `0005_rate_limit.sql` | Trigger und Funktion für beide Limits |
| `0006_verification_code_unique.sql` | `UNIQUE (verification_code)`; setzt etwaige Doppel-Codes aus der Zeit vor dem CSPRNG auf NULL |
| `0007_users_column_grants.sql` | Spaltenscharfes `UPDATE` auf `users` für die App-Rolle, ohne `is_admin` |
| `0008_plate_format.sql` | Kanonisches Kennzeichenformat: wandelt eindeutige Altzeilen um, entzieht mehrdeutigen die Freigabe, `CHECK` auf beiden Tabellen (`NOT VALID`) |
| `0009_message_read_window.sql` | `app.message_read_since()` und die Lese-Policy mit 30-Tage-Fenster |
| `0010_auth_account_issuer.sql` | Entfernt `accounts.issuer` samt Unique-Index; better-auth schreibt die Spalte ab 1.7.3 nicht mehr |
| `0011_claim_competition.sql` | Nur der freigegebene Claim ist eindeutig, Status `expired`/`superseded`, `is_verified` an den Status gekoppelt, spaltenscharfes `UPDATE` auf `verified_plates` |
| `0012_receiver_controls.sql` | `app.can_read_message()`, Ausblenden (`hidden_at`), `message_reports`, Admin liest/löscht nur Gemeldetes, `paused_until` mit `app.set_plate_pause()` |
| `0013_message_types_and_notifications.sql` | `message_type` mit Katalog-CHECK, kein anonymer Freitext, spaltenscharfes INSERT, `read_at`, `notification_settings`, `notification_outbox` mit Trigger, `app.outbox_lag_seconds()` |
| `0014_organizations.sql` | Organisationen, Standorte, Org-Admins, Mitgliedschaften, Fuhrparkliste; `org_id`/`site_id`/`sender_id`, Lesebedingung mit Bereich, Mandanten-Policies, Offboarding- und Fuhrparklisten-Trigger, Statistik, `users.name` geleert |
| `0015_message_type_list.sql` | mehrere Gründe je Nachricht: `message_types text[]` statt `message_type` (Bestand umgewandelt), `messages_types_check`, dieselbe Umstellung in `notification_outbox`, Bündeln nur, wenn alle Gründe schon gemeldet sind |

Der Runner verbindet sich als Owner, stellt zuerst die Rolle `platedrop_app` sicher und spielt dann
jede noch nicht vermerkte Datei **in einer eigenen Transaktion** ein. Was gelaufen ist, steht in
`schema_migrations`.

**Angewandte Dateien werden nie geändert.** Der Runner überspringt sie anhand des Dateinamens; eine
nachträgliche Änderung käme auf bestehenden Installationen nie an. Schemaänderungen kommen immer als
neue, höher nummerierte Datei.

Bei einem better-auth-Upgrade erzeugt
[`scripts/generate-auth-schema.mjs`](../scripts/generate-auth-schema.mjs) das erwartete Auth-Schema —
gegen eine leere Datenbank, sonst enthält der Plan nur die Differenz zum Ist-Zustand. Weicht es von
`0002` plus Folgemigrationen ab, kommt die Änderung als neue Migration (Beispiel: `0010`).

---

## 9. Teststrategie

Drei Ebenen mit unterschiedlichem Zuschnitt, dazu die CI.

| Ebene | Befehl | Deckt ab |
| --- | --- | --- |
| Unit | `pnpm test` | Kennzeichenlogik samt Erkennung mehrdeutiger Eingaben, Bestätigungscode, Claim-Formular, Ablage und Pfadprüfung der Beweisfotos samt Byte-Signatur, IP-Ermittlung und -Hashing, `requireEnv`, HTML-Escaping der Mailvorlagen. Braucht kein Docker. |
| Integration | `pnpm test:db:up && pnpm test:integration` | Policies inklusive der Gruppe „Mandantentrennung“, Data-Access-Modul (Claim-Konkurrenz, Lesefenster, Ausblenden/Melden, Organisationen, Datenexport), Outbox-Trigger und Notifier gegen Mailpit, Transaktionskontext, Migrations-Runner samt Umwandlung der Altkennzeichen durch 0008, Admin- und Org-Skripte, alle Prune-Skripte, Mailversand, die öffentliche Server Action, die better-auth-Härtung. Läuft gegen echtes Postgres und Mailpit. |
| End-to-End | `pnpm smoke` | Der vollständige Ablauf über HTTP gegen den laufenden Stack, Server Actions inklusive (Action-ID aus dem Manifest des Containers): Registrierung, Login, Beweisfoto-Upload über 1 MB, Kennzeichen entfernen, Passwort-Reset, Ablehnung, Melden und Löschen durch den Admin, Benachrichtigung per Mail, Organisation von Anlage über Beitritt und Freigabe bis zur Standort-Nachricht und zum Aushang. |
| CI | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) | Bei jedem Push auf `main`/`dev` und jedem PR: `pnpm check`, `typecheck`, Unit-Tests, `build`, die Integrationssuite gegen Service-Container, `pnpm audit --audit-level high` und ein gitleaks-Secret-Scan. Die Actions sind auf Commit-SHAs gepinnt, mit Versionskommentar. Dazu kommen CodeQL im Standard-Setup von GitHub (TypeScript und Workflows) und Dependabot, das wöchentlich Updates vorschlägt. Auf `main` geht nur ein PR mit grünen Pflicht-Checks, gemergt wird per Merge-Commit. |

Die wichtigste Datei ist [`__tests__/integration/rls.test.ts`](../__tests__/integration/rls.test.ts).
Sie prüft die Kernzusagen direkt gegen die Policies: anonym schreiben aber nicht lesen, keine fremden
Nachrichten, nichts vor der Freigabe, nichts aus der Zeit vor dem Lesefenster, nur Kennzeichen in
kanonischer Form, kein Selbst-Freischalten, kein Admin-Zugriff ohne Admin-Recht.

**Diese Tests wurden gegengeprüft, indem die jeweilige Policy absichtlich kaputt gemacht und der
Testlauf beobachtet wurde** — RLS abschalten, `app.is_admin()` auf `true` festnageln, den
Eigentümerfilter entfernen. Jede Mutation wurde erkannt. Zwei Tests fielen bei dieser Prüfung durch
und mussten ersetzt werden, weil sie das behauptete Verhalten gar nicht messen konnten.

Für Lesefenster und Formatprüfung genauso: Fehlt die Fensterbedingung nur in der Policy, wird der
RLS-Test rot, während die Query-Tests über die zweite Ebene grün bleiben. Fehlt sie auch in
`queries.ts`, werden alle drei rot. Ohne den Format-CHECK auf `messages` schlägt der Formattest fehl.

Die Gruppe „Mandantentrennung“ wurde genauso geprüft: Bereichsvergleich, Standort-Mitgliedschaft,
Absender-Prüfung, Sichtbarkeit der Organisationen, Freitext-Regel und Freitext-Einstellung einzeln
entfernt – jede Änderung macht mindestens einen Test rot.

Wer eine Policy ändert, führt diese Suite aus. Und schreibt den Test zuerst.

---

## 10. Betrieb und Beobachtbarkeit

- **Logging.** Server-Code protokolliert über [`logger.ts`](../src/lib/logger.ts) statt direkt über
  `console`. In Produktion entsteht je Eintrag eine JSON-Zeile (`level`, `time`, `message`, bei
  Fehlern `error` und `stack`), in der Entwicklung lesbarer Text. Ein externer Fehlerdienst ist
  nicht angebunden; er ließe sich hier an einer Stelle andocken.
- **Healthcheck.** `/api/health` prüft die Datenbankverbindung; der `web`-Container meldet darüber
  seinen Zustand an Docker. Zusätzlich liefert es `outboxLagSeconds`, das Alter der ältesten
  fälligen Benachrichtigung (über `app.outbox_lag_seconds()`, die Outbox selbst bleibt gesperrt).
  Ab 300 Sekunden schreibt es eine Log-Warnung; der Status bleibt `ok`, damit ein hängender
  Notifier nicht den `web`-Container neu starten lässt.
- **Datenpflege und Sicherung.** `scripts/maintenance.mjs` bündelt die Prune-Skripte (abgelaufene
  Sitzungen, verfallene Claims ohne Foto, alte Rate-Limit-Zeilen, Nachrichten nach `MESSAGE_RETENTION_DAYS`, verwaiste Fotos),
  `scripts/backup.sh` sichert Datenbank und Fotos. Beide sind für Cron gedacht; Einrichtung und
  Rhythmus stehen in der [Admin-Anleitung, B4 und B9](admin.md#b9-regelmäßige-wartung).

---

## 11. Verzeichnisstruktur

```
.github/                CI-Workflow und Dependabot
db/migrations/          Schema, Policies, Rate-Limits und Grants als nummerierte SQL-Dateien
scripts/                Migrations-Runner, Admin- und Org-Skripte, Prune-Skripte, maintenance.mjs,
                        notifier.mjs (+ lib/notify.mjs), backup.sh, Rauchtest, Auth-Schema-Generator
src/app/                Routen; jede actions.ts enthaelt die Server Actions ihres Bereichs
src/app/api/            Die drei bewussten Route Handler (auth, proofs, health)
src/components/         features/ fuer fachliche Formulare, ui/ fuer Rahmenelemente
src/lib/auth/           better-auth-Konfiguration, Session-Helfer, Passwortregel
src/lib/db/             Pool, Transaktionskontext, saemtliches SQL, Zeilentypen
src/lib/email/          Mailversand und Vorlagen
src/lib/messages/       Nachrichtenkatalog (catalog.json) und Meldegründe
src/lib/tags/           Standort-Token
src/lib/storage/        Ablage, Lesen und Loeschen der Beweisfotos
src/lib/utils/          Kennzeichenlogik, Bestaetigungscode, IP-Ermittlung und -Hashing
src/lib/env.ts          Pflicht-Umgebungsvariablen mit Fail-Fast
src/lib/logger.ts       Strukturiertes Logging
__tests__/              unit (utils, components, lib) und integration/
```

Die Dateien, die man zuerst lesen sollte:

- [`src/lib/db/context.ts`](../src/lib/db/context.ts) — hier entsteht der Nutzerkontext für RLS
- [`src/lib/db/queries.ts`](../src/lib/db/queries.ts) — sämtliches SQL der Anwendung
- [`db/migrations/0004_policies.sql`](../db/migrations/0004_policies.sql) — das Sicherheitsmodell,
  erweitert durch [`0012`](../db/migrations/0012_receiver_controls.sql) und
  [`0014`](../db/migrations/0014_organizations.sql) (Mandantentrennung)
- [`src/lib/auth/server.ts`](../src/lib/auth/server.ts) — wie Auth konfiguriert ist
