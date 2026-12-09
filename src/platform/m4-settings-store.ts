import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export interface M4ControlSettings {
  credentialTtlDays: number;
  updatedBy: string | null;
  updatedAt: string;
}

type SettingsGetter = <T>(sql: string, ...args: SQLInputValue[]) => T | null;
type SettingsWriter = <T>(sql: string, ...args: SQLInputValue[]) => T;

const settingsColumns = "credential_ttl_days AS credentialTtlDays, updated_by AS updatedBy, updated_at AS updatedAt";

export function readM4ControlSettings(get: SettingsGetter): M4ControlSettings {
  const settings = get<M4ControlSettings>(`SELECT ${settingsColumns} FROM m4_control_settings WHERE id = 1`);
  if (settings === null) throw new Error("M4 control settings are missing");
  return settings;
}

export function updateM4CredentialTtlSettings(write: SettingsWriter, credentialTtlDays: number,
  updatedBy: string, now: string): M4ControlSettings {
  return write<M4ControlSettings>(`UPDATE m4_control_settings
    SET credential_ttl_days = ?, updated_by = ?, updated_at = ? WHERE id = 1 RETURNING ${settingsColumns}`,
  credentialTtlDays, updatedBy, now);
}

export function capOutboundConnectorTokenExpiry(db: Pick<DatabaseSync, "prepare">,
  credentialTtlDays: number, now: string): void {
  const limit = "strftime('%Y-%m-%dT%H:%M:%fZ', connector_token_issued_at, ?)";
  const modifier = `+${credentialTtlDays} days`;
  db.prepare(`UPDATE orchestrator_host_pairing SET token_expires_at = ${limit}, updated_at = ?
    WHERE transport = 'outbound_connector' AND status <> 'unlinked' AND token_expires_at > ${limit}`)
    .run(modifier, now, modifier);
}
