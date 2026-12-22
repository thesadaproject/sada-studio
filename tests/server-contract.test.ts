/** The studio against `contract/studio.json`, generated from the engine's code (`sada/studio_contract.py`). */
import { describe, expect, it } from "vitest";
import contract from "../contract/studio.json";
import {
  FOND_DUR,
  IN_DUR,
  IN_START,
  OUT_DUR,
  SLIDE_X,
  SLIDE_Y,
  TRANSITION_TOTAL,
  programSceneKind,
  transitionFrame,
} from "../src/core/program/logic";
import { BANDEAUX, ECRANS, VARIABLES, screenCountdown } from "../src/core/program/screen-fill";
import type { RegieScene } from "../src/core/api/types";
import { isValidMosqueSlug } from "../src/core/receiver/discovery";
import { displayWord } from "../src/core/recitation/quran-text";
import { SURAHS } from "../src/core/recitation/surahs";

describe("server contract", () => {
  it("template screens, banners and variables", () => {
    expect([...ECRANS]).toEqual(contract.template.screens);
    expect([...BANDEAUX]).toEqual(contract.template.banners);
    expect([...VARIABLES]).toEqual(contract.template.variables);
  });

  it("kind of every scene, when the server does not say it", () => {
    for (const [id, kind] of Object.entries(contract.scene_kinds)) {
      expect(programSceneKind({ id, kind: "slate" } as unknown as RegieScene), id).toBe(kind);
    }
  });

  it("countdown text", () => {
    for (const { seconds, text } of contract.countdown) expect(screenCountdown(seconds), String(seconds)).toBe(text);
  });

  it("transition timing and movement", () => {
    const c = contract.transition;
    expect({ out: OUT_DUR, bg: FOND_DUR, start: IN_START, in: IN_DUR, x: SLIDE_X, y: SLIDE_Y }).toEqual({
      out: c.out_s, bg: c.background_s, start: c.in_start_s, in: c.in_s, x: c.slide_x, y: c.slide_y,
    });
    expect(TRANSITION_TOTAL).toBeCloseTo(c.total_s);
    for (const [kind, frames] of [["banner", c.enter_banner], ["full", c.enter_full]] as const) {
      for (const f of frames) {
        const { alpha, dx, dy } = transitionFrame(kind, kind, f.t, "fade").in;
        expect(alpha, `${kind} at ${f.t} s`).toBeCloseTo(f.alpha, 5);
        expect(dx, `${kind} at ${f.t} s`).toBeCloseTo(f.dx, 5);
        expect(dy, `${kind} at ${f.t} s`).toBeCloseTo(f.dy, 5);
      }
    }
  });

  it("mosque slugs", () => {
    for (const s of contract.slug.accepted) expect(isValidMosqueSlug(s), s).toBe(true);
    for (const s of contract.slug.refused) expect(isValidMosqueSlug(s), s).toBe(false);
  });

  it("Quran words and surah names", () => {
    for (const { word, shown } of contract.display_word) expect(displayWord(word)).toBe(shown);
    expect(SURAHS.map((s) => [s.number, s.arabic, s.transliteration, s.en, s.fr, s.ayahs])).toEqual(contract.surahs);
  });
});
