import React from 'react';
import { View } from 'react-native';

export const WifiGatewayIcon: React.FC<{ active: boolean; color?: string }> = ({ active, color }) => {
  const strokeColor = color ?? (active ? '#34D399' : '#9CA3AF');
  return (
    <View style={{ width: 18, height: 15, alignItems: 'center', justifyContent: 'flex-end' }}>
      <View
        style={{
          position: 'absolute',
          top: 0,
          width: 18,
          height: 18,
          borderRadius: 9,
          borderWidth: 2,
          borderColor: strokeColor,
          borderBottomColor: 'transparent',
          borderLeftColor: 'transparent',
          borderRightColor: 'transparent',
        }}
      />
      <View
        style={{
          position: 'absolute',
          top: 4,
          width: 12,
          height: 12,
          borderRadius: 6,
          borderWidth: 2,
          borderColor: strokeColor,
          borderBottomColor: 'transparent',
          borderLeftColor: 'transparent',
          borderRightColor: 'transparent',
        }}
      />
      <View
        style={{
          width: 4,
          height: 4,
          borderRadius: 2,
          backgroundColor: strokeColor,
          marginBottom: 1,
        }}
      />
    </View>
  );
};

export const OfflineP2pIcon: React.FC<{ active: boolean }> = ({ active }) => {
  const strokeColor = active ? '#FBBF24' : '#9CA3AF';
  return (
    <View style={{ width: 18, height: 15, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }}>
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: strokeColor,
        }}
      />
      <View
        style={{
          width: 6,
          height: 2,
          backgroundColor: strokeColor,
          opacity: active ? 1 : 0.5,
        }}
      />
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          borderWidth: 1.5,
          borderColor: strokeColor,
          backgroundColor: active ? strokeColor : 'transparent',
        }}
      />
    </View>
  );
};
