import { createHash } from "node:crypto";

export const productsPath = "/v1/products";
export const productItemPath = `${productsPath}/:id`;
export const productItemPattern = /^\/v1\/products\/([^/]+)$/;

export function productReadResponse(body: unknown, condition: string | readonly string[] | undefined) {
  // The platform JSON reply uses these same bytes, including the final newline.
  const etag = `"${createHash("sha256").update(`${JSON.stringify(body)}\n`).digest("hex")}"`;
  const tags = typeof condition === "string" ? condition : condition?.join(",") ?? "";
  const unchanged = tags.split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || value === etag || value === `W/${etag}`;
  });
  return { status: unchanged ? 304 : 200, body: unchanged ? undefined : body,
    headers: { etag, "cache-control": "private, no-cache" } };
}
