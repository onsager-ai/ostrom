import type { Capability, Permission } from "./capabilities.ts";

export type AccessTier = "public" | "scoped" | "privileged";
export type AccessBinding = "none" | "lane" | "owner" | "service" | "local";
export type AccessOperation = "read" | "write";
export type AccessProof = "oauth-status" | "bearer" | "lane-token" | "lane-caller" | "local-socket" | "owner-assertion" | "service-token";
export type AccessEnforcement = "route-specific";

export type AccessDescriptor = {
  tier: AccessTier;
  binding: AccessBinding;
  operation: AccessOperation;
  proof: AccessProof;
  enforcement: AccessEnforcement;
};

export function accessDescriptor(permission: Permission, mode: Capability["mode"]): AccessDescriptor {
  switch (permission) {
    case "public_status": return { tier: "public", binding: "none", operation: "read", proof: "oauth-status", enforcement: "route-specific" };
    case "authenticated_reader": return { tier: "scoped", binding: "none", operation: "read", proof: "bearer", enforcement: "route-specific" };
    case "lane_owner": return { tier: "scoped", binding: "lane", operation: mode, proof: "lane-caller", enforcement: "route-specific" };
    case "lane_writer": return { tier: "scoped", binding: "lane", operation: mode, proof: "lane-token", enforcement: "route-specific" };
    case "verified_owner": return { tier: "privileged", binding: "owner", operation: mode, proof: "owner-assertion", enforcement: "route-specific" };
    case "hayek_service_token": return { tier: "privileged", binding: "service", operation: mode, proof: "service-token", enforcement: "route-specific" };
    case "operator_socket": return { tier: "privileged", binding: "local", operation: mode, proof: "local-socket", enforcement: "route-specific" };
  }
}

export function accessForCapability(capability: Pick<Capability, "permission" | "mode">): AccessDescriptor {
  return accessDescriptor(capability.permission, capability.mode);
}
