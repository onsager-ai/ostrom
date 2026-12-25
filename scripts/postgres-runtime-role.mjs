import { ImportError } from "./postgres-snapshot.mjs";

export async function requireIsolatedRuntime(tx, schema, runtimeRole) {
  if (!runtimeRole || typeof runtimeRole !== "string") throw new ImportError("The runtime login is required");
  const [role] = await tx`SELECT 1 FROM pg_catalog.pg_roles r
    WHERE rolname = ${runtimeRole} AND rolname <> current_user AND rolcanlogin
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = r.oid OR roleid = r.oid)`;
  if (!role) throw new ImportError("The runtime role must be a separate, unprivileged login without role memberships");

  const [shared] = await tx`SELECT 1 FROM pg_catalog.pg_namespace
    WHERE nspname IN ('ostrom', 'ostrom_owner_log', 'ostrom_status_oauth') AND nspname <> ${schema}
      AND has_schema_privilege(${runtimeRole}::name, oid, 'USAGE') LIMIT 1`;
  if (shared) throw new ImportError("The runtime role must be dedicated to one service schema");

  // Refuse a schema expanded to other roles by database default privileges.
  const [grant] = await tx`SELECT 1 FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
    WHERE n.nspname = ${schema} AND a.grantee <> n.nspowner
    UNION ALL
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE n.nspname = ${schema} AND a.grantee <> c.relowner
    LIMIT 1`;
  if (grant) throw new ImportError("Database default privileges grant access to another role in the service schema");
}
