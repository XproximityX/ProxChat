import React from 'react';
import { View, StyleSheet } from 'react-native';

interface VoiceLogoProps {
  isActive?: boolean;
  size?: number;
}

export const VoiceLogo: React.FC<VoiceLogoProps> = ({ isActive = false, size = 38 }) => {
  const scale = size / 38;
  return (
    <View
      style={[
        styles.badge,
        {
          width: size,
          height: size,
          borderRadius: Math.round(11 * scale),
        },
        isActive && styles.badgeActive,
      ]}
    >
      <View style={styles.barsRow}>
        <View style={[styles.bar, { height: 10 * scale, width: 3 * scale }, isActive && styles.barActive]} />
        <View style={[styles.bar, { height: 18 * scale, width: 3 * scale }, isActive && styles.barActive]} />
        <View style={[styles.bar, styles.barCenter, { height: 22 * scale, width: 3.5 * scale }, isActive && styles.barActive]} />
        <View style={[styles.bar, { height: 15 * scale, width: 3 * scale }, isActive && styles.barActive]} />
        <View style={[styles.bar, { height: 9 * scale, width: 3 * scale }, isActive && styles.barActive]} />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  badge: {
    backgroundColor: '#172554',
    borderWidth: 1.5,
    borderColor: '#3B82F6',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#3B82F6',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 4,
  },
  badgeActive: {
    backgroundColor: '#14532D',
    borderColor: '#22C55E',
    shadowColor: '#22C55E',
  },
  barsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2.5,
  },
  bar: {
    backgroundColor: '#60A5FA',
    borderRadius: 2,
  },
  barCenter: {
    backgroundColor: '#93C5FD',
  },
  barActive: {
    backgroundColor: '#4ADE80',
  },
});
