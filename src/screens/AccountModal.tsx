import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Platform, SafeAreaView, ScrollView, StatusBar, Text, TextInput, TouchableOpacity, View, Share } from 'react-native';
import { StoredAccount, fetchEscrowKey, getDevice, readAccount, redeemVoucher, renewLease } from '../services/account';
import { leaseMaxDevices, leaseTier, perpetualOf, verifyLease } from '../services/lease';
import { redeemEscrowKey } from '../services/revocation';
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
  const [escrow, setEscrow] = useState('');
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
    setEscrow('');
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
  const plan = !pro ? 'T1 FREE' : !perpetual && trusted?.planType === 'MONTHLY' ? 'T2 PRO' : 'T3 LIFETIME';
  const slot = trusted ? trusted.allowedDeviceIds.indexOf(deviceId) + 1 : 0;
  const maxDevices = account ? leaseMaxDevices(account) : 1;
  const ownKey = escrow || (perpetual ? account?.perpetualKey ?? '' : '');

  const redeem = async () => {
    if (!account) return;
    setBusy(true);
    setMessage('');
    try {
      // An escrow key is checked on the phone; a voucher code needs the server.
      if (/^\s*px-perp:/i.test(code)) {
        const offline = await redeemEscrowKey(code.trim());
        await load();
        if (!offline.ok) {
          setMessage(offline.error);
          return;
        }
        setCode('');
        onUpgraded('pro');
        setShowUpgrade(false);
        setMessage('Escrow key accepted. T3 LIFETIME is active, with no expiry.');
        return;
      }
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
        setMessage('Voucher redeemed. Your plan is active.');
      } else {
        setMessage('Voucher redeemed. Exit and sign in again to activate it.');
      }
    } finally {
      setBusy(false);
    }
  };

  const showEscrowKey = async () => {
    if (!account) return;
    setBusy(true);
    setMessage('');
    const result = await fetchEscrowKey(account);
    if (result.ok) setEscrow(result.key);
    else setMessage(result.error);
    setBusy(false);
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

          {plan === 'T3 LIFETIME' && (
            <View style={box}>
              <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Perpetual Escrow Key</Text>
              <Text style={{ color: '#9CA3AF', fontSize: 12 }}>Keep it somewhere safe: it restores T3 on this account without any server.</Text>
              {ownKey ? (
                <>
                  <Text selectable style={{ color: '#FFFFFF', fontSize: 12 }}>{ownKey}</Text>
                  <TouchableOpacity onPress={() => { Share.share({ message: ownKey }).catch(() => {}); }} style={{ borderWidth: 1, borderColor: '#4B5563', paddingVertical: 12, borderRadius: 10, alignItems: 'center' }}>
                    <Text style={{ color: '#9CA3AF', fontSize: 13, fontWeight: '600' }}>Copy / Share</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <TouchableOpacity disabled={busy} onPress={showEscrowKey} style={{ borderWidth: 1, borderColor: '#4B5563', paddingVertical: 12, borderRadius: 10, alignItems: 'center' }}>
                  <Text style={{ color: '#9CA3AF', fontSize: 13, fontWeight: '600' }}>Get My Escrow Key</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          <View style={box}>
            <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Redeem Voucher / Escrow Key</Text>
            <TextInput
              style={{ backgroundColor: '#000000', color: '#FFFFFF', padding: 12, borderRadius: 8, borderWidth: 1, borderColor: '#2A2F3A', fontSize: 15 }}
              placeholder="VCH-XXXX-XXXX or PX-PERP:…"
              placeholderTextColor="#6B7280"
              // Escrow keys are case-sensitive; the server upper-cases voucher codes itself.
              autoCapitalize="none"
              autoCorrect={false}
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

          {message !== '' && <Text style={{ color: '#FCD34D', fontSize: 13 }}>{message}</Text>}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
};
