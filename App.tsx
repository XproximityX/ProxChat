import React, { useState } from 'react';
import { StatusBar, View } from 'react-native';
import { registerGlobals } from '@livekit/react-native';
import { HomeScreen } from './src/screens/HomeScreen';
import { installIosAudioPolicy } from './src/services/audioSession';
import { WorkBandSplash } from './src/components/WorkBandSplash';

registerGlobals({ autoConfigureAudioSession: false });
installIosAudioPolicy('speaker');

export default function App() {
  const [showSplash, setShowSplash] = useState(true);

  return (
    <View style={{ flex: 1, backgroundColor: '#000000' }}>
      <StatusBar barStyle="light-content" />
      <HomeScreen />
      {showSplash && <WorkBandSplash onFinish={() => setShowSplash(false)} />}
    </View>
  );
}
