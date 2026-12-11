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

  it("provides recitation verse overlay labels and status strings in French and English", () => {
    expect(fr.regie.verse).toBe("Verset");
    expect(en.regie.verse).toBe("Verse");
    expect(fill(fr.regie.verseLoading, { p: 42 })).toBe("Chargement du modèle (42 %)");
    expect(fill(en.regie.verseLoading, { p: 42 })).toBe("Loading model (42%)");
    expect(fill(fr.regie.verseLocked, { surah: 53, ayah: 4 })).toBe("Calé sur 53:4");
    expect(fill(en.regie.verseLocked, { surah: 53, ayah: 4 })).toBe("Locked on 53:4");
    expect(fr.regie.verseOnScreens).toBe("écrans : texte affiché");
    expect(en.regie.verseOnScreens).toBe("screens: text displayed");
    expect(fr.regie.verseUnsupported).not.toBe(en.regie.verseUnsupported);
  });
});
