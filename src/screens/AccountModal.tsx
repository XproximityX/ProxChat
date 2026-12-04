import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Platform, SafeAreaView, ScrollView, StatusBar, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { StoredAccount, getDevice, readAccount, redeemVoucher, renewLease } from '../services/account';
import { leaseTier, verifyLease } from '../services/lease';
import { purchaseMonthly } from '../services/storePurchase';

interface Props {
  visible: boolean;
  tier: 'free' | 'pro';
  onClose: () => void;
  /** A redeemed voucher changed the lease. */
  onUpgraded: (tier: 'free' | 'pro') => void;
}

const STORE_NAME = Platform.OS === 'ios' ? 'App Store' : 'Google Play';

const Row: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 8 }}>
    <Text style={{ color: '#9CA3AF', fontSize: 13 }}>{label}</Text>
    <Text selectable style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', flexShrink: 1, textAlign: 'right' }}>{value}</Text>
  </View>
);

const box = { backgroundColor: '#000000', borderWidth: 1, borderColor: '#2A2F3A', borderRadius: 12, padding: 14, gap: 10 };

export const AccountModal: React.FC<Props> = ({ visible, tier, onClose, onUpgraded }) => {
  const [account, setAccount] = useState<StoredAccount | null>(null);
  const [deviceId, setDeviceId] = useState('');
  const [showUpgrade, setShowUpgrade] = useState(false);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setDeviceId((await getDevice()).deviceId);
    setAccount(await readAccount());
  };

  useEffect(() => {
    if (!visible) return;
    setMessage('');
    setCode('');
    setShowUpgrade(false);
  }, [visible]);

  // Separate, so that a tier change does not wipe the message that announces it.
  useEffect(() => {
    if (visible) load();
  }, [visible, tier]);

  const lease = account?.lease;
  const trusted = lease && verifyLease(lease) ? lease : null;
  const pro = account ? leaseTier(account) === 'pro' : false;
  const plan = !pro ? 'FREE' : trusted?.planType === 'MONTHLY' ? 'PRO MONTHLY' : 'PRO LIFETIME';
  const slot = trusted ? trusted.allowedDeviceIds.indexOf(deviceId) + 1 : 0;
  const canRedeem = plan !== 'PRO LIFETIME';

  const redeem = async () => {
    if (!account) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await redeemVoucher(account, code.trim());
      if (!result.ok) {
        setMessage(result.error);
        return;
      }
      setCode('');
      const granted = result.lease ? await renewLease(result.lease) : 'free';
      await load();
      if (granted === 'pro') {
        onUpgraded(granted);
        setShowUpgrade(false);
        setMessage('Voucher redeemed. Pro is active.');
      } else {
        setMessage('Voucher redeemed. Exit and sign in again to activate Pro.');
      }
    } finally {
      setBusy(false);
    }
  };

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
            <Row label="Device slot" value={slot > 0 && trusted ? `Device ${slot} of ${trusted.maxDevices}` : '—'} />
            <Row label="Slots in use" value={trusted ? `${trusted.allowedDeviceIds.length} of ${trusted.maxDevices}` : '—'} />
            <Row
              label="Offline Pro valid until"
              value={pro && trusted ? new Date(trusted.tierExpiresAt).toLocaleDateString() : '—'}
            />
            {lease && !trusted && (
              <Text style={{ color: '#FCD34D', fontSize: 12 }}>Connect to the internet once to verify this account.</Text>
            )}
          </View>

          {!pro && !showUpgrade && (
            <TouchableOpacity onPress={() => setShowUpgrade(true)} style={{ backgroundColor: '#2563EB', paddingVertical: 15, borderRadius: 10, alignItems: 'center' }}>
              <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Upgrade to Pro</Text>
            </TouchableOpacity>
          )}

          {!pro && showUpgrade && (
            <View style={box}>
              <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Pro Monthly • 2 devices</Text>
              <TouchableOpacity onPress={subscribe} style={{ backgroundColor: '#2563EB', paddingVertical: 14, borderRadius: 10, alignItems: 'center' }}>
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Subscribe with {STORE_NAME}</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Monthly accounts can redeem a Lifetime code without downgrading first. */}
          {canRedeem && (
            <View style={box}>
              <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Redeem Voucher Code</Text>
              <TextInput
                style={{ backgroundColor: '#000000', color: '#FFFFFF', padding: 12, borderRadius: 8, borderWidth: 1, borderColor: '#2A2F3A', fontSize: 15 }}
                placeholder="VCH-XXXX-XXXX"
                placeholderTextColor="#6B7280"
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={13}
                value={code}
                onChangeText={setCode}
              />
              <TouchableOpacity
                disabled={busy || !code.trim()}
                onPress={redeem}
                style={{ backgroundColor: code.trim() ? '#10B981' : '#252B37', paddingVertical: 14, borderRadius: 10, alignItems: 'center' }}
              >
                {busy ? <ActivityIndicator color="#FFFFFF" /> : (
                  <Text style={{ color: code.trim() ? '#FFFFFF' : '#6B7280', fontSize: 15, fontWeight: '700' }}>Redeem</Text>
                )}
              </TouchableOpacity>
            </View>
          )}

          {message !== '' && <Text style={{ color: '#FCD34D', fontSize: 13 }}>{message}</Text>}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
};
