/**
 * Pure shared type definitions for the editor sync layer.
 * Extracted so `hostedServices.ts`, `cloudGone.ts`, `recoveryAssociation.ts`, and
 * `syncManager.ts` form a strict DAG with zero type cycles.
 */

export interface MemberRow {
  deviceId: string | null;
  deviceName: string | null;
  username: string;
  displayName: string;
  creator: boolean;
  tags: { editing: boolean; rendering: boolean; agents: number };
  /** The entry with `service: 'agent'` is the Cloud Agent that entered the project on behalf of this member */
  conns: { role: string; conversation?: number | string; service?: string }[];
  /** A service of the host (not a member): this row is shown by service name (`hostedServices.ts`), not counted in the member count, and has no kick button */
  service?: string;
}

export type AdminError = "forbidden" | "rate-limited" | "bad-message" | "offline" | "other";

export interface CollaborationDescriptor {
  version: number;
  roomId?: string;
  service?: string;
  where?: "lan" | "hosted";
  hint?: string;
  [key: string]: unknown;
}

/**
 * Provenance record for "an expired cloud project was converted to a local project" (saved in the
 * `.proc` shell, used only for notices and tracing).
 */
export interface ConvertedFrom {
  v: 1;
  roomId: string;
  service: string;
  authorityId: string;
  tombstoneRevision: number;
  kid: string;
  convertedAt: string;
}

/** Proof that "this project no longer exists", issued by the document service and checked by the client (`verifyGoneProof` in `server/recovery/gone-proof.mjs`) */
export interface GoneProof {
  v: 1;
  authorityId: string;
  projectId: string;
  state: "gone";
  tombstoneRevision: number;
  issuedAt: number;
  kid: string;
  signature: string;
}
