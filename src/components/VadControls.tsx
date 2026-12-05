import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';

interface VadControlsProps {
  vadThreshold: number;
  setVadThreshold: (val: number) => void;
  isSpeaking: boolean;
  noiseCancellation: boolean;
  onToggleNoiseCancellation: () => void;
  audioRoute: 'speaker' | 'earpiece';
  onToggleAudioRoute: () => void;
}

const PRESETS = [
  { label: 'Sensitive', value: 0.2 },
  { label: 'Balanced', value: 0.5 },
  { label: 'Strict', value: 0.8 },
];

export const VadControls: React.FC<VadControlsProps> = ({
  vadThreshold,
  setVadThreshold,
  isSpeaking,
  noiseCancellation,
  onToggleNoiseCancellation,
  audioRoute,
  onToggleAudioRoute,
}) => {
  const stepDown = () => setVadThreshold(Math.max(0.05, Number((vadThreshold - 0.05).toFixed(2))));
  const stepUp = () => setVadThreshold(Math.min(0.95, Number((vadThreshold + 0.05).toFixed(2))));

  return (
    <View style={[styles.container, isSpeaking && styles.containerSpeaking]}>
      <View style={styles.topRow}>
        <View style={styles.statusGroup}>
          <View style={[styles.dot, isSpeaking && styles.dotSpeaking]} />
          <Text style={styles.title}>VAD Gate</Text>
          <Text style={[styles.statusBadge, isSpeaking && styles.statusBadgeSpeaking]}>
            {isSpeaking ? 'ACTIVE' : 'IDLE'}
          </Text>
        </View>

        <TouchableOpacity
          onPress={onToggleNoiseCancellation}
          style={[styles.ncBtn, noiseCancellation ? styles.ncBtnOn : styles.ncBtnOff]}
        >
          <Text style={[styles.ncText, noiseCancellation ? styles.ncTextOn : styles.ncTextOff]}>
            Noise Cancel: {noiseCancellation ? 'ON' : 'OFF'}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.outputRow}>
        <Text style={styles.trimLabel}>Audio Output</Text>
        <TouchableOpacity
          onPress={onToggleAudioRoute}
          accessibilityLabel="Switch speaker or earpiece"
          style={[styles.ncBtn, audioRoute === 'speaker' ? styles.ncBtnOn : styles.ncBtnOff]}
        >
          <Text style={[styles.ncText, audioRoute === 'speaker' ? styles.ncTextOn : styles.ncTextOff]}>
            {audioRoute === 'speaker' ? 'Speaker' : 'Earpiece'}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.sliderRow}>
        <TouchableOpacity onPress={stepDown} style={styles.stepBtn}>
          <Text style={styles.stepText}>−</Text>
        </TouchableOpacity>

        <View style={styles.barWrap}>
          <View style={styles.barTrack}>
            <View style={[styles.barFill, { width: `${Math.round(vadThreshold * 100)}%` }]} />
          </View>
          <Text style={styles.valueText}>{Math.round(vadThreshold * 100)}%</Text>
        </View>

        <TouchableOpacity onPress={stepUp} style={styles.stepBtn}>
          <Text style={styles.stepText}>+</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.presetRow}>
        {PRESETS.map((p) => {
          const active = Math.abs(vadThreshold - p.value) < 0.03;
          return (
            <TouchableOpacity
              key={p.label}
              onPress={() => setVadThreshold(p.value)}
              style={[styles.presetBtn, active && styles.presetBtnActive]}
            >
              <Text style={[styles.presetText, active && styles.presetTextActive]}>{p.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#1A1D24',
    marginHorizontal: 16,
    marginTop: 4,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2A2F3A',
  },
  containerSpeaking: {
    borderColor: '#22C55E',
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  statusGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#4B5563',
  },
  dotSpeaking: {
    backgroundColor: '#22C55E',
  },
  title: {
    color: '#F3F4F6',
    fontSize: 13,
    fontWeight: '700',
  },
  statusBadge: {
    color: '#9CA3AF',
    backgroundColor: '#262B36',
    fontSize: 10,
    fontWeight: '700',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  statusBadgeSpeaking: {
    color: '#4ADE80',
    backgroundColor: '#14532D',
  },
  trimLabel: {
    color: '#9CA3AF',
    fontSize: 11,
    fontWeight: '700',
  },
  outputRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  ncBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  ncBtnOn: {
    backgroundColor: '#1E3A8A',
    borderColor: '#3B82F6',
  },
  ncBtnOff: {
    backgroundColor: '#262B36',
    borderColor: '#4B5563',
  },
  ncText: {
    fontSize: 11,
    fontWeight: '700',
  },
  ncTextOn: {
    color: '#93C5FD',
  },
  ncTextOff: {
    color: '#9CA3AF',
  },
  sliderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 8,
  },
  stepBtn: {
    width: 30,
    height: 28,
    borderRadius: 6,
    backgroundColor: '#262B36',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  barWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  barTrack: {
    flex: 1,
    height: 6,
    backgroundColor: '#0F1115',
    borderRadius: 3,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    backgroundColor: '#3B82F6',
    borderRadius: 3,
  },
  valueText: {
    color: '#D1D5DB',
    fontSize: 12,
    fontWeight: '600',
    width: 36,
    textAlign: 'right',
  },
  presetRow: {
    flexDirection: 'row',
    gap: 8,
  },
  presetBtn: {
    flex: 1,
    paddingVertical: 5,
    borderRadius: 6,
    backgroundColor: '#111318',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#262B36',
  },
  presetBtnActive: {
    backgroundColor: '#1E293B',
    borderColor: '#3B82F6',
  },
  presetText: {
    color: '#9CA3AF',
    fontSize: 11,
    fontWeight: '600',
  },
  presetTextActive: {
    color: '#60A5FA',
    fontWeight: '700',
  },
});
