import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  TextInputProps,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  ScrollView,
  Keyboard,
  Share,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { AnimatedWorkBandBg } from '../components/AnimatedWorkBandBg';
import { VoiceLogo } from '../components/VoiceLogo';
import { requestAuthViaGateway } from '../mesh/MeshRelayManager';
import {
  AuthResult,
  StoredAccount,
  authRequest,
  forgetAccount,
  getDevice,
  legacyUsername,
  readAccount,
  saveSignIn,
  sessionFrom,
  updateAccount,
} from '../services/account';
import { checkClock } from '../services/lease';
import { verifyPinHash } from '../services/pinHash';
import { deviceTag } from '../utils/identity';
import { Session, utcDay } from '../types/session';

const MAX_PIN_TRIES = 5;
const PIN_PAUSE_MS = 30000;

type Mode = 'unlock' | 'signin' | 'create' | 'recover';

interface LoginScreenProps {
  onLoginSuccess: (session: Session) => void;
  /** Why the app logged out by itself. */
  notice?: string;
}

const Field: React.FC<TextInputProps & { label: string }> = ({ label, ...props }) => (
  <View style={{ marginBottom: 14 }}>
    <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '600', marginBottom: 6 }}>{label}</Text>
    <TextInput
      style={{ backgroundColor: '#0F1115', color: '#FFFFFF', padding: 12, borderRadius: 8, borderWidth: 1, borderColor: '#2A2F3A' }}
      placeholderTextColor="#6B7280"
      autoCorrect={false}
      {...props}
    />
  </View>
);

const PrimaryButton: React.FC<{ label: string; disabled?: boolean; busy?: boolean; onPress: () => void }> = ({ label, disabled, busy, onPress }) => (
  <TouchableOpacity disabled={disabled || busy} onPress={onPress} style={{ backgroundColor: disabled ? '#374151' : '#2563EB', paddingVertical: 15, borderRadius: 10, alignItems: 'center', marginBottom: 12 }}>
    {busy ? <ActivityIndicator color="#FFFFFF" /> : <Text style={{ color: disabled ? '#9CA3AF' : '#FFFFFF', fontSize: 16, fontWeight: '700' }}>{label}</Text>}
  </TouchableOpacity>
);

const LinkButton: React.FC<{ label: string; disabled?: boolean; onPress: () => void }> = ({ label, disabled, onPress }) => (
  <TouchableOpacity disabled={disabled} onPress={onPress} style={{ borderWidth: 1, borderColor: '#4B5563', paddingVertical: 12, borderRadius: 10, alignItems: 'center', marginBottom: 10 }}>
    <Text style={{ color: '#9CA3AF', fontSize: 13, fontWeight: '600' }}>{label}</Text>
  </TouchableOpacity>
);

const Card: React.FC<{ title: string; subtitle: string; children: React.ReactNode }> = ({ title, subtitle, children }) => (
  <AnimatedWorkBandBg>
    <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent' }}>
      <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }} keyboardShouldPersistTaps="handled">
        <View style={{ backgroundColor: 'rgba(15, 20, 30, 0.80)', borderRadius: 16, padding: 24, borderWidth: 1, borderColor: '#2A2F3A' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 20 }}>
            <VoiceLogo size={46} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700' }}>{title}</Text>
              <Text style={{ color: '#9CA3AF', fontSize: 13, marginTop: 2 }}>{subtitle}</Text>
            </View>
          </View>
          {children}
        </View>
      </ScrollView>
    </SafeAreaView>
  </AnimatedWorkBandBg>
);

export const LoginScreen: React.FC<LoginScreenProps> = ({ onLoginSuccess, notice = '' }) => {
  const [mode, setMode] = useState<Mode>('signin');
  const [accountId, setAccountId] = useState('');
  const [callsign, setCallsign] = useState('');
  const [pin, setPin] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [saved, setSaved] = useState<StoredAccount | null>(null);
  /** A new account whose recovery key has not been acknowledged yet. */
  const [created, setCreated] = useState<{ account: StoredAccount; recoveryKey: string } | null>(null);
  const [biometricsAvailable, setBiometricsAvailable] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const triesRef = useRef({ count: 0, until: 0 });

  /** Opens the app from the stored lease. */
  const enter = useCallback(
    async (account: StoredAccount) => {
      const { deviceId } = await getDevice();
      if (account.revoked || !account.lease.allowedDeviceIds.includes(deviceId)) {
        setError('This device is no longer signed in. Enter your PIN while online.');
        return;
      }
      const next = { ...checkClock(account), locked: false, lastUnlockedDay: utcDay() };
      await updateAccount(() => next);
      onLoginSuccess(sessionFrom(next, deviceTag(deviceId)));
    },
    [onLoginSuccess]
  );

  const triggerBiometricUnlock = useCallback(
    async (account: StoredAccount) => {
      try {
        const result = await LocalAuthentication.authenticateAsync({
          promptMessage: `Unlock ProxChat (@${account.username})`,
          fallbackLabel: 'Use PIN',
          cancelLabel: 'Cancel',
        });
        if (result.success) await enter(account);
      } catch {
        setError('Biometric check unavailable. Enter your PIN.');
      }
    },
    [enter]
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const hasHardware = await LocalAuthentication.hasHardwareAsync().catch(() => false);
        const isEnrolled = await LocalAuthentication.isEnrolledAsync().catch(() => false);
        const canBio = hasHardware && isEnrolled;
        const account = await readAccount();
        const oldName = account ? '' : await legacyUsername();
        if (!mounted) return;
        setBiometricsAvailable(canBio);
        setAccountId(account?.lease.accountId ?? oldName);
        if (!account) return;
        setSaved(account);
        setMode('unlock');
        if (account.revoked || account.locked) return;
        if (account.lastUnlockedDay === utcDay()) await enter(account);
        else if (canBio) triggerBiometricUnlock(account);
      } finally {
        if (mounted) setInitializing(false);
      }
    })();
    return () => { mounted = false; };
  }, [enter, triggerBiometricUnlock]);

  const run = async (task: () => Promise<void>) => {
    Keyboard.dismiss();
    setError('');
    setLoading(true);
    try {
      await task();
    } catch {
      setError('Something went wrong. Try again.');
    } finally {
      setLoading(false);
    }
  };

  const showFailure = (r: AuthResult, offline: string) => setError(r.status === 0 ? offline : r.error || 'Rejected by server');

  /** Server sign-in, through a nearby device if we have no internet. Binds this device. */
  const signIn = async (id: string, secret: string) => {
    const body = { ...(await getDevice()), accountId: id, pin: secret };
    let result = await authRequest('login', body);
    if (result.status === 0) result = await requestAuthViaGateway('login', body);
    if (result.ok) await enter({ ...(await saveSignIn(result)), textPin: !/^\d+$/.test(secret) });
    else showFailure(result, 'Offline: no way to reach the server to sign in');
    return result;
  };

  const handleUnlock = () => run(async () => {
    if (!saved) return;
    if (Date.now() < triesRef.current.until) { setError('Too many wrong PINs. Wait 30 seconds.'); return; }
    const matches = verifyPinHash(pin, saved.lease.pinHash);
    if (matches && !saved.revoked) { await enter(saved); return; }
    // Dropped by the server, or a PIN changed elsewhere: only the server can let us back in.
    const result = await signIn(saved.lease.accountId, pin);
    if (result.ok || matches) return;
    if (result.status === 0) setError('Incorrect PIN');
    const count = triesRef.current.count + 1;
    triesRef.current = count >= MAX_PIN_TRIES ? { count: 0, until: Date.now() + PIN_PAUSE_MS } : { count, until: 0 };
  });

  const handleSignIn = () => run(async () => { await signIn(accountId.trim(), pin); });

  const handleCreate = () => run(async () => {
    const result = await authRequest('register', { ...(await getDevice()), callsign: callsign.trim(), pin });
    if (!result.ok || !result.recoveryKey) { showFailure(result, 'Creating an account needs an internet connection'); return; }
    setCreated({ account: await saveSignIn(result), recoveryKey: result.recoveryKey });
  });

  const handleRecover = () => run(async () => {
    const result = await authRequest('recover', { ...(await getDevice()), accountId: accountId.trim(), recoveryKey: recoveryKey.trim(), newPin: pin });
    if (result.ok) await enter(await saveSignIn(result));
    else showFailure(result, 'Recovering an account needs an internet connection');
  });

  const switchMode = (next: Mode) => { setMode(next); setPin(''); setError(''); };

  const handleSwitchAccount = async () => {
    await forgetAccount();
    setSaved(null); setAccountId(''); switchMode('signin');
  };

  const handleRelayOnlyMode = async () => {
    let relay = await AsyncStorage.getItem('relay_callsign_v1').catch(() => null);
    if (!relay) {
      relay = `Relay-${String(Math.floor(Math.random() * 9000 + 1000))}`;
      await AsyncStorage.setItem('relay_callsign_v1', relay).catch(() => {});
    }
    const { deviceId } = await getDevice();
    onLoginSuccess({ serverIp: 'local', username: relay, authToken: 'relay-only', tier: 'relay', wanRemainingSec: null, deviceTag: deviceTag(deviceId) });
  };

  const relayButton = <LinkButton disabled={loading} label="Relay Only Mode (No Login)" onPress={handleRelayOnlyMode} />;
  const message = error || notice;
  const errorText = message.length > 0 && <Text style={{ color: '#F87171', fontSize: 13, marginBottom: 14 }}>{message}</Text>;
  const newPinValid = /^\d{4,6}$/.test(pin);
  const pinProps = { secureTextEntry: true, value: pin, onChangeText: (t: string) => { setPin(t); setError(''); } };
  // Older username accounts use their password as the PIN.
  const legacyId = accountId.trim() !== '' && !/^px/i.test(accountId.trim());
  const idField = (
    <Field label="ACCOUNT ID" placeholder="PX-123456" autoCapitalize="none" value={accountId} onChangeText={setAccountId} />
  );

  if (initializing) {
    return (
      <AnimatedWorkBandBg>
        <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent', justifyContent: 'center', alignItems: 'center' }}>
          <ActivityIndicator size="large" color="#3B82F6" />
        </SafeAreaView>
      </AnimatedWorkBandBg>
    );
  }

  if (created) {
    const { account, recoveryKey: key } = created;
    const details = `ProxChat Account ID: ${account.lease.accountId}\nRecovery Key: ${key}`;
    return (
      <Card title="Account Created" subtitle="Screenshot or copy this now">
        {[['ACCOUNT ID', account.lease.accountId], ['RECOVERY KEY (SHOWN ONCE)', key]].map(([label, value]) => (
          <View key={label} style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: '#10B981', borderRadius: 10, padding: 14, marginBottom: 12 }}>
            <Text style={{ color: '#9CA3AF', fontSize: 11, fontWeight: '700', marginBottom: 4 }}>{label}</Text>
            <Text selectable style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '800', letterSpacing: 1 }}>{value}</Text>
          </View>
        ))}
        <Text style={{ color: '#FCD34D', fontSize: 13, marginBottom: 14 }}>
          You need the Account ID to sign in, and the Recovery Key if you forget your PIN. The key cannot be shown again.
        </Text>
        <LinkButton label="Copy / Share" onPress={() => { Share.share({ message: details }).catch(() => {}); }} />
        <PrimaryButton label="I Saved It — Continue" onPress={() => { enter(account); }} />
      </Card>
    );
  }

  if (mode === 'unlock' && saved) {
    return (
      <Card title="Unlock" subtitle={`@${saved.username} • ${saved.lease.accountId}`}>
        {errorText}
        {biometricsAvailable && !saved.revoked && (
          <PrimaryButton label="Unlock with Biometrics" disabled={loading} onPress={() => { triggerBiometricUnlock(saved); }} />
        )}
        <Field label="PIN" placeholder="••••" keyboardType={saved.textPin ? 'default' : 'number-pad'} {...pinProps} />
        <PrimaryButton label="Unlock" busy={loading} disabled={!pin} onPress={handleUnlock} />
        <LinkButton disabled={loading} label="Forgot PIN? Recover Account" onPress={() => switchMode('recover')} />
        <LinkButton disabled={loading} label="Switch Account / Clear Saved Login" onPress={handleSwitchAccount} />
        {relayButton}
      </Card>
    );
  }

  if (mode === 'create') {
    return (
      <Card title="Create Account" subtitle="Free • Local Alpha & Bravo • 30 min WAN per day">
        <Field label="CALLSIGN (OPTIONAL)" placeholder="Shown to others" autoCapitalize="none" maxLength={20} value={callsign} onChangeText={setCallsign} />
        <Field label="PIN (4–6 DIGITS)" placeholder="••••" keyboardType="number-pad" maxLength={6} {...pinProps} />
        {errorText}
        <PrimaryButton label="Create Account" busy={loading} disabled={!newPinValid} onPress={handleCreate} />
        <LinkButton disabled={loading} label="I already have an account" onPress={() => switchMode('signin')} />
        {relayButton}
      </Card>
    );
  }

  if (mode === 'recover') {
    return (
      <Card title="Recover Account" subtitle="Set a new PIN with your Recovery Key">
        {idField}
        <Field label="RECOVERY KEY" placeholder="XXXX-XXXX-XXXX" autoCapitalize="characters" value={recoveryKey} onChangeText={setRecoveryKey} />
        <Field label="NEW PIN (4–6 DIGITS)" placeholder="••••" keyboardType="number-pad" maxLength={6} {...pinProps} />
        {errorText}
        <PrimaryButton label="Reset PIN & Sign In" busy={loading} disabled={!accountId.trim() || !recoveryKey.trim() || !newPinValid} onPress={handleRecover} />
        <LinkButton disabled={loading} label="Back" onPress={() => switchMode(saved ? 'unlock' : 'signin')} />
      </Card>
    );
  }

  return (
    <Card title="ProxChat" subtitle="Sign in once • works offline with your PIN">
      {idField}
      <Field label="PIN" placeholder="••••" keyboardType={legacyId ? 'default' : 'number-pad'} {...pinProps} />
      {errorText}
      <PrimaryButton label="Sign In" busy={loading} disabled={!accountId.trim() || pin.length < (legacyId ? 1 : 4)} onPress={handleSignIn} />
      <LinkButton disabled={loading} label="Create Account" onPress={() => switchMode('create')} />
      <LinkButton disabled={loading} label="Recover Account" onPress={() => switchMode('recover')} />
      {relayButton}
    </Card>
  );
};
