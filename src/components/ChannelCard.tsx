import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';

interface ChannelCardProps {
  channelName: string;
  /** Region, category and sub-categories of the channel. */
  subtitle: string;
  focused: boolean;
  onFocus: () => void;
  isListening: boolean;
  isBroadcasting: boolean;
  onToggleListen: () => void;
  onToggleBroadcast: () => void;
  /** Push to talk: the mic button is being held / was let go. */
  onTalkStart: () => void;
  onTalkEnd: () => void;
  onLeave: () => void;
  participants: string[];
  speakingParticipants: string[];
  selfName: string;
  showParticipants: boolean;
  toggleParticipants: () => void;
}

export const ChannelCard: React.FC<ChannelCardProps> = ({
  channelName,
  subtitle,
  focused,
  onFocus,
  isListening,
  isBroadcasting,
  onToggleListen,
  onToggleBroadcast,
  onTalkStart,
  onTalkEnd,
  onLeave,
  participants,
  speakingParticipants,
  selfName,
  showParticipants,
  toggleParticipants,
}) => {
  const someoneSpeaking = speakingParticipants.length > 0;
  // Blue: someone else talks on a channel whose audio is muted here. Green: audible, or our own voice.
  const mutedTalk = !isListening && speakingParticipants.some((p) => p !== selfName);

  return (
    <View style={[styles.card, focused && styles.cardFocused, someoneSpeaking && styles.cardSpeaking, mutedTalk && styles.cardMutedTalk]}>
      <View style={styles.headerRow}>
        <TouchableOpacity onPress={onFocus} style={styles.titleBlock} accessibilityLabel={`Focus ${channelName}`} accessibilityState={{ selected: focused }}>
          <View style={[styles.statusDot, someoneSpeaking && styles.dotSpeaking, mutedTalk && styles.dotMutedTalk]} />
          <View style={styles.titleText}>
            <Text style={styles.channelName} numberOfLines={1}>{channelName}</Text>
            <Text style={[styles.subLine, focused && styles.subLineFocused, someoneSpeaking && styles.subLineSpeaking, mutedTalk && styles.subLineMutedTalk]} numberOfLines={1}>
              {someoneSpeaking ? `Speaking: ${speakingParticipants.join(', ')}` : subtitle}
            </Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity onPress={toggleParticipants} style={[styles.pill, showParticipants && styles.pillOn]} accessibilityState={{ expanded: showParticipants }}>
          <Text style={styles.pillText}>Users ({participants.length})</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={onLeave} style={[styles.pill, styles.leavePill]} accessibilityLabel={`Leave ${channelName}`}>
          <Text style={styles.leaveText}>Leave</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.controlsRow}>
        <TouchableOpacity
          onPress={onToggleListen}
          style={[styles.controlBtn, isListening && styles.listenActive]}
          accessibilityState={{ selected: isListening }}
        >
          <Text style={[styles.controlLabel, isListening && styles.listenText]}>
            {isListening ? 'Speaker' : 'Speaker Off'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={onToggleBroadcast}
          onLongPress={onTalkStart}
          delayLongPress={250}
          onPressOut={onTalkEnd}
          accessibilityHint="Tap to toggle the mic, or hold to talk"
          style={[styles.controlBtn, styles.micBtn, isBroadcasting && styles.micActive]}
        >
          <Text style={[styles.controlLabel, isBroadcasting && styles.micText]}>
            {isBroadcasting ? 'Mic Live' : 'Hold to Talk'}
          </Text>
        </TouchableOpacity>
      </View>

      {showParticipants && (
        <View style={styles.membersBox}>
          {participants.length === 0 ? (
            <Text style={styles.emptyMembers}>No other users in channel</Text>
          ) : (
            <View style={styles.chipsWrap}>
              {participants.map((member) => {
                const isTalker = speakingParticipants.includes(member);
                return (
                  <View key={member} style={[styles.memberChip, isTalker && styles.memberChipSpeaking, isTalker && mutedTalk && styles.chipMutedTalk]}>
                    <View style={[styles.chipDot, isTalker && styles.chipDotSpeaking, isTalker && mutedTalk && styles.dotMutedTalk]} />
                    <Text style={[styles.memberName, isTalker && styles.memberNameSpeaking]}>{member}</Text>
                  </View>
                );
              })}
            </View>
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface1,
    padding: space.md,
    gap: space.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
  cardFocused: { borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  cardSpeaking: { borderColor: colors.success, backgroundColor: colors.successSoft },
  cardMutedTalk: { borderColor: colors.mutedTalk, backgroundColor: colors.bg },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  titleBlock: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm },
  titleText: { flex: 1, minWidth: 0 },
  statusDot: { width: 8, height: 8, borderRadius: radius.pill, backgroundColor: colors.accent },
  dotSpeaking: { backgroundColor: colors.success },
  dotMutedTalk: { backgroundColor: colors.mutedTalk },
  channelName: { color: colors.text, fontSize: 15, fontWeight: '700' },
  subLine: { color: colors.textDim, fontSize: 11, marginTop: 1 },
  subLineFocused: { color: colors.accentText },
  subLineSpeaking: { color: colors.successText },
  subLineMutedTalk: { color: colors.mutedTalk },
  pill: {
    height: 28,
    justifyContent: 'center',
    paddingHorizontal: space.sm,
    borderRadius: radius.pill,
    borderWidth: hairline,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface2,
  },
  pillOn: { borderColor: colors.accent },
  pillText: { color: colors.textSecondary, fontSize: 11, fontWeight: '600', ...tabular },
  leavePill: { borderColor: colors.dangerBorder, backgroundColor: colors.dangerSoft },
  leaveText: { color: colors.dangerText, fontSize: 11, fontWeight: '700' },
  controlsRow: { flexDirection: 'row', gap: space.sm },
  controlBtn: {
    flex: 1,
    height: size.compact,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: hairline,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface2,
  },
  micBtn: { flex: 1.6 },
  listenActive: { backgroundColor: colors.accentSoft, borderColor: colors.accent },
  micActive: { backgroundColor: colors.successSoft, borderColor: colors.success },
  controlLabel: { color: colors.textMuted, fontSize: 13, fontWeight: '700' },
  listenText: { color: colors.accentText },
  micText: { color: colors.successText },
  membersBox: { paddingTop: space.sm, borderTopWidth: hairline, borderTopColor: colors.borderStrong },
  emptyMembers: { color: colors.textDim, fontSize: 12 },
  chipsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  memberChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    backgroundColor: colors.surface2,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.pill,
    borderWidth: hairline,
    borderColor: colors.borderStrong,
  },
  memberChipSpeaking: { backgroundColor: colors.successSoft, borderColor: colors.success },
  chipMutedTalk: { backgroundColor: colors.bg, borderColor: colors.mutedTalk },
  chipDot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.textDim },
  chipDotSpeaking: { backgroundColor: colors.successText },
  memberName: { color: colors.textSecondary, fontSize: 12, fontWeight: '600' },
  memberNameSpeaking: { color: colors.text, fontWeight: '700' },
});
