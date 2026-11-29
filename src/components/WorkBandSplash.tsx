import React, { useEffect, useRef } from 'react';
import { Animated, Image } from 'react-native';

const workbandBg = require('../assets/workband_splash.png');

export const WorkBandSplash: React.FC<{ onFinish: () => void }> = ({ onFinish }) => {
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const timer = setTimeout(() => {
      Animated.timing(opacity, {
        toValue: 0,
        duration: 500,
        useNativeDriver: true,
      }).start(() => onFinish());
    }, 4500);

    return () => clearTimeout(timer);
  }, [onFinish, opacity]);

  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: '#000000',
        zIndex: 9999,
        opacity,
      }}
    >
      <Image
        source={workbandBg}
        resizeMode="cover"
        style={{ width: '100%', height: '100%' }}
      />
    </Animated.View>
  );
};
