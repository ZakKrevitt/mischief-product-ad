/**
 * The sample product: made up, so the kit ships no one's real brand. samples/tidepool-lamp/
 * product.json is its "product page"; `npm run make-still` makes its one product photo in a
 * "surreal sculptural still life" look (fine-art studio photograph of an impossible object).
 */
export const SAMPLE_PRODUCT = "samples/tidepool-lamp/product.json";
export const SAMPLE_STILL = "samples/tidepool-lamp/lamp.png";
/** Square, like most store product photos, so the sample shows the 16:9 framing step. */
export const SAMPLE_ASPECT = "1:1" as const;
export const SAMPLE_PROMPT =
  "Fine-art studio product photograph of an impossible sculptural table lamp: a stack of five soft, rounded hand-blown glass pebbles " +
  "balanced off-centre as if weightless, each pebble a different translucent sea colour (pale aqua, smoky teal, sand, sea-glass green, " +
  "milky white), a warm glow inside the top two, a slim brushed-brass base. Seamless pale grey-blue paper backdrop, soft gallery light from " +
  "the left, one gentle shadow, calm negative space. The whole lamp in frame, centred, square composition. No people, no text, no logos.";
