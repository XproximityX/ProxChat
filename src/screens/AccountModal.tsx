import React, { useEffect, useState } from 'react';
import { Modal, Platform, SafeAreaView, ScrollView, StatusBar, Text, TouchableOpacity, View } from 'react-native';
import { StoredAccount, getDevice, readAccount } from '../services/account';
import { isLifetime, leaseMaxDevices, leaseTier, perpetualOf, verifyLease } from '../services/lease';
import { purchaseMonthly } from '../services/storePurchase';

interface Props {
  visible: boolean;
  tier: 'free' | 'pro';
  onClose: () => void;
}

const STORE_NAME = Platform.OS === 'ios' ? 'App Store' : 'Google Play';

const Row: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 8 }}>
    <Text style={{ color: '#9CA3AF', fontSize: 13 }}>{label}</Text>
    <Text selectable style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', flexShrink: 1, textAlign: 'right' }}>{value}</Text>
  </View>
);

const box = { backgroundColor: '#000000', borderWidth: 1, borderColor: '#2A2F3A', borderRadius: 12, padding: 14, gap: 10 };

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
      <SafeAreaView style={{ flex: 1, backgroundColor: '#000000' }}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: 20, gap: 14, paddingTop: (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) : 0) + 20 }}
        >
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '800' }}>Account</Text>
            <TouchableOpacity onPress={onClose} accessibilityLabel="Close Account">
              <Text style={{ color: '#60A5FA', fontSize: 15, fontWeight: '700' }}>Done</Text>
            </TouchableOpacity>
          </View>

          <View style={box}>
            <Row label="Account ID" value={lease?.accountId ?? '—'} />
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
              <Text style={{ color: '#FCD34D', fontSize: 12 }}>Connect to the internet once to verify this account.</Text>
            )}
          </View>

          {!pro && !showUpgrade && (
            <TouchableOpacity onPress={() => setShowUpgrade(true)} style={{ backgroundColor: '#2563EB', paddingVertical: 15, borderRadius: 10, alignItems: 'center' }}>
              <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Upgrade to T2 PRO</Text>
            </TouchableOpacity>
          )}

          {!pro && showUpgrade && (
            <View style={box}>
              <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>T2 PRO • 1 device</Text>
              <TouchableOpacity onPress={subscribe} style={{ backgroundColor: '#2563EB', paddingVertical: 14, borderRadius: 10, alignItems: 'center' }}>
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Subscribe with {STORE_NAME}</Text>
              </TouchableOpacity>
            </View>
          )}

          {message !== '' && <Text style={{ color: '#FCD34D', fontSize: 13 }}>{message}</Text>}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
};
