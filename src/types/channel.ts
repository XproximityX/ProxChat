export interface ChannelState {
  id: string;
  name: string;
  createdAt: Date;
  lastMessageAt?: Date;
  memberCount: number;
  isMuted: boolean;
  isListening: boolean;
  activeSpeakers: string[];
  showParticipants: boolean;
}

export interface VoiceConfig {
  bitrateKbps: number;
  sampleRateHz: number;
  opusDtxEnabled: boolean;
  opusFecEnabled: boolean;
}