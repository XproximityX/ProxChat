/** The Upgrade screen inside Account: the three store products and Restore Purchases. */
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Platform, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { API_BASE_URL } from '../config/serverEndpoints';
import { getDevice, readAccount, renewLease } from '../services/account';
import { isLease } from '../services/lease';
import { ProductId, STORE_BUILD, STORE_PRODUCTS, buy, loadPrices, restorePurchases, watchStore } from '../services/storePurchase';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';

const PRIVACY_URL = 'https://proxnode.co.nz/privacy';
const TERMS_URL = 'https://proxnode.co.nz/terms';

const BORDER: Record<ProductId, string> = {
  'proxchat.pro.monthly': '#3B82F6',
  'proxchat.pro.annual': '#22C55E',
  'proxchat.pro.lifetime': colors.gold,
};

interface Props {
  /** T3 LIFETIME has nothing left to buy. */
  lifetime: boolean;
  /** The plan may have changed. */
  onChanged: () => void;
}

export const UpgradePanel: React.FC<Props> = ({ lifetime, onChanged }) => {
  const [prices, setPrices] = useState<Partial<Record<ProductId, string>> | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');

  useEffect(() => {
    let active = true;
    loadPrices().then((p) => { if (active) setPrices(p); });
    const unwatch = watchStore((text) => {
      setMessage(text);
      onChanged();
    });
    return () => {
      active = false;
      unwatch();
    };
  }, []);

  const run = async (work: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const text = await work();
      if (text) setMessage(text);
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  /** Not shown in store builds. */
  const redeem = () => run(async () => {
    const account = await readAccount();
    if (!account) return 'Sign in first.';
    try {
      const res = await fetch(`${API_BASE_URL}/auth/redeem-voucher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(await getDevice()), accountId: account.lease.accountId, deviceKey: account.deviceKey, code }),
      });
      const data = await res.json();
      if (!data.ok) return String(data.error ?? 'The voucher was not accepted.');
      if (isLease(data.lease)) await renewLease(data.lease);
      setCode('');
      return 'Voucher redeemed.';
    } catch {
      return 'Could not reach the server.';
    }
  });

  return (
    <View style={styles.box}>
      {!lifetime && STORE_PRODUCTS.map((product) => (
        <TouchableOpacity
          key={product.id}
          disabled={busy}
          onPress={() => run(() => buy(product.id))}
          accessibilityRole="button"
          style={[styles.product, { borderColor: BORDER[product.id] }]}
        >
          <View style={styles.productText}>
            <Text style={[styles.title, !product.subscription && { color: colors.gold }]}>{product.title}</Text>
            <Text style={styles.note}>{product.note}</Text>
          </View>
          {prices === null
            ? <ActivityIndicator color={colors.textMuted} />
            : <Text style={styles.price}>{prices[product.id] ?? 'Price unavailable'}</Text>}
        </TouchableOpacity>
      ))}
      {lifetime && <Text style={styles.note}>You have T3 LIFETIME.</Text>}

      <TouchableOpacity disabled={busy} onPress={() => run(restorePurchases)} accessibilityRole="button" style={styles.secondary}>
        {busy ? <ActivityIndicator color={colors.text} /> : <Text style={styles.secondaryText}>Restore Purchases</Text>}
      </TouchableOpacity>
      {message !== '' && <Text style={styles.message} accessibilityLiveRegion="polite">{message}</Text>}

      {!lifetime && (
        <Text style={styles.legal}>
          Payment is charged to your {Platform.OS === 'ios' ? 'Apple ID' : 'Google Play account'}. A subscription renews
          automatically unless cancelled at least 24 hours before the period ends; manage or cancel it in your store
          account settings. Buying T3 LIFETIME does not cancel a running subscription.
        </Text>
      )}
      <View style={styles.legalLinks}>
        <Text style={styles.link} accessibilityRole="link" onPress={() => Linking.openURL(PRIVACY_URL)}>Privacy Policy</Text>
        <Text style={styles.link} accessibilityRole="link" onPress={() => Linking.openURL(TERMS_URL)}>Terms of Use</Text>
      </View>

      {!STORE_BUILD && !lifetime && (
        <>
          <Text style={styles.link} accessibilityRole="link" onPress={() => Linking.openURL(`${API_BASE_URL}/upgrade`)}>
            Upgrade on proxnode.co.nz
          </Text>
          <View style={styles.voucher}>
            <TextInput
              style={styles.input}
              placeholder="VCH-XXXX-XXXX"
              placeholderTextColor={colors.textDim}
              autoCapitalize="characters"
              autoCorrect={false}
              value={code}
              onChangeText={setCode}
            />
            <TouchableOpacity disabled={busy || !code.trim()} onPress={redeem} style={[styles.secondary, styles.redeem]}>
              <Text style={styles.secondaryText}>Redeem</Text>
            </TouchableOpacity>
          </View>
        </>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  box: { gap: space.sm },
  product: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: 1, backgroundColor: colors.surface1 },
  productText: { flex: 1 },
  title: { color: colors.text, fontSize: 15, fontWeight: '700' },
  note: { color: colors.textMuted, fontSize: 12 },
  price: { color: colors.text, fontSize: 14, fontWeight: '800', ...tabular },
  secondary: { height: size.input, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: hairline, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  secondaryText: { color: colors.text, fontSize: 14, fontWeight: '700' },
  message: { color: colors.warnText, fontSize: 13 },
  legal: { color: colors.textDim, fontSize: 11, lineHeight: 15 },
  link: { color: colors.accentText, fontSize: 13, fontWeight: '600', paddingVertical: space.xs },
  legalLinks: { flexDirection: 'row', flexWrap: 'wrap', gap: space.lg },
  voucher: { flexDirection: 'row', gap: space.sm },
  input: { flex: 1, height: size.input, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderSubtle, color: colors.text, backgroundColor: colors.bg },
  redeem: { paddingHorizontal: space.lg },
});
