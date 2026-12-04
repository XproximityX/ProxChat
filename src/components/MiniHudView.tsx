import React from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet } from 'react-native';
import { ChannelState } from '../types/channel';
import { VoiceLogo } from './VoiceLogo';

interface MiniHudViewProps {
  username: string;
  channels: ChannelState[];
  speakingUsers: Record<string, string[]>;
  isSpeaking: boolean;
  audioRoute: 'speaker' | 'earpiece';
  onToggleAudioRoute: () => void;
  onToggleAllListening: () => void;
  onToggleAllBroadcasting: () => void;
  onToggleChannelBroadcast: (name: string) => void;
  onExitMini: () => void;
}

export const MiniHudView: React.FC<MiniHudViewProps> = ({
  username,
  channels,
  speakingUsers,
  isSpeaking,
  audioRoute,
  onToggleAudioRoute,
  onToggleAllListening,
  onToggleAllBroadcasting,
  onToggleChannelBroadcast,
  onExitMini,
}) => {
  const isAllAudioMuted = channels.length > 0 && channels.every((c) => !c.isListening);
  const isAllMicsMuted = channels.length > 0 && channels.every((c) => c.isMuted);

  return (
    <View style={styles.container}>
      <View style={styles.topBar}>
        <View style={styles.brandRow}>
          <VoiceLogo isActive={isSpeaking} size={34} />
          <View>
            <Text style={styles.title}>Voice Comms • Mini HUD</Text>
            <Text style={styles.subtitle}>
              {username} • {channels.length} channel{channels.length === 1 ? '' : 's'}
            </Text>
          </View>
        </View>

        <TouchableOpacity onPress={onExitMini} style={styles.expandBtn}>
          <Text style={styles.expandText}>Full View</Text>
        </TouchableOpacity>
      </View>

      <ScrollView style={styles.channelList} contentContainerStyle={styles.channelListContent}>
        {channels.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>No active voice channels</Text>
          </View>
        ) : (
          channels.map((ch) => {
            const activeTalkers = speakingUsers[ch.name] ?? [];
            const someoneTalking = activeTalkers.length > 0;
            const mutedTalk = !ch.isListening && activeTalkers.some((t) => t !== username);
            return (
              <TouchableOpacity
                key={ch.id}
                onPress={() => onToggleChannelBroadcast(ch.name)}
                style={[styles.miniCard, someoneTalking && styles.miniCardSpeaking, mutedTalk && styles.miniCardMutedTalk]}
              >
                <View style={styles.miniCardLeft}>
                  <View style={[styles.dot, someoneTalking && styles.dotSpeaking, mutedTalk && styles.dotMutedTalk]} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.channelName} numberOfLines={1}>
                      {ch.name} ({ch.memberCount})
                    </Text>
                    <Text style={styles.speakersLine} numberOfLines={1}>
                      {someoneTalking
                        ? `Speaking: ${activeTalkers.join(', ')}`
                        : ch.isListening
                        ? 'Listening • Idle'
                        : 'Audio Muted'}
                    </Text>
                  </View>
                </View>

                <View style={[styles.micPill, !ch.isMuted ? styles.micPillLive : styles.micPillMuted]}>
                  <Text style={styles.micPillText}>{!ch.isMuted ? 'MIC ON' : 'MUTED'}</Text>
                </View>
              </TouchableOpacity>
            );
          })
        )}
      </ScrollView>

      <View style={styles.controlsDock}>
        <TouchableOpacity
          onPress={onToggleAllBroadcasting}
          style={[styles.bigBtn, isAllMicsMuted ? styles.btnDanger : styles.btnSuccess]}
        >
          <Text style={styles.bigBtnText}>{isAllMicsMuted ? 'UNMUTE MIC' : 'MUTE MIC'}</Text>
        </TouchableOpacity>

        <View style={styles.secondaryRow}>
          <TouchableOpacity
            onPress={onToggleAllListening}
            style={[styles.halfBtn, isAllAudioMuted ? styles.btnDanger : styles.btnNeutral]}
          >
            <Text style={styles.halfBtnText}>{isAllAudioMuted ? 'UNMUTE ALL' : 'MUTE ALL'}</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={onToggleAudioRoute}
            style={[styles.halfBtn, audioRoute === 'speaker' ? styles.btnPrimary : styles.btnNeutral]}
          >
            <Text style={styles.halfBtnText}>
              {audioRoute === 'speaker' ? 'SPEAKER' : 'EARPIECE'}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000000',
    paddingTop: 48,
    paddingHorizontal: 16,
    paddingBottom: 24,
    justifyContent: 'space-between',
  },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  title: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  subtitle: {
    color: '#9CA3AF',
    fontSize: 12,
  },
  expandBtn: {
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#334155',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  expandText: {
    color: '#E2E8F0',
    fontSize: 12,
    fontWeight: '700',
  },
  channelList: {
    flex: 1,
  },
  channelListContent: {
    gap: 10,
  },
  emptyBox: {
    backgroundColor: '#14171F',
    padding: 24,
    borderRadius: 12,
    alignItems: 'center',
  },
  emptyText: {
    color: '#6B7280',
    fontSize: 14,
  },
  miniCard: {
    backgroundColor: '#151821',
    borderRadius: 12,
    padding: 14,
    borderWidth: 2,
    borderColor: '#262B36',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  miniCardSpeaking: {
    borderColor: '#22C55E',
    backgroundColor: '#0F2419',
  },
  miniCardMutedTalk: {
    borderColor: '#007AFF',
    backgroundColor: '#000000',
  },
  dotMutedTalk: {
    backgroundColor: '#007AFF',
  },
  miniCardLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    marginRight: 10,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#4B5563',
  },
  dotSpeaking: {
    backgroundColor: '#22C55E',
  },
  channelName: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  speakersLine: {
    color: '#9CA3AF',
    fontSize: 12,
    marginTop: 2,
  },
  micPill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  micPillLive: {
    backgroundColor: '#14532D',
  },
  micPillMuted: {
    backgroundColor: '#374151',
  },
  micPillText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  controlsDock: {
    gap: 10,
    paddingTop: 12,
  },
  bigBtn: {
    paddingVertical: 20,
    borderRadius: 14,
    alignItems: 'center',
    borderWidth: 1.5,
  },
  bigBtnText: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: 0.6,
  },
  secondaryRow: {
    flexDirection: 'row',
    gap: 10,
  },
  halfBtn: {
    flex: 1,
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
    borderWidth: 1,
  },
  halfBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  btnSuccess: {
    backgroundColor: '#15803D',
    borderColor: '#22C55E',
  },
  btnDanger: {
    backgroundColor: '#991B1B',
    borderColor: '#EF4444',
  },
  btnPrimary: {
    backgroundColor: '#1D4ED8',
    borderColor: '#3B82F6',
  },
  btnNeutral: {
    backgroundColor: '#1E293B',
    borderColor: '#334155',
  },
});
