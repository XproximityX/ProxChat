import React from 'react';
import { Image, ImageSourcePropType, StyleSheet, View } from 'react-native';

const workbandBg = require('../assets/workband_bg.png');

interface AnimatedWorkBandBgProps {
  children: React.ReactNode;
  scrimOpacity?: number;
  source?: ImageSourcePropType;
}

export const AnimatedWorkBandBg: React.FC<AnimatedWorkBandBgProps> = ({
  children,
  scrimOpacity = 0.36,
  source = workbandBg,
}) => {
  return (
    <View style={styles.root}>
      <Image source={source} resizeMode="cover" style={styles.bgImage} />
      <View style={[styles.content, { backgroundColor: `rgba(6, 10, 18, ${scrimOpacity})` }]}>
        {children}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#000000',
    overflow: 'hidden',
  },
  bgImage: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: '100%',
    height: '100%',
  },
  content: {
    flex: 1,
  },
});
