/**
 * mischief only outputs 16:9, and its first frame must be 16:9 too. Product photos are
 * usually square or portrait. Cropping them to 16:9 cuts the product, so instead the
 * whole photo is placed on a 16:9 canvas and the sides are filled:
 *
 *   color  the photo's own border colour, for studio shots on a plain background.
 *          The product sits on one seamless backdrop.
 *   blur   a blurred, dimmed copy of the photo fills the frame behind it, for
 *          lifestyle shots where a flat colour would show a hard edge.
 *   auto   picks color when the photo's border is plain, blur otherwise (default).
 *
 * Photos that are already close to 16:9 are scaled to fill the frame.
 */

import sharp, { type Sharp } from "sharp";
import type { Resolution } from "../mischief.ts";

export type Fill = "auto" | "color" | "blur";

export const FRAME_SIZE: Record<Resolution, { width: number; height: number }> = {
  "480p": { width: 832, height: 480 }, // measured by the probe: 832x480, not 854x480
  "720p": { width: 1280, height: 720 },
};

export interface WideFrame {
  /** JPEG bytes at the exact output size. */
  jpeg: Uint8Array;
  width: number;
  height: number;
  /** The fill actually used: "none" when the photo was already wide. */
  fill: "none" | "color" | "blur";
  /** The source photo's width / height. */
  sourceAspect: number;
  /** The backdrop colour when fill is "color", as #rrggbb. */
  color?: string;
}

/** How much of the frame height the product takes, leaving room for the camera to move. */
const PRODUCT_HEIGHT = 0.88;
/** A border is plain when this share of its pixels sits within PLAIN_TOLERANCE of its median colour. */
const PLAIN_BORDER_SHARE = 0.8;
const PLAIN_TOLERANCE = 14;

export async function toWideFrame(
  image: Uint8Array,
  opts: { resolution?: Resolution; fill?: Fill } = {},
): Promise<WideFrame> {
  const { width, height } = FRAME_SIZE[opts.resolution ?? "480p"];
  // Rotate by EXIF, and put transparent PNGs on white, the way stores show them.
  const source = await sharp(image).rotate().flatten({ background: "#ffffff" }).toBuffer();
  const meta = await sharp(source).metadata();
  if (!meta.width || !meta.height) throw new Error("Could not read the image size.");
  const sourceAspect = meta.width / meta.height;
  const target = width / height;

  // Close to the frame already: crop to fill. 480p is 832x480 (1.733), not 16:9 (1.778), and
  // image models return 16:9 as 1376x768 (1.792), 3.4% off. Padding that would shrink the
  // picture inside a blurred border for a 3% difference; cropping loses under 5% of the width.
  if (Math.abs(sourceAspect - target) / target < 0.05) {
    const jpeg = await sharp(source).resize(width, height, { fit: "cover" }).jpeg({ quality: 90 }).toBuffer();
    return { jpeg: new Uint8Array(jpeg), width, height, fill: "none", sourceAspect };
  }

  const border = await borderStats(source);
  const fill = opts.fill === "color" || opts.fill === "blur" ? opts.fill : border.plain ? "color" : "blur";

  // Fit the whole photo inside the frame, with a little headroom.
  const boxH = Math.round(height * PRODUCT_HEIGHT);
  const boxW = Math.round(width * PRODUCT_HEIGHT);
  const product = await sharp(source).resize(boxW, boxH, { fit: "inside" }).toBuffer({ resolveWithObject: true });
  const left = Math.round((width - product.info.width) / 2);
  const top = Math.round((height - product.info.height) / 2);

  let backdrop: Sharp;
  let color: string | undefined;
  if (fill === "color") {
    color = border.hex;
    backdrop = sharp({ create: { width, height, channels: 3, background: border.hex } });
    // Let the photo's own edge meet the backdrop without a seam: extend the photo by its edge
    // pixels instead of placing a hard rectangle.
    const extended = await sharp(product.data)
      .extend({
        top,
        bottom: height - top - product.info.height,
        left,
        right: width - left - product.info.width,
        extendWith: "copy",
      })
      .toBuffer();
    // Blend: plain colour for the far edges, copied edge pixels near the photo.
    backdrop = sharp(extended).composite([
      { input: await edgeFade(width, height, left, top, product.info.width, product.info.height, border.hex), blend: "over" },
      { input: product.data, left, top },
    ]);
  } else {
    const blurred = await sharp(source)
      .resize(width, height, { fit: "cover" })
      .blur(28)
      .modulate({ brightness: 0.82, saturation: 0.9 })
      .toBuffer();
    backdrop = sharp(blurred).composite([{ input: product.data, left, top }]);
  }

  const jpeg = await backdrop.flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  return { jpeg: new Uint8Array(jpeg), width, height, fill, sourceAspect, color };
}

/**
 * Looks at the outermost pixels to tell studio backdrops from busy scenes. A product that
 * touches the edge (a stem, a strap) still counts as plain when most of the border is one colour.
 */
export async function borderStats(image: Uint8Array): Promise<{ plain: boolean; hex: string; share: number }> {
  const size = 48;
  const { data } = await sharp(image).resize(size, size, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const px: [number, number, number][] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (x > 1 && x < size - 2 && y > 1 && y < size - 2) continue;
      const i = (y * size + x) * 3;
      px.push([data[i]!, data[i + 1]!, data[i + 2]!]);
    }
  }
  const median = [0, 1, 2].map((c) => {
    const values = px.map((p) => p[c]!).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)]!;
  });
  const near = px.filter((p) => Math.max(...[0, 1, 2].map((c) => Math.abs(p[c]! - median[c]!))) <= PLAIN_TOLERANCE);
  const share = near.length / px.length;
  // The backdrop colour is the mean of the pixels that agree, so a stray edge does not tint it.
  const mean = [0, 1, 2].map((c) => near.reduce((s, p) => s + p[c]!, 0) / Math.max(1, near.length));
  const hex = "#" + mean.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  return { plain: share >= PLAIN_BORDER_SHARE, hex, share };
}

/** A mask that is the plain backdrop colour far from the photo and clear near it. */
async function edgeFade(width: number, height: number, left: number, top: number, w: number, h: number, hex: string): Promise<Buffer> {
  const fade = Math.max(24, Math.round(height * 0.08));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><filter id="f"><feGaussianBlur stdDeviation="${fade / 2}"/></filter>
    <mask id="m"><rect width="100%" height="100%" fill="white"/>
    <rect x="${left - fade / 2}" y="${top - fade / 2}" width="${w + fade}" height="${h + fade}" fill="black" filter="url(#f)"/></mask></defs>
    <rect width="100%" height="100%" fill="${hex}" mask="url(#m)"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
