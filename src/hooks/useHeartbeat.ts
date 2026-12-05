import { useEffect, useRef } from 'react';
import { Animated } from 'react-native';

/** The double-beat scale of the GW and P2P badges; rests at 1 while inactive. */
export function useHeartbeat(active: boolean): Animated.Value {
  const scale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!active) { scale.setValue(1); return; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(scale, { toValue: 1.12, duration: 140, useNativeDriver: true }),
      Animated.timing(scale, { toValue: 1.0, duration: 120, useNativeDriver: true }),
      Animated.timing(scale, { toValue: 1.09, duration: 140, useNativeDriver: true }),
      Animated.timing(scale, { toValue: 1.0, duration: 750, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [active, scale]);
  return scale;
}
