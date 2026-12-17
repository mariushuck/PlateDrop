import { formText } from "@/lib/formData";

describe("formText", () => {
  it("liefert den Textwert eines Feldes", () => {
    const data = new FormData();
    data.set("email", "halter@example.com");
    expect(formText(data, "email")).toBe("halter@example.com");
  });

  it("liefert einen Leerstring für fehlende Felder und Dateien", () => {
    const data = new FormData();
    data.set("email", new File(["x"], "x.txt"));
    expect(formText(data, "email")).toBe("");
    expect(formText(data, "password")).toBe("");
  });
});
