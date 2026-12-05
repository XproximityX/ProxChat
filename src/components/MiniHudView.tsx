import React from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet } from 'react-native';
import { ChannelState } from '../types/channel';
import { VoiceLogo } from './VoiceLogo';
import { colors, radius, tabular } from '../theme/tokens';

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
    backgroundColor: colors.bg,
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
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
  },
  subtitle: {
    ...tabular,
    color: colors.textMuted,
    fontSize: 12,
  },
  expandBtn: {
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  expandText: {
    color: colors.textSecondary,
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
    backgroundColor: colors.surface1,
    padding: 24,
    borderRadius: radius.md,
    alignItems: 'center',
  },
  emptyText: {
    color: colors.textDim,
    fontSize: 14,
  },
  miniCard: {
    backgroundColor: colors.surface1,
    borderRadius: radius.md,
    padding: 14,
    borderWidth: 2,
    borderColor: colors.borderSubtle,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  miniCardSpeaking: {
    borderColor: colors.success,
    backgroundColor: colors.successSoft,
  },
  miniCardMutedTalk: {
    borderColor: colors.mutedTalk,
    backgroundColor: colors.bg,
  },
  dotMutedTalk: {
    backgroundColor: colors.mutedTalk,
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
    backgroundColor: colors.borderStrong,
  },
  dotSpeaking: {
    backgroundColor: colors.success,
  },
  channelName: {
    ...tabular,
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
  },
  speakersLine: {
    color: colors.textMuted,
    fontSize: 12,
    marginTop: 2,
  },
  micPill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.sm,
  },
  micPillLive: {
    backgroundColor: colors.successSoft,
  },
  micPillMuted: {
    backgroundColor: colors.borderStrong,
  },
  micPillText: {
    color: colors.text,
    fontSize: 11,
    fontWeight: '700',
  },
  controlsDock: {
    gap: 10,
    paddingTop: 12,
  },
  bigBtn: {
    paddingVertical: 20,
    borderRadius: radius.md,
    alignItems: 'center',
    borderWidth: 1.5,
  },
  bigBtnText: {
    color: colors.text,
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
    borderRadius: radius.md,
    alignItems: 'center',
    borderWidth: 1,
  },
  halfBtnText: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '700',
  },
  btnSuccess: {
    backgroundColor: colors.successSoft,
    borderColor: colors.success,
  },
  btnDanger: {
    backgroundColor: colors.dangerSoft,
    borderColor: colors.danger,
  },
  btnPrimary: {
    backgroundColor: colors.accentFill,
    borderColor: colors.accent,
  },
  btnNeutral: {
    backgroundColor: colors.surface2,
    borderColor: colors.borderStrong,
  },
});
