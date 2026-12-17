/**
 * Textwert eines Formularfelds, sonst `""`. Ein Feld kann auch eine Datei
 * enthalten; ein bloßer Cast `as string` ließe `.trim()` dann werfen (500).
 */
export function formText(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
