/**
 * Reads one product: title, description, price, images, and the page's text (the only source
 * the script is allowed to take claims from).
 *
 * Three ways in, tried in this order:
 *   a local .json file      { title, description, price, images: [paths or https URLs] }
 *   a Shopify product URL   /products/<handle> -> /products/<handle>.json (public on most stores)
 *   any other product page  the page's schema.org Product in <script type="application/ld+json">
 *
 * Use it on your own store or products you have the rights to.
 */

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface Product {
  title: string;
  /** Plain text, tags stripped. */
  description: string;
  /** Ready to print on the closing card, e.g. "$48.00", or null when the page has none. */
  price: string | null;
  /** https URLs or absolute local paths, best first. */
  images: string[];
  /** Where it came from: the URL, or the file path. */
  source: string;
  /** Everything a claim may quote: title, description, and any product details on the page. */
  pageText: string;
}

export class ProductError extends Error {}

type Fetch = typeof fetch;

export async function readProduct(input: string, opts: { fetch?: Fetch } = {}): Promise<Product> {
  const trimmed = input.trim();
  if (!trimmed) throw new ProductError("Give a product page URL or a product .json file.");
  if (/\.json$/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return readProductFile(trimmed);
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new ProductError(`"${trimmed}" is not a web address or a .json file.`);
  }
  const doFetch = opts.fetch ?? fetch;
  const handle = url.pathname.match(/\/products\/([^/?#.]+)/)?.[1];
  if (handle) {
    const shopify = await tryShopify(`${url.origin}/products/${handle}.json`, url.toString(), doFetch);
    if (shopify) return shopify;
  }
  return readJsonLd(url.toString(), doFetch);
}

export async function readProductFile(path: string): Promise<Product> {
  let data: any;
  try {
    data = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new ProductError(`Could not read ${path}: ${(err as Error).message}`);
  }
  const title = clean(data?.title);
  if (!title) throw new ProductError(`${path} needs a "title".`);
  const images = (Array.isArray(data.images) ? data.images : []).map(String).map((i: string) => (/^https:\/\//.test(i) ? i : resolve(dirname(path), i)));
  if (images.length === 0) throw new ProductError(`${path} needs at least one entry in "images".`);
  const description = plain(data.description);
  const details = Array.isArray(data.details) ? data.details.map(plain).join("\n") : "";
  return {
    title,
    description,
    price: data.price == null ? null : formatPrice(data.price, data.currency),
    images,
    source: resolve(path),
    pageText: [title, description, details].filter(Boolean).join("\n"),
  };
}

async function tryShopify(jsonUrl: string, pageUrl: string, doFetch: Fetch): Promise<Product | null> {
  let res: Response;
  try {
    res = await doFetch(jsonUrl, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw new ProductError(`Could not reach ${new URL(jsonUrl).origin}: ${(err as Error).message}`);
  }
  if (!res.ok) return null;
  let p: any;
  try {
    p = ((await res.json()) as any)?.product;
  } catch {
    return null;
  }
  if (!p?.title) return null;
  const prices = (Array.isArray(p.variants) ? p.variants : []).map((v: any) => Number(v?.price)).filter(Number.isFinite);
  const description = plain(p.body_html);
  const options = (Array.isArray(p.options) ? p.options : []).map((o: any) => `${o?.name}: ${(o?.values ?? []).join(", ")}`).join("\n");
  return {
    title: clean(p.title),
    description,
    price: prices.length ? formatPrice(Math.min(...prices), null) : null,
    images: (Array.isArray(p.images) ? p.images : []).map((i: any) => httpsUrl(String(i?.src ?? ""))).filter(Boolean),
    source: pageUrl,
    pageText: [clean(p.title), description, clean(p.product_type), options].filter(Boolean).join("\n"),
  };
}

async function readJsonLd(pageUrl: string, doFetch: Fetch): Promise<Product> {
  let res: Response;
  try {
    res = await doFetch(pageUrl, { headers: { Accept: "text/html" } });
  } catch (err) {
    throw new ProductError(`Could not reach ${pageUrl}: ${(err as Error).message}`);
  }
  if (!res.ok) throw new ProductError(`${pageUrl} answered ${res.status}.`);
  const html = await res.text();
  const product = findJsonLdProduct(html);
  if (!product) {
    throw new ProductError(`${pageUrl} has no schema.org Product data. Save the product as a .json file instead (see samples/).`);
  }
  const offers = [product.offers].flat().filter(Boolean);
  const offer = offers[0] ?? {};
  const rawPrice = offer.price ?? offer.lowPrice ?? offer.priceSpecification?.price;
  const images = [product.image]
    .flat()
    .map((i: any) => (typeof i === "string" ? i : i?.url))
    .filter((i: unknown): i is string => typeof i === "string")
    .map((i) => httpsUrl(new URL(i, pageUrl).toString()));
  const description = plain(product.description);
  const meta = plain(html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1]);
  return {
    title: clean(product.name),
    description,
    price: rawPrice == null ? null : formatPrice(rawPrice, offer.priceCurrency ?? offer.priceSpecification?.priceCurrency),
    images,
    source: pageUrl,
    pageText: [clean(product.name), description, meta, clean(product.brand?.name ?? product.brand), clean(product.material), clean(product.color)].filter(Boolean).join("\n"),
  };
}

/** The first schema.org Product in the page's JSON-LD, including inside @graph. */
export function findJsonLdProduct(html: string): any | null {
  const blocks = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const [, body] of blocks) {
    let data: any;
    try {
      data = JSON.parse(body!.trim());
    } catch {
      continue;
    }
    const queue = [data].flat();
    while (queue.length) {
      const node = queue.shift();
      if (!node || typeof node !== "object") continue;
      const type = [node["@type"]].flat();
      if (type.includes("Product") && node.name) return node;
      if (Array.isArray(node["@graph"])) queue.push(...node["@graph"]);
    }
  }
  return null;
}

const SYMBOLS: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", AUD: "A$", CAD: "C$", NZD: "NZ$" };

/** "48" + "USD" -> "$48.00"; an unknown currency is written after the number; no currency, a plain number. */
export function formatPrice(value: unknown, currency: unknown): string {
  const n = Number(String(value).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n)) return String(value);
  const code = typeof currency === "string" ? currency.toUpperCase() : "";
  const amount = code === "JPY" ? n.toFixed(0) : n.toFixed(2);
  if (!code) return amount;
  return SYMBOLS[code] ? `${SYMBOLS[code]}${amount}` : `${amount} ${code}`;
}

function httpsUrl(src: string): string {
  if (!src) return "";
  return src.startsWith("//") ? `https:${src}` : src.replace(/^http:/, "https:");
}

function clean(v: unknown): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

/** HTML to plain text: tags dropped, common entities decoded, whitespace collapsed. */
export function plain(v: unknown): string {
  if (typeof v !== "string") return "";
  return v
    .replace(/<(br|\/p|\/li|\/h\d)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** Downloads (https only, 25 MB at most) or reads a product image. */
export async function loadImage(src: string, opts: { fetch?: Fetch } = {}): Promise<Uint8Array> {
  if (!/^https?:\/\//.test(src)) return new Uint8Array(await readFile(src));
  const url = new URL(src);
  if (url.protocol !== "https:") throw new ProductError(`Refusing a non-https image: ${src}`);
  if (url.hostname === "cdn.shopify.com" || url.pathname.includes("/cdn/shop/")) url.searchParams.set("width", "1600");
  const res = await (opts.fetch ?? fetch)(url.toString());
  if (!res.ok) throw new ProductError(`Image download failed (${res.status}): ${src}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > 25 * 1024 * 1024) throw new ProductError(`Image is over 25 MB: ${src}`);
  return bytes;
}
