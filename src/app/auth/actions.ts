"use server";

import { APIError } from "better-auth/api";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { safeNextPath } from "@/lib/auth/nextPath";
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/passwordPolicy";
import { auth } from "@/lib/auth/server";
import { formText } from "@/lib/formData";
import { logger } from "@/lib/logger";

const UNEXPECTED_ERROR = "Ein unerwarteter Fehler ist aufgetreten.";

export async function signUp(
  _prevState: { success: boolean; error?: string } | null,
  formData: FormData,
): Promise<{ success: boolean; error?: string }> {
  const email = formText(formData, "email").trim().toLowerCase();
  const password = formText(formData, "password");

  if (!email || !password) {
    return { success: false, error: "E-Mail und Passwort erforderlich." };
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      success: false,
      error: `Passwort muss mindestens ${MIN_PASSWORD_LENGTH} Zeichen lang sein.`,
    };
  }

  try {
    // better-auth legt den Nutzer an und verschickt die Bestätigungsmail.
    // Angemeldet wird erst nach bestätigter Adresse.
    // Kein Name: er ist der Anzeigename gegenüber Organisationen (0014) und wird
    // in den Einstellungen gesetzt. Früher stand hier die E-Mail-Adresse.
    await auth.api.signUpEmail({
      body: { name: "", email, password },
      headers: await headers(),
    });
    return { success: true };
  } catch (err) {
    if (err instanceof APIError) {
      // Keine Rückmeldung darüber, ob die Adresse bereits existiert –
      // das wäre eine Auskunft über fremde Konten.
      logger.error("Registrierung fehlgeschlagen", err);
      return { success: false, error: "Registrierung nicht möglich." };
    }
    logger.error("Unerwarteter Fehler bei der Registrierung:", err);
    return { success: false, error: UNEXPECTED_ERROR };
  }
}

export async function signIn(
  _prevState: { success: boolean; error?: string } | null,
  formData: FormData,
): Promise<{ success: boolean; error?: string }> {
  const email = formText(formData, "email").trim().toLowerCase();
  const password = formText(formData, "password");

  if (!email || !password) {
    return { success: false, error: "E-Mail und Passwort erforderlich." };
  }

  try {
    await auth.api.signInEmail({ body: { email, password }, headers: await headers() });
  } catch (err) {
    if (err instanceof APIError) {
      // Unbestätigte Adresse und falsches Passwort führen bewusst zur selben
      // Meldung, damit sich Konten nicht durchprobieren lassen.
      return { success: false, error: "Ungültige E-Mail oder Passwort." };
    }
    logger.error("Unerwarteter Fehler bei der Anmeldung:", err);
    return { success: false, error: UNEXPECTED_ERROR };
  }

  // redirect() wirft – deshalb außerhalb des try-Blocks. Rückkehr zum
  // Standort-Formular, von dem aus jemand zum Beitreten kam (?next=).
  redirect(safeNextPath(formData.get("next")));
}

export async function signOut() {
  try {
    await auth.api.signOut({ headers: await headers() });
  } catch (err) {
    logger.error("Fehler beim Abmelden:", err);
  }
  redirect("/");
}
