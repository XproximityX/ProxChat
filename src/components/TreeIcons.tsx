/** Server Browser icons, drawn with views: folders hold things, speakers are voice channels you can join. */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors } from '../theme/tokens';

export type SpeakerState = 'talking' | 'silent' | 'empty';

export const speakerState = (talking: boolean, users: number): SpeakerState =>
  talking ? 'talking' : users > 0 ? 'silent' : 'empty';

const SPEAKER_COLOR: Record<SpeakerState, string> = { talking: colors.success, silent: colors.warn, empty: colors.text };
const SPEAKER_LABEL: Record<SpeakerState, string> = { talking: 'Someone is talking', silent: 'Connected, silent', empty: 'Empty' };

export const SpeakerIcon: React.FC<{ state: SpeakerState }> = ({ state }) => {
  const color = SPEAKER_COLOR[state];
  return (
    <View style={styles.speaker} accessible accessibilityRole="image" accessibilityLabel={SPEAKER_LABEL[state]}>
      <View style={[styles.magnet, { backgroundColor: color }]} />
      <View style={[styles.cone, { borderRightColor: color }]} />
      <View style={styles.waves}>
        {state !== 'empty' && <View style={[styles.wave, { borderRightColor: color }]} />}
        {state === 'talking' && <View style={[styles.wave, styles.waveFar, { borderRightColor: color }]} />}
      </View>
    </View>
  );
};

/** Expand/collapse chevron and folder of a category, server or sub-category row. */
export const FolderBadge: React.FC<{ open: boolean }> = ({ open }) => (
  <View style={styles.badge}>
    <Text style={styles.chevron}>{open ? '▾' : '▸'}</Text>
    <View style={styles.folder}>
      <View style={[styles.folderTab, { borderColor: open ? colors.gold : colors.folderOutline }]} />
      <View style={[styles.folderBody, { borderColor: open ? colors.gold : colors.folderOutline }]} />
      {open && <View style={styles.folderFlap} />}
    </View>
  </View>
);

const styles = StyleSheet.create({
  speaker: { width: 22, height: 18, flexDirection: 'row', alignItems: 'center' },
  magnet: { width: 4, height: 7, borderRadius: 1 },
  cone: { width: 0, height: 0, marginLeft: -2, borderTopWidth: 8, borderBottomWidth: 8, borderRightWidth: 9, borderTopColor: 'transparent', borderBottomColor: 'transparent' },
  waves: { width: 11, height: 18, justifyContent: 'center' },
  wave: { position: 'absolute', left: -5, width: 10, height: 10, borderRadius: 5, borderWidth: 1.5, borderColor: 'transparent' },
  waveFar: { left: -6, width: 16, height: 16, borderRadius: 8 },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  chevron: { color: colors.folderOutline, fontSize: 13, width: 11 },
  folder: { width: 17, height: 14 },
  folderTab: { width: 8, height: 4, marginBottom: -1.5, borderWidth: 1.5, borderBottomWidth: 0, borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  folderBody: { width: 17, height: 11, borderWidth: 1.5, borderRadius: 2, borderTopLeftRadius: 0 },
  // The front of an open folder, leaning out over its back.
  folderFlap: { position: 'absolute', left: 2, bottom: 0, width: 16, height: 7, borderWidth: 1.5, borderRadius: 1.5, borderColor: colors.gold, backgroundColor: colors.bg, transform: [{ skewX: '-20deg' }] },
});
