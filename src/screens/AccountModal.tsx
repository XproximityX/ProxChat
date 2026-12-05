import React, { useEffect, useState } from 'react';
import { Modal, Platform, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { StoredAccount, getDevice, readAccount } from '../services/account';
import { isLifetime, leaseMaxDevices, leaseTier, perpetualOf, verifyLease } from '../services/lease';
import { purchaseMonthly } from '../services/storePurchase';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';

interface Props {
  visible: boolean;
  tier: 'free' | 'pro';
  onClose: () => void;
}

const STORE_NAME = Platform.OS === 'ios' ? 'App Store' : 'Google Play';

const Row: React.FC<{ label: string; value: string; first?: boolean }> = ({ label, value, first }) => (
  <View style={[styles.row, !first && styles.divider]}>
    <Text style={styles.rowLabel}>{label}</Text>
    <Text selectable style={styles.rowValue}>{value}</Text>
  </View>
);

export const AccountModal: React.FC<Props> = ({ visible, tier, onClose }) => {
  const [account, setAccount] = useState<StoredAccount | null>(null);
  const [deviceId, setDeviceId] = useState('');
  const [showUpgrade, setShowUpgrade] = useState(false);
  const [message, setMessage] = useState('');

  const load = async () => {
    setDeviceId((await getDevice()).deviceId);
    setAccount(await readAccount());
  };

  useEffect(() => {
    if (!visible) return;
    setMessage('');
    setShowUpgrade(false);
  }, [visible]);

  // Separate, so that a tier change does not wipe the message that announces it.
  useEffect(() => {
    if (visible) load();
  }, [visible, tier]);

  const lease = account?.lease;
  const trusted = lease && verifyLease(lease) ? lease : null;
  const pro = account ? leaseTier(account) === 'pro' : false;
  const perpetual = account && pro ? perpetualOf(account) : null;
  const plan = !pro ? 'T1 FREE' : account && isLifetime(account) ? 'T3 LIFETIME' : 'T2 PRO';
  const slot = trusted ? trusted.allowedDeviceIds.indexOf(deviceId) + 1 : 0;
  const maxDevices = account ? leaseMaxDevices(account) : 1;
  const subscribe = async () => setMessage((await purchaseMonthly()).message);

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={styles.screen}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <View style={styles.header}>
            <Text style={styles.title}>Account</Text>
            <TouchableOpacity onPress={onClose} accessibilityLabel="Close Account" hitSlop={8}>
              <Text style={styles.done}>Done</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.box}>
            <Row first label="Account ID" value={lease?.accountId ?? '—'} />
            <Row label="Plan" value={plan} />
            <Row label="Device slot" value={slot > 0 && trusted ? `Device ${slot} of ${maxDevices}` : '—'} />
            <Row label="Slots in use" value={trusted ? `${trusted.allowedDeviceIds.length} of ${maxDevices}` : '—'} />
            {perpetual ? (
              <Row label="Offline Pro" value="Perpetual (No Expiry)" />
            ) : (
              <Row
                label="Offline Pro valid until"
                value={pro && trusted ? new Date(trusted.tierExpiresAt).toLocaleDateString() : '—'}
              />
            )}
            {lease && !trusted && (
              <View style={[styles.row, styles.divider]}>
                <Text style={styles.notice}>Connect to the internet once to verify this account.</Text>
              </View>
            )}
          </View>

          {!pro && !showUpgrade && (
            <TouchableOpacity onPress={() => setShowUpgrade(true)} style={styles.primary}>
              <Text style={styles.primaryText}>Upgrade to T2 PRO</Text>
            </TouchableOpacity>
          )}

          {!pro && showUpgrade && (
            <View style={[styles.box, styles.upgrade]}>
              <Text style={styles.upgradeTitle}>T2 PRO • 1 device</Text>
              <TouchableOpacity onPress={subscribe} style={styles.primary}>
                <Text style={styles.primaryText}>Subscribe with {STORE_NAME}</Text>
              </TouchableOpacity>
            </View>
          )}

          {message !== '' && <Text style={styles.notice}>{message}</Text>}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.lg, gap: space.lg, paddingTop: (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) : 0) + space.lg },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { color: colors.text, fontSize: 20, fontWeight: '800' },
  done: { color: colors.accentText, fontSize: 15, fontWeight: '700' },
  box: { backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.borderStrong, borderRadius: radius.md, paddingHorizontal: space.lg, paddingVertical: space.xs },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md, paddingVertical: space.md },
  divider: { borderTopWidth: hairline, borderTopColor: colors.borderStrong },
  rowLabel: { color: colors.textMuted, fontSize: 13 },
  rowValue: { color: colors.text, fontSize: 13, fontWeight: '700', flexShrink: 1, textAlign: 'right', ...tabular },
  notice: { color: colors.warnText, fontSize: 13 },
  upgrade: { paddingVertical: space.lg, gap: space.md },
  upgradeTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  primary: { height: size.input, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accentFill },
  primaryText: { color: colors.text, fontSize: 15, fontWeight: '700' },
});
