/** Pieces shared by the Friends / Party modal and the channel invite sheet. */
import React, { useRef, useState } from 'react';
import { Modal, Platform, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { SocialProfile } from '../services/social';
import { colors, hairline, radius, size, space } from '../theme/tokens';

export interface Notice {
  text: string;
  failed: boolean;
}

/** Runs one action at a time and reports how it went. */
export function useAction() {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = async (action: () => Promise<unknown>, done: string | (() => string) = '') => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await action();
      const text = typeof done === 'function' ? done() : done;
      if (text) setNotice({ text, failed: false });
      return true;
    } catch (err) {
      setNotice({ text: (err as Error).message, failed: true });
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { notice, busy, run, clear: () => setNotice(null) };
}

export const SheetModal: React.FC<{
  visible: boolean;
  title: string;
  onClose: () => void;
  notice: Notice | null;
  children: React.ReactNode;
}> = ({ visible, title, onClose, notice, children }) => (
  <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
    <SafeAreaView style={styles.screen}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <Text numberOfLines={1} style={styles.title}>{title}</Text>
          <TouchableOpacity onPress={onClose} accessibilityLabel={`Close ${title}`} hitSlop={8}>
            <Text style={styles.done}>Done</Text>
          </TouchableOpacity>
        </View>
        {notice && <Text style={[styles.notice, { color: notice.failed ? colors.dangerText : colors.successText }]}>{notice.text}</Text>}
        {children}
      </ScrollView>
    </SafeAreaView>
  </Modal>
);

export const ActionButton: React.FC<{
  label: string;
  onPress: () => void;
  tone?: 'primary' | 'danger';
  disabled?: boolean;
}> = ({ label, onPress, tone, disabled }) => (
  <TouchableOpacity
    onPress={onPress}
    disabled={disabled}
    accessibilityRole="button"
    style={[styles.button, tone === 'primary' && styles.primary, tone === 'danger' && styles.danger, disabled && styles.disabled]}
  >
    <Text style={[styles.buttonText, tone === 'danger' && { color: colors.dangerText }]}>{label}</Text>
  </TouchableOpacity>
);

/** An Account ID / callsign field with its send button. The text is kept when the action fails. */
export const TargetInput: React.FC<{
  action: string;
  disabled?: boolean;
  onSubmit: (target: string) => Promise<boolean>;
}> = ({ action, disabled, onSubmit }) => {
  const [value, setValue] = useState('');
  const target = value.trim();
  const submit = async () => {
    if (target && !disabled && (await onSubmit(target))) setValue('');
  };
  return (
    <View style={styles.inputRow}>
      <TextInput
        style={styles.input}
        placeholder="Account ID or Callsign"
        placeholderTextColor={colors.textDim}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="send"
        value={value}
        onChangeText={setValue}
        onSubmitEditing={submit}
      />
      <ActionButton label={action} tone="primary" disabled={disabled || !target} onPress={submit} />
    </View>
  );
};

export const Section: React.FC<{ title: string; empty?: string; children?: React.ReactNode }> = ({ title, empty, children }) => (
  <View style={styles.section}>
    <Text style={styles.sectionTitle}>{title}</Text>
    {React.Children.toArray(children).length > 0 ? children : <Text style={styles.empty}>{empty}</Text>}
  </View>
);

/** One account: callsign, tier and presence when known, and its actions. */
export const PersonRow: React.FC<{
  callsign: string;
  detail: string;
  profile?: SocialProfile;
  onPress?: () => void;
  children?: React.ReactNode;
}> = ({ callsign, detail, profile, onPress, children }) => (
  <TouchableOpacity accessible={Boolean(onPress)} disabled={!onPress} onPress={onPress} style={styles.row}>
    <View style={styles.identity}>
      {profile && (
        <View
          accessibilityLabel={profile.online ? 'Online' : 'Offline'}
          style={[styles.presence, profile.online && { backgroundColor: colors.success }]}
        />
      )}
      <Text numberOfLines={1} style={styles.callsign}>{callsign}</Text>
      {profile && <Text style={styles.pill}>{profile.tier.toUpperCase()}</Text>}
    </View>
    <Text numberOfLines={1} style={styles.detail}>{detail}</Text>
    {children && <View style={styles.actions}>{children}</View>}
  </TouchableOpacity>
);

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.lg, gap: space.lg, paddingTop: (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) : 0) + space.lg },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space.md },
  title: { color: colors.text, fontSize: 20, fontWeight: '800', flexShrink: 1 },
  done: { color: colors.accentText, fontSize: 15, fontWeight: '700' },
  notice: { fontSize: 13, fontWeight: '600' },
  button: { minHeight: size.compact, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  primary: { backgroundColor: colors.accentFill, borderColor: colors.accent },
  danger: { backgroundColor: colors.dangerSoft, borderColor: colors.dangerBorder },
  disabled: { opacity: 0.45 },
  buttonText: { color: colors.text, fontSize: 13, fontWeight: '700' },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  input: { flex: 1, height: size.control, backgroundColor: colors.surface1, color: colors.text, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderSubtle, fontSize: 15 },
  section: { gap: space.sm },
  sectionTitle: { color: colors.textMuted, fontSize: 12, fontWeight: '700', letterSpacing: 0.5 },
  empty: { color: colors.textDim, fontSize: 13 },
  row: { backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.borderStrong, borderRadius: radius.md, padding: space.md, gap: space.xs },
  identity: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  presence: { width: 8, height: 8, borderRadius: radius.pill, backgroundColor: colors.textDim },
  callsign: { color: colors.text, fontSize: 15, fontWeight: '700', flexShrink: 1 },
  pill: { color: colors.accentText, backgroundColor: colors.accentSoft, fontSize: 10, fontWeight: '800', paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: radius.pill, overflow: 'hidden' },
  detail: { color: colors.textMuted, fontSize: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.xs },
});
