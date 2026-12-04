import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, NativeEventEmitter, NativeModules, GestureResponderEvent } from 'react-native';
import { MIC_TRIM_LIMIT_DB } from '../hooks/useMicTrim';

interface VadControlsProps {
  trimDb: number;
  onChangeTrim: (db: number) => void;
  micLive: boolean;
  isSpeaking: boolean;
  noiseCancellation: boolean;
  onToggleNoiseCancellation: () => void;
  audioRoute: 'speaker' | 'earpiece';
  onToggleAudioRoute: () => void;
}

interface GateLevel {
  open: boolean;
  db: number;
  floorDb: number;
  thresholdDb: number;
}

/** Bottom of the meter; the top is 0 dBFS. */
const METER_MIN_DB = -70;
const meterPct = (db: number) => Math.max(0, Math.min(100, (1 - db / METER_MIN_DB) * 100));

/** Subscribes here, not on the screen: only the open panel re-renders 10x per second. */
const LevelMeter: React.FC<{ micLive: boolean }> = ({ micLive }) => {
  const [level, setLevel] = useState<GateLevel | null>(null);
  useEffect(() => {
    if (!NativeModules.MeshNearbyModule) return;
    let stale: ReturnType<typeof setTimeout> | null = null;
    const sub = new NativeEventEmitter(NativeModules.MeshNearbyModule).addListener('MeshTxGate', (...args: readonly Object[]) => {
      const evt = args[0] as GateLevel;
      setLevel(evt);
      if (stale) clearTimeout(stale);
      stale = setTimeout(() => setLevel(null), 600);
    });
    return () => {
      sub.remove();
      if (stale) clearTimeout(stale);
    };
  }, []);

  return (
    <View style={styles.meter}>
      <View style={styles.meterTrack}>
        {level && (
          <>
            <View style={[styles.meterFill, level.open && styles.meterFillOpen, { width: `${meterPct(level.db)}%` }]} />
            <View style={[styles.marker, { left: `${meterPct(level.thresholdDb)}%` }]} />
          </>
        )}
      </View>
      <Text style={styles.readout}>
        {level
          ? `Mic ${Math.round(level.db)}  ·  Gate ${Math.round(level.thresholdDb)}  ·  Ambient ${Math.round(level.floorDb)} dBFS`
          : micLive
            ? 'No level yet (needs the BLE mesh on)'
            : 'Unmute the mic to see live levels'}
      </Text>
    </View>
  );
};

export const VadControls: React.FC<VadControlsProps> = ({
  trimDb,
  onChangeTrim,
  micLive,
  isSpeaking,
  noiseCancellation,
  onToggleNoiseCancellation,
  audioRoute,
  onToggleAudioRoute,
}) => {
  const width = useRef(0);
  const change = (db: number) => onChangeTrim(Math.max(-MIC_TRIM_LIMIT_DB, Math.min(MIC_TRIM_LIMIT_DB, Math.round(db))));
  const touch = (e: GestureResponderEvent) => {
    if (width.current > 0) change((e.nativeEvent.locationX / width.current) * 2 * MIC_TRIM_LIMIT_DB - MIC_TRIM_LIMIT_DB);
  };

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

      <LevelMeter micLive={micLive} />

      <View style={styles.trimHeader}>
        <Text style={styles.trimLabel}>Mic Sensitivity Trim</Text>
        <TouchableOpacity onPress={() => change(0)} hitSlop={8}>
          <Text style={styles.valueText}>{trimDb === 0 ? '0 dB Auto' : `${trimDb > 0 ? '+' : ''}${trimDb} dB · Reset`}</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.sliderRow}>
        <TouchableOpacity onPress={() => change(trimDb - 1)} style={styles.stepBtn} accessibilityLabel="Less sensitive">
          <Text style={styles.stepText}>−</Text>
        </TouchableOpacity>

        <View
          style={styles.slider}
          onLayout={(e) => { width.current = e.nativeEvent.layout.width; }}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderTerminationRequest={() => false}
          onResponderGrant={touch}
          onResponderMove={touch}
        >
          {/* No touch targets inside, so that locationX is always relative to the slider. */}
          <View pointerEvents="none" style={styles.barTrack}>
            <View style={[styles.barFill, { width: `${((trimDb + MIC_TRIM_LIMIT_DB) / (2 * MIC_TRIM_LIMIT_DB)) * 100}%` }]} />
          </View>
          <View
            pointerEvents="none"
            style={[styles.thumb, { left: `${((trimDb + MIC_TRIM_LIMIT_DB) / (2 * MIC_TRIM_LIMIT_DB)) * 100}%` }]}
          />
        </View>

        <TouchableOpacity onPress={() => change(trimDb + 1)} style={styles.stepBtn} accessibilityLabel="More sensitive">
          <Text style={styles.stepText}>+</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#000000',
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
  meter: {
    marginBottom: 10,
  },
  meterTrack: {
    height: 10,
    backgroundColor: '#1F2937',
    borderRadius: 3,
    overflow: 'hidden',
  },
  meterFill: {
    height: '100%',
    backgroundColor: '#6B7280',
  },
  meterFillOpen: {
    backgroundColor: '#22C55E',
  },
  marker: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 2,
    backgroundColor: '#F59E0B',
  },
  readout: {
    color: '#9CA3AF',
    fontSize: 11,
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  trimHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  trimLabel: {
    color: '#F3F4F6',
    fontSize: 12,
    fontWeight: '600',
  },
  slider: {
    flex: 1,
    height: 28,
    justifyContent: 'center',
  },
  barTrack: {
    height: 6,
    backgroundColor: '#1F2937',
    borderRadius: 3,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    backgroundColor: '#3B82F6',
  },
  thumb: {
    position: 'absolute',
    width: 16,
    height: 16,
    marginLeft: -8,
    borderRadius: 8,
    backgroundColor: '#FFFFFF',
  },
  valueText: {
    color: '#D1D5DB',
    fontSize: 12,
    fontWeight: '600',
  },
});
