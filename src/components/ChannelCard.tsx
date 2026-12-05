import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';

interface ChannelCardProps {
  channelName: string;
  isConnected: boolean;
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
  isConnected,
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
    <View style={[styles.card, someoneSpeaking && styles.cardSpeaking, mutedTalk && styles.cardMutedTalk]}>
      <View style={styles.headerRow}>
        <View style={styles.titleBlock}>
          <View style={styles.titleLine}>
            <View style={[styles.statusDot, someoneSpeaking ? styles.dotSpeaking : isConnected ? styles.dotConnected : styles.dotOffline, mutedTalk && styles.dotMutedTalk]} />
            <Text style={styles.channelName} numberOfLines={1}>{channelName}</Text>
            {someoneSpeaking && (
              <View style={[styles.speakingBadge, mutedTalk && styles.badgeMutedTalk]}>
                <Text style={[styles.speakingBadgeText, mutedTalk && styles.badgeTextMutedTalk]}>LIVE</Text>
              </View>
            )}
          </View>
          <Text style={styles.subLine} numberOfLines={1}>
            {someoneSpeaking
              ? `Speaking: ${speakingParticipants.join(', ')}`
              : `${participants.length} member${participants.length === 1 ? '' : 's'}`}
          </Text>
        </View>

        <View style={styles.headerActions}>
          <TouchableOpacity onPress={toggleParticipants} style={styles.infoBtn}>
            <Text style={styles.infoBtnText}>{showParticipants ? 'Hide' : `Users (${participants.length})`}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={onLeave} style={styles.leaveBtn}>
            <Text style={styles.leaveBtnText}>Leave</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.controlsRow}>
        <TouchableOpacity
          onPress={onToggleListen}
          style={[styles.controlBtn, isListening ? styles.listenActive : styles.controlMuted]}
        >
          <Text style={[styles.controlLabel, isListening ? styles.listenText : styles.mutedText]}>
            {isListening ? 'Audio On' : 'Audio Muted'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={onToggleBroadcast}
          onLongPress={onTalkStart}
          delayLongPress={250}
          onPressOut={onTalkEnd}
          accessibilityHint="Tap to toggle the mic, or hold to talk"
          style={[styles.controlBtn, isBroadcasting ? styles.micActive : styles.controlMuted]}
        >
          <Text style={[styles.controlLabel, isBroadcasting ? styles.micText : styles.mutedText]}>
            {isBroadcasting ? 'Mic Live' : 'Mic Muted · Hold to Talk'}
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
                  <View key={member} style={[styles.memberChip, isTalker && styles.memberChipSpeaking, isTalker && mutedTalk && styles.badgeMutedTalk]}>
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
    backgroundColor: '#161922',
    marginBottom: 14,
    padding: 18,
    borderRadius: 16,
    borderWidth: 1.5,
    borderColor: '#262C3A',
  },
  cardSpeaking: {
    borderColor: '#22C55E',
    backgroundColor: '#112219',
  },
  cardMutedTalk: {
    borderColor: '#007AFF',
    backgroundColor: '#000000',
  },
  dotMutedTalk: {
    backgroundColor: '#007AFF',
  },
  badgeMutedTalk: {
    backgroundColor: '#000000',
    borderColor: '#007AFF',
  },
  badgeTextMutedTalk: {
    color: '#007AFF',
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  titleBlock: {
    flex: 1,
    marginRight: 10,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  dotConnected: {
    backgroundColor: '#3B82F6',
  },
  dotSpeaking: {
    backgroundColor: '#22C55E',
  },
  dotOffline: {
    backgroundColor: '#6B7280',
  },
  channelName: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
    flexShrink: 1,
  },
  speakingBadge: {
    backgroundColor: '#14532D',
    borderWidth: 1,
    borderColor: '#22C55E',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  speakingBadgeText: {
    color: '#4ADE80',
    fontSize: 10,
    fontWeight: '800',
  },
  subLine: {
    color: '#9CA3AF',
    fontSize: 13,
    marginTop: 4,
    marginLeft: 19,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  infoBtn: {
    backgroundColor: '#222734',
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#323A4B',
  },
  infoBtnText: {
    color: '#D1D5DB',
    fontSize: 12,
    fontWeight: '600',
  },
  leaveBtn: {
    backgroundColor: '#3F161A',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#7F1D1D',
  },
  leaveBtnText: {
    color: '#FCA5A5',
    fontSize: 12,
    fontWeight: '700',
  },
  controlsRow: {
    flexDirection: 'row',
    gap: 12,
  },
  controlBtn: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    borderWidth: 1,
  },
  listenActive: {
    backgroundColor: '#172554',
    borderColor: '#3B82F6',
  },
  micActive: {
    backgroundColor: '#14532D',
    borderColor: '#22C55E',
  },
  controlMuted: {
    backgroundColor: '#1F242E',
    borderColor: '#333A48',
  },
  controlLabel: {
    fontSize: 14,
    fontWeight: '700',
  },
  listenText: {
    color: '#93C5FD',
  },
  micText: {
    color: '#4ADE80',
  },
  mutedText: {
    color: '#9CA3AF',
  },
  membersBox: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#262C3A',
  },
  emptyMembers: {
    color: '#6B7280',
    fontSize: 13,
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  memberChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: '#222734',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#323A4B',
  },
  memberChipSpeaking: {
    backgroundColor: '#14532D',
    borderColor: '#22C55E',
  },
  chipDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: '#6B7280',
  },
  chipDotSpeaking: {
    backgroundColor: '#4ADE80',
  },
  memberName: {
    color: '#E5E7EB',
    fontSize: 13,
    fontWeight: '600',
  },
  memberNameSpeaking: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
});
