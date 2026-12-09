import { describe, expect, it } from "vitest";
import { en, fill, fr } from "../src/renderer/src/strings";

describe("settings labels", () => {
  it("provides the labels used by the settings menu", () => {
    expect(fr.settings.button).not.toBe("");
    expect(fr.settings.title).not.toBe("");
    expect(fr.settings.close).not.toBe("");
    for (const k of ["echoCancellation", "noiseSuppression", "autoGainControl"] as const) expect(fr.audio[k]).not.toBe("");
  });

  it("provides the first-launch mode choices and LAN discovery prompts in French and English", () => {
    expect(fr.receiver.choiceStudio).toBe("Cette machine diffuse le direct (Studio)");
    expect(fr.receiver.choiceReceiver).toBe("Cette machine affiche le direct sur un écran (Récepteur)");
    expect(fill(fr.receiver.foundOne, { mosque: "Mosquée En-Nour" })).toBe(
      "Sada Studio trouvé : Mosquée En-Nour — Utiliser ?",
    );
    expect(en.receiver.choiceStudio).not.toBe("");
    expect(en.receiver.choiceReceiver).not.toBe("");
    expect(fill(en.receiver.foundOne, { mosque: "Alpha Mosque" })).toContain("Alpha Mosque");
  });
});
