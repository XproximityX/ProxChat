import React from 'react';
import { View } from 'react-native';

export const WifiGatewayIcon: React.FC<{ active: boolean; color?: string }> = ({ active, color }) => {
  const c = color ?? (active ? '#34D399' : '#9CA3AF');
  return (
    <View style={{ width: 18, height: 15, alignItems: 'center', justifyContent: 'flex-end' }}>
      <View style={{ position: 'absolute', top: 0, width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: c, borderBottomColor: 'transparent', borderLeftColor: 'transparent', borderRightColor: 'transparent' }} />
      <View style={{ position: 'absolute', top: 4, width: 12, height: 12, borderRadius: 6, borderWidth: 2, borderColor: c, borderBottomColor: 'transparent', borderLeftColor: 'transparent', borderRightColor: 'transparent' }} />
      <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: c, marginBottom: 1 }} />
    </View>
  );
};

export const MicIcon: React.FC<{ color: string }> = ({ color }) => (
  <View style={{ width: 18, height: 20, alignItems: 'center' }}>
    <View style={{ width: 8, height: 12, borderRadius: 4, backgroundColor: color }} />
    <View style={{ position: 'absolute', top: 6, width: 14, height: 9, borderWidth: 2, borderTopWidth: 0, borderColor: color, borderBottomLeftRadius: 7, borderBottomRightRadius: 7 }} />
    <View style={{ position: 'absolute', top: 15, width: 2, height: 4, backgroundColor: color }} />
    <View style={{ position: 'absolute', top: 18, width: 10, height: 2, borderRadius: 1, backgroundColor: color }} />
  </View>
);

export const PeopleIcon: React.FC<{ color: string }> = ({ color }) => (
  <View style={{ width: 22, height: 18, flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center', gap: 2 }}>
    {[1, 0.8].map((scale) => (
      <View key={scale} style={{ alignItems: 'center', gap: 2 }}>
        <View style={{ width: 8 * scale, height: 8 * scale, borderRadius: 4 * scale, backgroundColor: color }} />
        <View style={{ width: 11 * scale, height: 7 * scale, borderTopLeftRadius: 6, borderTopRightRadius: 6, backgroundColor: color }} />
      </View>
    ))}
  </View>
);

export const OfflineP2pIcon: React.FC<{ active: boolean; color?: string }> = ({ active, color }) => {
  const c = color ?? (active ? '#FBBF24' : '#9CA3AF');
  return (
    <View style={{ width: 18, height: 15, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c }} />
      <View style={{ width: 6, height: 2, backgroundColor: c, opacity: active ? 1 : 0.5 }} />
      <View style={{ width: 6, height: 6, borderRadius: 3, borderWidth: 1.5, borderColor: c, backgroundColor: active ? c : 'transparent' }} />
    </View>
  );
};