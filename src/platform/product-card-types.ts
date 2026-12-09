export const productInterfaceKinds = ["web", "cli", "api", "mcp"] as const;
export const productLogins = ["none", "bearer", "access", "oauth", "local"] as const;
export const productVisibilities = ["public", "private"] as const;

export type ProductInterface = {
  kind: typeof productInterfaceKinds[number];
  where: string;
  url: string | null;
  login: typeof productLogins[number];
  visibility: typeof productVisibilities[number];
};

export type ProductLinks = { repo: string; docs: string[] };

export interface ProductCard {
  id: string;
  summary: string;
  interfaces: ProductInterface[];
  ownerLaneId: string;
  users: string[];
  links: ProductLinks;
  updatedAt: string;
  updatedBy: string;
  reviewedAtRef: string | null;
}

export type SetProductCardInput = Pick<ProductCard,
  "id" | "summary" | "interfaces" | "ownerLaneId" | "users" | "links"> & { updatedBy: string };
