import { describe, expect, it } from "vitest";
import { getSurah, SURAHS } from "../src/core/recitation/surahs";

describe("surahs static table", () => {
  it("contains all 114 surahs in contiguous 1..114 order with non-empty fields", () => {
    expect(SURAHS).toHaveLength(114);
    for (let i = 0; i < SURAHS.length; i++) {
      const s = SURAHS[i]!;
      expect(s.number).toBe(i + 1);
      expect(s.arabic.length).toBeGreaterThan(0);
      expect(s.transliteration.length).toBeGreaterThan(0);
      expect(s.en.length).toBeGreaterThan(0);
      expect(s.fr.length).toBeGreaterThan(0);
      expect(s.ayahs).toBeGreaterThanOrEqual(3);
    }
  });

  it("matches server surahs.py names on key surahs", () => {
    expect(getSurah(1)).toEqual({
      number: 1,
      arabic: "الفاتحة",
      transliteration: "Al-Faatiha",
      en: "The Opening",
      fr: "L'Ouverture",
      ayahs: 7,
    });
    expect(getSurah(2)).toMatchObject({ arabic: "البقرة", transliteration: "Al-Baqara", ayahs: 286 });
    expect(getSurah(36)).toMatchObject({ arabic: "يس", transliteration: "Yaseen", ayahs: 83 });
    expect(getSurah(53)).toMatchObject({ arabic: "النجم", transliteration: "An-Najm", ayahs: 62 });
    expect(getSurah(114)).toMatchObject({ arabic: "الناس", transliteration: "An-Naas", ayahs: 6 });
  });

  it("returns null for out-of-range or non-integer surah numbers", () => {
    expect(getSurah(0)).toBeNull();
    expect(getSurah(115)).toBeNull();
    expect(getSurah(-1)).toBeNull();
    expect(getSurah(1.5)).toBeNull();
    expect(getSurah(Number.NaN)).toBeNull();
  });
});
