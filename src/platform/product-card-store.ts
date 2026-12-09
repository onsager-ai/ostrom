import type { DatabaseSync } from "node:sqlite";
import { productInterfaceKinds, productLogins, productVisibilities } from "./product-card-types.ts";
import type { ProductCard, ProductInterface, ProductLinks, SetProductCardInput } from "./product-card-types.ts";

type ProductCardRow = {
  id: string; summary: string; interfacesJson: string; ownerLaneId: string; usersJson: string;
  linksJson: string; updatedAt: string; updatedBy: string; reviewedAtRef: string | null;
};

const columns = `id, summary, interfaces_json AS interfacesJson, owner_lane_id AS ownerLaneId,
  users_json AS usersJson, links_json AS linksJson, updated_at AS updatedAt, updated_by AS updatedBy,
  reviewed_at_ref AS reviewedAtRef`;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function nonEmpty(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) throw new Error(`invalid ${name}`);
}

function httpsUrl(value: unknown, name: string): string {
  nonEmpty(value, name);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`invalid ${name}`); }
  if (url.protocol !== "https:" || url.username || url.password || url.href.includes("?") || !url.hostname) {
    throw new Error(`invalid ${name}`);
  }
  return url.toString();
}

function normalizeRepo(value: unknown): string {
  nonEmpty(value, "repository link");
  let key = value;
  if (value.includes("://")) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error("invalid repository link"); }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.username || url.password || url.href.includes("?") || url.port) {
      throw new Error("invalid repository link");
    }
    key = url.pathname.replace(/^\//, "");
  }
  key = key.replace(/\.git$/i, "");
  const parts = key.split("/");
  if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(part))) {
    throw new Error("invalid repository link");
  }
  return key.toLowerCase();
}

function validateInterface(value: ProductInterface): ProductInterface {
  if (!value || !productInterfaceKinds.includes(value.kind) || !productLogins.includes(value.login)
      || !productVisibilities.includes(value.visibility)) throw new Error("invalid product interface");
  nonEmpty(value.where, "interface location");
  return {
    kind: value.kind,
    where: value.where,
    url: value.url === null ? null : httpsUrl(value.url, "interface URL"),
    login: value.login,
    visibility: value.visibility,
  };
}

function cardFromRow(row: ProductCardRow): ProductCard {
  return {
    id: row.id, summary: row.summary, interfaces: JSON.parse(row.interfacesJson) as ProductInterface[],
    ownerLaneId: row.ownerLaneId, users: JSON.parse(row.usersJson) as string[],
    links: JSON.parse(row.linksJson) as ProductLinks, updatedAt: row.updatedAt,
    updatedBy: row.updatedBy, reviewedAtRef: row.reviewedAtRef,
  };
}

/** Internal persistence for product cards. This module is not wired to a public write surface. */
export class ProductCardStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date | string;

  constructor(db: DatabaseSync, now: () => Date | string = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  set(input: SetProductCardInput): ProductCard {
    if (typeof input.id !== "string" || !slugPattern.test(input.id)) throw new Error("invalid product slug");
    if (typeof input.summary !== "string" || input.summary.trim() === "" || [...input.summary].length > 200) throw new Error("invalid product summary");
    if (!Array.isArray(input.interfaces) || input.interfaces.length > 8) throw new Error("invalid product interfaces");
    if (!Array.isArray(input.users) || input.users.length > 8) throw new Error("invalid product users");
    nonEmpty(input.updatedBy, "product updater");
    nonEmpty(input.ownerLaneId, "product owner lane");
    if (this.db.prepare("SELECT 1 FROM lane WHERE id = ?").get(input.ownerLaneId) === undefined) {
      throw new Error("unknown product owner lane");
    }
    const users = input.users.map((user) => {
      nonEmpty(user, "product user");
      if (user === "owner" || user === "external") return user;
      if (this.db.prepare("SELECT 1 FROM lane WHERE id = ?").get(user) === undefined) throw new Error(`unknown product user lane ${user}`);
      return user;
    });
    if (!input.links || typeof input.links !== "object" || !Array.isArray(input.links.docs)) throw new Error("invalid product links");
    const links: ProductLinks = {
      repo: normalizeRepo(input.links.repo),
      docs: input.links.docs.map((url) => httpsUrl(url, "documentation URL")),
    };
    const interfaces = input.interfaces.map(validateInterface);
    const updatedAt = this.now();
    const timestamp = updatedAt instanceof Date ? updatedAt.toISOString() : updatedAt;
    const row = this.db.prepare(`INSERT INTO product
      (id, summary, interfaces_json, owner_lane_id, users_json, links_json, updated_at, updated_by, reviewed_at_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, interfaces_json = excluded.interfaces_json,
        owner_lane_id = excluded.owner_lane_id, users_json = excluded.users_json, links_json = excluded.links_json,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by, reviewed_at_ref = NULL
      RETURNING ${columns}`).get(input.id, input.summary, JSON.stringify(interfaces), input.ownerLaneId,
      JSON.stringify(users), JSON.stringify(links), timestamp, input.updatedBy) as ProductCardRow;
    return cardFromRow(row);
  }

  get(id: string): ProductCard | null {
    const row = this.db.prepare(`SELECT ${columns} FROM product WHERE id = ?`).get(id) as ProductCardRow | undefined;
    return row === undefined ? null : cardFromRow(row);
  }

  list(): ProductCard[] {
    return (this.db.prepare(`SELECT ${columns} FROM product ORDER BY id`).all() as ProductCardRow[]).map(cardFromRow);
  }
}
