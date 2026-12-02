import React from 'react';
import { ImageSourcePropType, View } from 'react-native';

interface AnimatedWorkBandBgProps {
  children: React.ReactNode;
  scrimOpacity?: number;
  source?: ImageSourcePropType;
}

export const AnimatedWorkBandBg: React.FC<AnimatedWorkBandBgProps> = ({ children }) => {
  return (
    <View style={{ flex: 1, backgroundColor: '#000000' }}>
      {children}
    </View>
  );
};
