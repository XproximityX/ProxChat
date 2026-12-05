import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { colors, hairline, radius, space } from '../theme/tokens';

/** The T1 FREE upgrade button: one look on the main HUD and in the Server Browser. */
export const UpgradeBanner: React.FC<{ onPress: () => void }> = ({ onPress }) => (
  <TouchableOpacity onPress={onPress} accessibilityRole="button" style={styles.banner}>
    <Text style={styles.text}>Upgrade to Pro</Text>
  </TouchableOpacity>
);

const styles = StyleSheet.create({
  banner: { borderWidth: hairline, borderColor: colors.accent, borderRadius: radius.sm, backgroundColor: colors.surface1, paddingHorizontal: space.md, paddingVertical: space.sm, alignItems: 'center' },
  text: { color: colors.accentText, fontSize: 12, fontWeight: '700' },
});
