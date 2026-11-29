import { AnimatedWorkBandBg } from '../components/AnimatedWorkBandBg';
﻿import React, { useState, useEffect, useCallback } from 'react';
import { View,
  Text,
  TextInput,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  ScrollView,
  Keyboard,
  ImageBackground } from 'react-native';
const workbandSplash = require('../assets/workband_splash.png');
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';
import { VoiceLogo } from '../components/VoiceLogo';

const SERVER_IP_KEY = 'voice_server_ip';
const CREDS_STORE_KEY = 'voice_saved_credentials_v1';

interface SavedCredentials {
  serverIp: string;
  username: string;
  password: string;
  quickPin?: string;
  lastUnlockedDate: string;
}

interface LoginScreenProps {
  defaultServerIp: string;
  onLoginSuccess: (session: { serverIp: string; username: string; authToken: string }) => void;
}

const getTodayKey = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const LoginScreen: React.FC<LoginScreenProps> = ({ defaultServerIp, onLoginSuccess }) => {
  const [serverIp, setServerIp] = useState(defaultServerIp);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [quickPin, setQuickPin] = useState('');
  const [unlockPinInput, setUnlockPinInput] = useState('');
  const [savedCreds, setSavedCreds] = useState<SavedCredentials | null>(null);
  const [biometricsAvailable, setBiometricsAvailable] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const performServerLogin = useCallback(
    async (creds: SavedCredentials, updateDate: boolean) => {
      setError('');
      setLoading(true);
      try {
        const res = await fetch(`http://${creds.serverIp}:3001/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: creds.username, password: creds.password }),
        });
        const data = await res.json();
        if (!res.ok || !data.authToken) {
          setError(data.error || 'Saved credentials rejected by server');
          return false;
        }
        const nextCreds: SavedCredentials = {
          ...creds,
          lastUnlockedDate: updateDate ? getTodayKey() : creds.lastUnlockedDate,
        };
        await SecureStore.setItemAsync(CREDS_STORE_KEY, JSON.stringify(nextCreds)).catch(() => {});
        await AsyncStorage.setItem(SERVER_IP_KEY, creds.serverIp).catch(() => {});
        onLoginSuccess({
          serverIp: creds.serverIp,
          username: data.username,
          authToken: data.authToken,
        });
        return true;
      } catch {
        setError(`Unable to reach server at ${creds.serverIp}:3001`);
        return false;
      } finally {
        setLoading(false);
      }
    },
    [onLoginSuccess]
  );

  const triggerBiometricUnlock = useCallback(
    async (creds: SavedCredentials) => {
      try {
        const result = await LocalAuthentication.authenticateAsync({
          promptMessage: `Unlock WorkBand (@${creds.username})`,
          fallbackLabel: 'Use Quick PIN',
          cancelLabel: 'Cancel',
        });
        if (result.success) {
          await performServerLogin(creds, true);
        }
      } catch {
        setError('Biometric check unavailable. Enter Quick PIN or switch account.');
      }
    },
    [performServerLogin]
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const savedIp = await AsyncStorage.getItem(SERVER_IP_KEY);
        if (mounted && savedIp && savedIp.trim().length > 0) {
          setServerIp(savedIp.trim());
        }

        const hasHardware = await LocalAuthentication.hasHardwareAsync().catch(() => false);
        const isEnrolled = await LocalAuthentication.isEnrolledAsync().catch(() => false);
        const canBio = hasHardware && isEnrolled;
        if (mounted) setBiometricsAvailable(canBio);

        const rawCreds = await SecureStore.getItemAsync(CREDS_STORE_KEY).catch(() => null);
        if (rawCreds && mounted) {
          const parsed: SavedCredentials = JSON.parse(rawCreds);
          setSavedCreds(parsed);
          setServerIp(parsed.serverIp);

          const today = getTodayKey();
          if (parsed.lastUnlockedDate === today) {
            await performServerLogin(parsed, false);
          } else if (canBio) {
            triggerBiometricUnlock(parsed);
          }
        }
      } finally {
        if (mounted) setInitializing(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [performServerLogin, triggerBiometricUnlock]);

  const canLogin =
    serverIp.trim().length > 0 &&
    username.trim().length > 0 &&
    password.length > 0 &&
    (quickPin.length === 0 || quickPin.length === 4) &&
    !loading;

  const handleFullLogin = async () => {
    Keyboard.dismiss();
    const creds: SavedCredentials = {
      serverIp: serverIp.trim(),
      username: username.trim(),
      password,
      quickPin: quickPin.length === 4 ? quickPin : undefined,
      lastUnlockedDate: getTodayKey(),
    };
    await performServerLogin(creds, true);
  };

  const handlePinUnlock = async () => {
    if (!savedCreds) return;
    Keyboard.dismiss();
    if (!savedCreds.quickPin || unlockPinInput !== savedCreds.quickPin) {
      setError('Incorrect 4-digit Quick PIN');
      return;
    }
    await performServerLogin(savedCreds, true);
  };

  const handleSwitchAccount = async () => {
    await SecureStore.deleteItemAsync(CREDS_STORE_KEY).catch(() => {});
    setSavedCreds(null);
    setUnlockPinInput('');
    setPassword('');
    setQuickPin('');
    setError('');
  };
  if (initializing) {
    return (
    <AnimatedWorkBandBg scrimOpacity={0.38} source={workbandSplash}>
      <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent', justifyContent: 'center', alignItems: 'center' }}>
        <ActivityIndicator size="large" color="#3B82F6" />
      </SafeAreaView>
    </AnimatedWorkBandBg>
    );
  }

  if (savedCreds) {
    return (
      <AnimatedWorkBandBg scrimOpacity={0.38} source={workbandSplash}>
      <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScrollView
          contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }}
          keyboardShouldPersistTaps="handled"
        >
          <View style={{ backgroundColor: 'rgba(15, 20, 30, 0.80)', borderRadius: 16, padding: 24, borderWidth: 1, borderColor: '#2A2F3A' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 20 }}>
              <VoiceLogo size={46} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700' }}>Daily Unlock</Text>
                <Text style={{ color: '#60A5FA', fontSize: 14, fontWeight: '600', marginTop: 2 }}>
                  @{savedCreds.username} • {savedCreds.serverIp}
                </Text>
              </View>
            </View>

            {biometricsAvailable && (
              <TouchableOpacity
                disabled={loading}
                onPress={() => triggerBiometricUnlock(savedCreds)}
                style={{
                  backgroundColor: '#1D4ED8',
                  borderWidth: 1,
                  borderColor: '#3B82F6',
                  paddingVertical: 15,
                  borderRadius: 12,
                  alignItems: 'center',
                  marginBottom: savedCreds.quickPin ? 16 : 12,
                }}
              >
                {loading ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>
                    Unlock with Biometrics
                  </Text>
                )}
              </TouchableOpacity>
            )}

            {savedCreds.quickPin && (
              <View style={{ marginBottom: 14 }}>
                <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>
                  4-DIGIT QUICK PIN
                </Text>
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <TextInput
                    style={{
                      flex: 1,
                      backgroundColor: '#0F1115',
                      color: '#FFFFFF',
                      padding: 13,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: '#2A2F3A',
                      fontSize: 18,
                      letterSpacing: 8,
                      textAlign: 'center',
                    }}
                    placeholder="••••"
                    placeholderTextColor="#6B7280"
                    keyboardType="number-pad"
                    secureTextEntry
                    maxLength={4}
                    value={unlockPinInput}
                    onChangeText={(txt) => {
                      setUnlockPinInput(txt);
                      setError('');
                    }}
                  />
                  <TouchableOpacity
                    disabled={unlockPinInput.length !== 4 || loading}
                    onPress={handlePinUnlock}
                    style={{
                      backgroundColor: unlockPinInput.length === 4 ? '#10B981' : '#374151',
                      paddingHorizontal: 20,
                      borderRadius: 10,
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ color: unlockPinInput.length === 4 ? '#FFFFFF' : '#9CA3AF', fontWeight: '700' }}>
                      Unlock
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {!biometricsAvailable && !savedCreds.quickPin && (
              <TouchableOpacity
                disabled={loading}
                onPress={() => performServerLogin(savedCreds, true)}
                style={{
                  backgroundColor: '#2563EB',
                  paddingVertical: 15,
                  borderRadius: 10,
                  alignItems: 'center',
                  marginBottom: 12,
                }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Continue as @{savedCreds.username}</Text>
              </TouchableOpacity>
            )}

            {error.length > 0 && (
              <Text style={{ color: '#F87171', fontSize: 13, marginBottom: 14 }}>{error}</Text>
            )}

            <TouchableOpacity onPress={handleSwitchAccount} style={{ paddingVertical: 8, alignItems: 'center' }}>
              <Text style={{ color: '#9CA3AF', fontSize: 13, fontWeight: '600' }}>
                Switch Account / Clear Saved Login
              </Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </SafeAreaView>
    </AnimatedWorkBandBg>
    );
  }

  return (
    <AnimatedWorkBandBg scrimOpacity={0.38} source={workbandSplash}>
      <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent' }}>
      <ScrollView
        contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ backgroundColor: 'rgba(15, 20, 30, 0.80)', borderRadius: 16, padding: 24, borderWidth: 1, borderColor: '#2A2F3A' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 22 }}>
            <VoiceLogo size={46} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 24, fontWeight: '700' }}>WorkBand</Text>
              <Text style={{ color: '#9CA3AF', fontSize: 13, marginTop: 2 }}>
                Sign in once • Daily Biometric / PIN unlock
              </Text>
            </View>
          </View>

          <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>SERVER IP</Text>
          <TextInput
            style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 14, borderWidth: 1, borderColor: '#2A2F3A' }}
            placeholder="10.0.2.2"
            placeholderTextColor="#6B7280"
            autoCapitalize="none"
            value={serverIp}
            onChangeText={setServerIp}
          />

          <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>USERNAME</Text>
          <TextInput
            style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 14, borderWidth: 1, borderColor: '#2A2F3A' }}
            placeholder="Enter username"
            placeholderTextColor="#6B7280"
            autoCapitalize="none"
            value={username}
            onChangeText={setUsername}
          />

          <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>PASSWORD</Text>
          <TextInput
            style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 14, borderWidth: 1, borderColor: '#2A2F3A' }}
            placeholder="Enter password"
            placeholderTextColor="#6B7280"
            secureTextEntry
            value={password}
            onChangeText={setPassword}
          />

          <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>
            4-DIGIT DAILY QUICK PIN (OPTIONAL FALLBACK)
          </Text>
          <TextInput
            style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 18, borderWidth: 1, borderColor: '#2A2F3A', letterSpacing: 6 }}
            placeholder="e.g. 1234"
            placeholderTextColor="#6B7280"
            keyboardType="number-pad"
            secureTextEntry
            maxLength={4}
            value={quickPin}
            onChangeText={setQuickPin}
          />

          {error.length > 0 && (
            <Text style={{ color: '#F87171', fontSize: 13, marginBottom: 14 }}>{error}</Text>
          )}

          <TouchableOpacity
            disabled={!canLogin}
            onPress={handleFullLogin}
            style={{ backgroundColor: canLogin ? '#2563EB' : '#374151', paddingVertical: 15, borderRadius: 10, alignItems: 'center' }}
          >
            {loading ? (
              <ActivityIndicator color="#FFFFFF" />
            ) : (
              <Text style={{ color: canLogin ? '#FFFFFF' : '#9CA3AF', fontSize: 16, fontWeight: '700' }}>
                Sign In & Save
              </Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
    </AnimatedWorkBandBg>
  );
};
