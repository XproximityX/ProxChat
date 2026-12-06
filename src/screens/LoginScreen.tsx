import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  TextInputProps,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StatusBar,
  Keyboard,
  Share,
  StyleSheet,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { VoiceLogo } from '../components/VoiceLogo';
import { useHeartbeat } from '../hooks/useHeartbeat';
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
import { LegalLinks } from '../components/LegalLinks';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';

const MAX_PIN_TRIES = 5;
const PIN_PAUSE_MS = 30000;

type Mode = 'unlock' | 'signin' | 'create' | 'recover';

interface LoginScreenProps {
  onLoginSuccess: (session: Session) => void;
  /** Why the app logged out by itself. */
  notice?: string;
}

const Field: React.FC<TextInputProps & { label: string }> = ({ label, ...props }) => {
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        style={[styles.input, focused && styles.inputFocused]}
        placeholderTextColor={colors.textDim}
        autoCorrect={false}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        {...props}
      />
    </View>
  );
};

type ButtonProps = { label: string; disabled?: boolean; onPress: () => void };

const PrimaryButton: React.FC<ButtonProps & { busy?: boolean }> = ({ label, disabled, busy, onPress }) => (
  <TouchableOpacity disabled={disabled || busy} onPress={onPress} style={[styles.primary, disabled && styles.primaryDisabled]}>
    {busy ? <ActivityIndicator color={colors.text} /> : <Text style={[styles.primaryText, disabled && { color: colors.textDim }]}>{label}</Text>}
  </TouchableOpacity>
);

const SecondaryButton: React.FC<ButtonProps> = ({ label, disabled, onPress }) => (
  <TouchableOpacity disabled={disabled} onPress={onPress} style={styles.secondary}>
    <Text numberOfLines={1} style={styles.secondaryText}>{label}</Text>
  </TouchableOpacity>
);

/** Header and form on pure black; the keyboard shrinks the scroll area instead of covering it. */
const Page: React.FC<{ title: string; subtitle: string; children: React.ReactNode }> = ({ title, subtitle, children }) => (
  <SafeAreaView style={styles.screen}>
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <VoiceLogo size={46} />
          <View style={styles.flex}>
            <Text style={styles.title}>{title}</Text>
            <Text style={styles.subtitle}>{subtitle}</Text>
          </View>
        </View>
        {children}
        <LegalLinks />
      </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>
);

const Tabs: React.FC<{ mode: Mode; disabled: boolean; onChange: (mode: Mode) => void }> = ({ mode, disabled, onChange }) => (
  <View style={styles.tabs}>
    {([['create', 'New Account'], ['signin', 'I Have an Account']] as const).map(([value, label]) => (
      <TouchableOpacity
        key={value}
        disabled={disabled}
        onPress={() => onChange(value)}
        accessibilityRole="tab"
        accessibilityState={{ selected: mode === value }}
        style={[styles.tab, mode === value && styles.tabOn]}
      >
        <Text numberOfLines={1} style={[styles.tabText, mode === value && { color: colors.text }]}>{label}</Text>
      </TouchableOpacity>
    ))}
  </View>
);

/** Gold with the heartbeat of the GW and P2P badges. */
const RelayButton: React.FC<ButtonProps> = ({ label, disabled, onPress }) => {
  const scale = useHeartbeat(!disabled);
  return (
    <Animated.View style={[styles.relayWrap, { transform: [{ scale }] }]}>
      <TouchableOpacity disabled={disabled} onPress={onPress} accessibilityRole="button" style={styles.relay}>
        <Text style={styles.relayText}>{label}</Text>
      </TouchableOpacity>
    </Animated.View>
  );
};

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
  /** The new Recovery Key was confirmed as saved. */
  const [keySaved, setKeySaved] = useState(false);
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
    setKeySaved(false);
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

  const relayButton = <RelayButton disabled={loading} label="Relay Only Mode (No Login)" onPress={handleRelayOnlyMode} />;
  const message = error || notice;
  const errorText = message.length > 0 && <Text style={styles.error}>{message}</Text>;
  const newPinValid = /^\d{4,6}$/.test(pin);
  const pinProps = { secureTextEntry: true, value: pin, onChangeText: (t: string) => { setPin(t); setError(''); } };
  // Older username accounts use their password as the PIN.
  const legacyId = accountId.trim() !== '' && !/^px/i.test(accountId.trim());
  const idField = (
    <Field label="ACCOUNT ID (PX-XXXXXX)" placeholder="PX-123456" autoCapitalize="none" value={accountId} onChangeText={setAccountId} />
  );

  if (initializing) {
    return (
      <SafeAreaView style={[styles.screen, styles.center]}>
        <ActivityIndicator size="large" color={colors.accent} />
      </SafeAreaView>
    );
  }

  if (created) {
    const { account, recoveryKey: key } = created;
    const details = `ProxChat Account ID: ${account.lease.accountId}\nRecovery Key: ${key}`;
    return (
      <Page title="Account Created" subtitle="Save your Recovery Key now">
        {[['ACCOUNT ID', account.lease.accountId], ['RECOVERY KEY (SHOWN ONCE)', key]].map(([label, value]) => (
          <View key={label} style={styles.keyBox}>
            <Text style={styles.label}>{label}</Text>
            <Text selectable style={styles.keyValue}>{value}</Text>
          </View>
        ))}
        <Text style={styles.warning}>
          You need the Account ID to sign in, and the Recovery Key if you forget your PIN. The key cannot be shown again.
        </Text>
        <SecondaryButton label="Copy / Save Recovery Key" onPress={() => { Share.share({ message: details }).catch(() => {}); }} />
        <TouchableOpacity
          onPress={() => setKeySaved((v) => !v)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: keySaved }}
          style={[styles.check, keySaved && styles.checkOn]}
        >
          <Text style={styles.checkMark}>{keySaved ? '☑' : '☐'}</Text>
          <Text style={styles.checkText}>I have saved my Account ID and Recovery Key somewhere safe</Text>
        </TouchableOpacity>
        <PrimaryButton label="Continue" disabled={!keySaved} onPress={() => { enter(account); }} />
      </Page>
    );
  }

  if (mode === 'unlock' && saved) {
    return (
      <Page title="Unlock" subtitle={`@${saved.username} • ${saved.lease.accountId}`}>
        {errorText}
        {biometricsAvailable && !saved.revoked && (
          <PrimaryButton label="Unlock with Biometrics" disabled={loading} onPress={() => { triggerBiometricUnlock(saved); }} />
        )}
        <Field label="PIN" placeholder="••••" keyboardType={saved.textPin ? 'default' : 'number-pad'} {...pinProps} />
        <PrimaryButton label="Unlock" busy={loading} disabled={!pin} onPress={handleUnlock} />
        <SecondaryButton disabled={loading} label="Forgot PIN? Recover Account" onPress={() => switchMode('recover')} />
        <SecondaryButton disabled={loading} label="Switch Account / Clear Saved Login" onPress={handleSwitchAccount} />
        {relayButton}
      </Page>
    );
  }

  if (mode === 'create') {
    return (
      <Page title="Create Account" subtitle="Free • Local Alpha & Bravo • 30 min WAN per day">
        <Tabs mode={mode} disabled={loading} onChange={switchMode} />
        <Field label="CALLSIGN (OPTIONAL)" placeholder="Shown to others" autoCapitalize="none" maxLength={20} value={callsign} onChangeText={setCallsign} />
        <Field label="PIN (4–6 DIGITS)" placeholder="••••" keyboardType="number-pad" maxLength={6} {...pinProps} />
        {errorText}
        <PrimaryButton label="Create Account" busy={loading} disabled={!newPinValid} onPress={handleCreate} />
        {relayButton}
      </Page>
    );
  }

  if (mode === 'recover') {
    return (
      <Page title="Recover Account" subtitle="Set a new PIN with your Recovery Key">
        {idField}
        <Field label="RECOVERY KEY" placeholder="XXXX-XXXX-XXXX" autoCapitalize="characters" value={recoveryKey} onChangeText={setRecoveryKey} />
        <Field label="NEW PIN (4–6 DIGITS)" placeholder="••••" keyboardType="number-pad" maxLength={6} {...pinProps} />
        {errorText}
        <PrimaryButton label="Reset PIN & Sign In" busy={loading} disabled={!accountId.trim() || !recoveryKey.trim() || !newPinValid} onPress={handleRecover} />
        <SecondaryButton disabled={loading} label="Back" onPress={() => switchMode(saved ? 'unlock' : 'signin')} />
      </Page>
    );
  }

  return (
    <Page title="ProxChat" subtitle="Sign in once • works offline with your PIN">
      <Tabs mode={mode} disabled={loading} onChange={switchMode} />
      {idField}
      <Field label="PIN" placeholder="••••" keyboardType={legacyId ? 'default' : 'number-pad'} {...pinProps} />
      {errorText}
      <PrimaryButton label="Sign In" busy={loading} disabled={!accountId.trim() || pin.length < (legacyId ? 1 : 4)} onPress={handleSignIn} />
      <SecondaryButton disabled={loading} label="Forgot PIN? Use Recovery Key" onPress={() => switchMode('recover')} />
      {relayButton}
    </Page>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 24 : 0 },
  flex: { flex: 1 },
  center: { justifyContent: 'center', alignItems: 'center' },
  content: { flexGrow: 1, justifyContent: 'center', padding: space.xl, gap: space.md },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md, marginBottom: space.md },
  title: { color: colors.text, fontSize: 22, fontWeight: '700' },
  subtitle: { color: colors.textMuted, fontSize: 13, marginTop: 2 },
  field: { gap: space.xs },
  label: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
  input: { height: size.input, backgroundColor: colors.surface1, color: colors.text, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderSubtle, fontSize: 15 },
  inputFocused: { borderColor: colors.accent },
  error: { color: colors.dangerText, fontSize: 13 },
  warning: { color: colors.warnText, fontSize: 13 },
  primary: { height: size.input, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accentFill },
  primaryDisabled: { backgroundColor: colors.surface2 },
  primaryText: { color: colors.text, fontSize: 16, fontWeight: '700' },
  tabs: { flexDirection: 'row', gap: space.xs, padding: space.xs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderSubtle },
  tab: { flex: 1, height: size.control, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xs },
  tabOn: { backgroundColor: colors.accentFill },
  tabText: { color: colors.textMuted, fontSize: 13, fontWeight: '700' },
  check: { minHeight: size.input, flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderStrong },
  checkOn: { borderColor: colors.success, backgroundColor: colors.successSoft },
  checkMark: { color: colors.text, fontSize: 20 },
  checkText: { color: colors.text, fontSize: 13, fontWeight: '600', flex: 1 },
  secondary: { height: size.control, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.sm, backgroundColor: colors.surface2, borderWidth: hairline, borderColor: colors.borderStrong },
  secondaryText: { color: colors.textSecondary, fontSize: 13, fontWeight: '600' },
  relayWrap: { alignSelf: 'center', marginTop: space.sm },
  relay: { height: size.control, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xl, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.warn, backgroundColor: colors.warnSoft },
  relayText: { color: colors.warnText, fontSize: 12, fontWeight: '700' },
  keyBox: { backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.success, borderRadius: radius.md, padding: space.md, gap: space.xs },
  keyValue: { color: colors.text, fontSize: 20, fontWeight: '800', letterSpacing: 1, ...tabular },
});
