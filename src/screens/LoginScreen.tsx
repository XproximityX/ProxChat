import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  ScrollView,
  Keyboard,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';
import { AnimatedWorkBandBg } from '../components/AnimatedWorkBandBg';
import { VoiceLogo } from '../components/VoiceLogo';
import { PROXNODE_HOST, API_BASE_URL } from '../config/serverEndpoints';
import { requestAuthViaGateway } from '../mesh/MeshRelayManager';

const CREDS_STORE_KEY = 'voice_saved_credentials_v1';

interface SavedCredentials {
  serverIp: string;
  username: string;
  password: string;
  quickPin?: string;
  lastUnlockedDate: string;
  authenticated?: boolean;
}

interface LoginScreenProps {
  onLoginSuccess: (session: { serverIp: string; username: string; authToken: string }) => void;
}

const getTodayKey = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const LoginScreen: React.FC<LoginScreenProps> = ({ onLoginSuccess }) => {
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
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(`${API_BASE_URL}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: creds.username, password: creds.password }),
          signal: controller.signal,
        });
        clearTimeout(timeout);
        const data = await res.json();
        if (!res.ok || !data.authToken) {
          if (res.status === 401 || res.status === 403) {
            const revoked: SavedCredentials = { ...creds, authenticated: false };
            await SecureStore.setItemAsync(CREDS_STORE_KEY, JSON.stringify(revoked)).catch(() => {});
            setSavedCreds((prev) => (prev ? { ...prev, authenticated: false } : null));
          }
          setError(data.error || 'Credentials rejected by server');
          return false;
        }
        const nextCreds: SavedCredentials = {
          ...creds,
          username: data.username || creds.username,
          authenticated: true,
          lastUnlockedDate: updateDate ? getTodayKey() : creds.lastUnlockedDate,
        };
        await SecureStore.setItemAsync(CREDS_STORE_KEY, JSON.stringify(nextCreds)).catch(() => {});
        onLoginSuccess({
          serverIp: creds.serverIp,
          username: nextCreds.username,
          authToken: data.authToken,
        });
        return true;
      } catch {
        clearTimeout(timeout);
        // Try cached offline credentials first
        try {
          const raw = await SecureStore.getItemAsync(CREDS_STORE_KEY);
          if (raw) {
            const cached: SavedCredentials = JSON.parse(raw);
            const isAuthed = cached.authenticated !== false;
            const userMatch = cached.username.trim().toLowerCase() === creds.username.trim().toLowerCase();
            const passMatch = cached.password === creds.password;
            if (isAuthed && userMatch && passMatch) {
              const updatedOffline: SavedCredentials = {
                ...cached,
                serverIp: creds.serverIp || cached.serverIp,
                authenticated: true,
                lastUnlockedDate: updateDate ? getTodayKey() : cached.lastUnlockedDate,
              };
              await SecureStore.setItemAsync(CREDS_STORE_KEY, JSON.stringify(updatedOffline)).catch(() => {});
              onLoginSuccess({
                serverIp: updatedOffline.serverIp,
                username: updatedOffline.username,
                authToken: 'offline-authenticated',
              });
              return true;
            }
          }
        } catch {}
        // Fall back to BLE gateway auth proxy
        try {
          const gwResult = await requestAuthViaGateway(creds.username, creds.password, 8000);
          if (gwResult.ok && gwResult.token) {
            const nextCreds: SavedCredentials = {
              ...creds,
              username: gwResult.username || creds.username,
              authenticated: true,
              lastUnlockedDate: updateDate ? getTodayKey() : creds.lastUnlockedDate,
            };
            await SecureStore.setItemAsync(CREDS_STORE_KEY, JSON.stringify(nextCreds)).catch(() => {});
            onLoginSuccess({
              serverIp: creds.serverIp,
              username: nextCreds.username,
              authToken: gwResult.token,
            });
            return true;
          }
        } catch {}
        setError(`Offline: No matching cached login found (${API_BASE_URL} unreachable)`);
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
          promptMessage: `Unlock ProxChat (@${creds.username})`,
          fallbackLabel: 'Use Quick PIN',
          cancelLabel: 'Cancel',
        });
        if (result.success) await performServerLogin(creds, true);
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
        const hasHardware = await LocalAuthentication.hasHardwareAsync().catch(() => false);
        const isEnrolled = await LocalAuthentication.isEnrolledAsync().catch(() => false);
        const canBio = hasHardware && isEnrolled;
        if (mounted) setBiometricsAvailable(canBio);

        const rawCreds = await SecureStore.getItemAsync(CREDS_STORE_KEY).catch(() => null);
        if (rawCreds && mounted) {
          const parsed: SavedCredentials = JSON.parse(rawCreds);
          setSavedCreds(parsed);
          setUsername(parsed.username || '');
          if (parsed.lastUnlockedDate === getTodayKey() && parsed.authenticated !== false) {
            await performServerLogin(parsed, false);
          } else if (canBio && parsed.authenticated !== false) {
            triggerBiometricUnlock(parsed);
          }
        }
      } finally {
        if (mounted) setInitializing(false);
      }
    })();
    return () => { mounted = false; };
  }, [performServerLogin, triggerBiometricUnlock]);

  const handleRelayOnlyMode = async () => {
    let callsign = await AsyncStorage.getItem('relay_callsign_v1').catch(() => null);
    if (!callsign) {
      callsign = `Relay-${String(Math.floor(Math.random() * 9000 + 1000))}`;
      await AsyncStorage.setItem('relay_callsign_v1', callsign).catch(() => {});
    }
    onLoginSuccess({ serverIp: 'local', username: callsign, authToken: 'relay-only' });
  };

  const canLogin = username.trim().length > 0 && password.length > 0 && (quickPin.length === 0 || quickPin.length === 4) && !loading;

  const handleFullLogin = async () => {
    Keyboard.dismiss();
    await performServerLogin({ serverIp: PROXNODE_HOST, username: username.trim(), password, quickPin: quickPin.length === 4 ? quickPin : undefined, lastUnlockedDate: getTodayKey() }, true);
  };

  const handlePinUnlock = async () => {
    if (!savedCreds) return;
    Keyboard.dismiss();
    if (!savedCreds.quickPin || unlockPinInput !== savedCreds.quickPin) { setError('Incorrect 4-digit Quick PIN'); return; }
    await performServerLogin(savedCreds, true);
  };

  const handleSwitchAccount = async () => {
    await SecureStore.deleteItemAsync(CREDS_STORE_KEY).catch(() => {});
    setSavedCreds(null); setUnlockPinInput(''); setPassword(''); setQuickPin(''); setError('');
  };

  if (initializing) {
    return (
      <AnimatedWorkBandBg>
        <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent', justifyContent: 'center', alignItems: 'center' }}>
          <ActivityIndicator size="large" color="#3B82F6" />
        </SafeAreaView>
      </AnimatedWorkBandBg>
    );
  }
  if (savedCreds && (savedCreds.quickPin || savedCreds.authenticated !== false)) {
    return (
      <AnimatedWorkBandBg>
        <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent' }}>
          <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }} keyboardShouldPersistTaps="handled">
            <View style={{ backgroundColor: 'rgba(15, 20, 30, 0.80)', borderRadius: 16, padding: 24, borderWidth: 1, borderColor: '#2A2F3A' }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 20 }}>
                <VoiceLogo size={46} />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700' }}>Daily Unlock</Text>
                  <Text style={{ color: '#60A5FA', fontSize: 14, fontWeight: '600', marginTop: 2 }}>@{savedCreds.username} • {savedCreds.serverIp}</Text>
                </View>
              </View>
              {biometricsAvailable && (
                <TouchableOpacity disabled={loading} onPress={() => triggerBiometricUnlock(savedCreds)} style={{ backgroundColor: '#1D4ED8', borderWidth: 1, borderColor: '#3B82F6', paddingVertical: 15, borderRadius: 12, alignItems: 'center', marginBottom: savedCreds.quickPin ? 16 : 12 }}>
                  {loading ? <ActivityIndicator color="#FFFFFF" /> : <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Unlock with Biometrics</Text>}
                </TouchableOpacity>
              )}
              {savedCreds.quickPin && (
                <View style={{ marginBottom: 14 }}>
                  <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>4-DIGIT QUICK PIN</Text>
                  <View style={{ flexDirection: 'row', gap: 10 }}>
                    <TextInput style={{ flex: 1, backgroundColor: '#0F1115', color: '#FFFFFF', padding: 13, borderRadius: 10, borderWidth: 1, borderColor: '#2A2F3A', fontSize: 18, letterSpacing: 8, textAlign: 'center' }} placeholder="••••" placeholderTextColor="#6B7280" keyboardType="number-pad" secureTextEntry maxLength={4} value={unlockPinInput} onChangeText={(t) => { setUnlockPinInput(t); setError(''); }} />
                    <TouchableOpacity disabled={unlockPinInput.length !== 4 || loading} onPress={handlePinUnlock} style={{ backgroundColor: unlockPinInput.length === 4 ? '#10B981' : '#374151', paddingHorizontal: 20, borderRadius: 10, justifyContent: 'center' }}>
                      <Text style={{ color: unlockPinInput.length === 4 ? '#FFFFFF' : '#9CA3AF', fontWeight: '700' }}>Unlock</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}
              {!biometricsAvailable && !savedCreds.quickPin && (
                <TouchableOpacity disabled={loading} onPress={() => performServerLogin(savedCreds, true)} style={{ backgroundColor: '#2563EB', paddingVertical: 15, borderRadius: 10, alignItems: 'center', marginBottom: 12 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Continue as @{savedCreds.username}</Text>
                </TouchableOpacity>
              )}
              {error.length > 0 && <Text style={{ color: '#F87171', fontSize: 13, marginBottom: 14 }}>{error}</Text>}
              <TouchableOpacity onPress={handleSwitchAccount} style={{ paddingVertical: 8, alignItems: 'center' }}>
                <Text style={{ color: '#9CA3AF', fontSize: 13, fontWeight: '600' }}>Switch Account / Clear Saved Login</Text>
              </TouchableOpacity>
              <TouchableOpacity disabled={loading} onPress={handleRelayOnlyMode} style={{ marginTop: 10, borderWidth: 1, borderColor: '#4B5563', paddingVertical: 12, borderRadius: 10, alignItems: 'center' }}>
                <Text style={{ color: '#6B7280', fontSize: 13, fontWeight: '600' }}>Relay Only Mode (No Login)</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </SafeAreaView>
      </AnimatedWorkBandBg>
    );
  }

  return (
    <AnimatedWorkBandBg>
      <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }} keyboardShouldPersistTaps="handled">
          <View style={{ backgroundColor: 'rgba(15, 20, 30, 0.80)', borderRadius: 16, padding: 24, borderWidth: 1, borderColor: '#2A2F3A' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 22 }}>
              <VoiceLogo size={46} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 24, fontWeight: '700' }}>ProxChat</Text>
                <Text style={{ color: '#9CA3AF', fontSize: 13, marginTop: 2 }}>Sign in once • Offline & Daily Biometric / PIN ready</Text>
              </View>
            </View>
            <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>USERNAME</Text>
            <TextInput style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 14, borderWidth: 1, borderColor: '#2A2F3A' }} placeholder="Enter username" placeholderTextColor="#6B7280" autoCapitalize="none" value={username} onChangeText={setUsername} />
            <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>PASSWORD</Text>
            <TextInput style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 14, borderWidth: 1, borderColor: '#2A2F3A' }} placeholder="Enter password" placeholderTextColor="#6B7280" secureTextEntry value={password} onChangeText={setPassword} />
            <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>4-DIGIT DAILY QUICK PIN (OPTIONAL FALLBACK)</Text>
            <TextInput style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, marginBottom: 18, borderWidth: 1, borderColor: '#2A2F3A', letterSpacing: 6 }} placeholder="e.g. 1234" placeholderTextColor="#6B7280" keyboardType="number-pad" secureTextEntry maxLength={4} value={quickPin} onChangeText={setQuickPin} />
            {error.length > 0 && <Text style={{ color: '#F87171', fontSize: 13, marginBottom: 14 }}>{error}</Text>}
            <TouchableOpacity disabled={!canLogin} onPress={handleFullLogin} style={{ backgroundColor: canLogin ? '#2563EB' : '#374151', paddingVertical: 15, borderRadius: 10, alignItems: 'center', marginBottom: 12 }}>
              {loading ? <ActivityIndicator color="#FFFFFF" /> : <Text style={{ color: canLogin ? '#FFFFFF' : '#9CA3AF', fontSize: 16, fontWeight: '700' }}>Sign In & Save</Text>}
            </TouchableOpacity>
            <TouchableOpacity disabled={loading} onPress={handleRelayOnlyMode} style={{ borderWidth: 1, borderColor: '#4B5563', paddingVertical: 12, borderRadius: 10, alignItems: 'center' }}>
              <Text style={{ color: '#6B7280', fontSize: 13, fontWeight: '600' }}>Relay Only Mode (No Login)</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </SafeAreaView>
    </AnimatedWorkBandBg>
  );
};
