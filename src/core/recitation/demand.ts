/** Pure decisions of when the recitation engine has something to do (no Electron or DOM imports). */

export interface RecitationDemandInput {
  /** The studio is publishing: live, control-room preview or setup rehearsal. */
  publishing: boolean;
  /** The studio composes the programme itself (otherwise the server does and no banner is drawn here). */
  composesBanner: boolean;
  /** The server knows the verse overlay (its overlays carry a `verse` entry). */
  verseSupported: boolean;
  /** Verse overlay shown, optimistic click included. */
  verseVisible: boolean;
  /** Mosque setting: the Quran text follows the recitation on its screens. */
  screens: boolean;
}

export interface RecitationDemand {
  /** Run inference on the programme audio. */
  track: boolean;
  /** Draw the on-air subtitle. */
  banner: boolean;
  /** The mosque uses the feature: have the model on disk before it is needed. */
  prefetch: boolean;
}

export function recitationDemand(i: RecitationDemandInput): RecitationDemand {
  const verseOn = i.verseSupported && i.verseVisible;
  const banner = verseOn && i.composesBanner;
  return { track: i.publishing && (banner || i.screens), banner, prefetch: verseOn || i.screens };
}
