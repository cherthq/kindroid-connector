import type { RecordValue } from './store.js';
import type { RelayScope } from './chert/protocol.js';
export type VoiceMode = 'connector' | 'native';
export interface OutboundPolicy {
  enabled: boolean; timezone: string; quietStart: string; quietEnd: string;
  cooldownSeconds: number; dailyCap: number; version: number;
}
export interface Binding extends RecordValue {
  id: string; projectId: string; projectName: string; lineId: string;
  /** Credentials and phone identities are sealed with field-specific AAD. */
  grant: string; phone: string; line: string; ownerDigest: string;
  kinId?: string; kinName?: string; voice: VoiceMode;
  voiceChoice?: string;
  messageCursor?: string;
  pendingMessageId?: string;
  activeCallId?: string;
  messagingEnabled?: boolean;
  scope?: RelayScope; connection?: string; recovery?: string;
  status: 'setup' | 'ready' | 'disconnecting' | 'disconnected' | 'paused';
  reason?: string; minutesLeft?: number; updatedAt: number;
  pairingGeneration: number;
  /** An ambiguously delivered turn blocks another main-chat send until reconciled. */
  kindroidBlockedTurnId?: string;
  pairing?: {
    appToken: string; tokenDigest: string; privateKey: string; publicKey: string;
    expiresAt: number; appInstanceId?: string; webhook?: string; webhookDigest?: string;
  };
  outbound?: OutboundPolicy;
}
export interface Setup extends RecordValue {
  id: string; createdAt: number; expiresAt: number; login?: string;
  loginStartedAt?: number; bindingId?: string; lastPollAt?: number;
}
export interface CallRecord extends RecordValue {
  id: string; bindingId: string; requestId: string; scope: RelayScope;
  createdAt: number; expiresAt: number;
  state: 'claimed' | 'preparing' | 'accepted' | 'active' | 'cleanup' | 'ended';
  terminal: boolean; roomName: string; roomDeleted?: boolean; decision?: string;
  callerDigest: string; reason?: string; endedAt?: number; preparing?: boolean;
  chertEnded?: boolean; direction: 'inbound' | 'outbound';
  kindroidTurnId?: string;
}
