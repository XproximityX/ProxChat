/** Website, legal and support links, shown on the sign-in and Account screens. */
import React from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { DELETE_ACCOUNT_URL, PRIVACY_URL, SUPPORT_URL, TERMS_URL, WEBSITE_URL } from '../config/webLinks';
import { colors, space } from '../theme/tokens';

const LINKS = [
  ['Website', WEBSITE_URL],
  ['Support', SUPPORT_URL],
  ['Privacy Policy', PRIVACY_URL],
  ['Terms of Use', TERMS_URL],
  ['Delete Account', DELETE_ACCOUNT_URL],
] as const;

export const LegalLinks: React.FC = () => (
  <View style={styles.row}>
    {LINKS.map(([label, url]) => (
      <Text key={url} style={styles.link} accessibilityRole="link" onPress={() => { Linking.openURL(url).catch(() => {}); }}>
        {label}
      </Text>
    ))}
  </View>
);

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: space.lg },
  link: { color: colors.accentText, fontSize: 13, fontWeight: '600', paddingVertical: space.xs },
});
