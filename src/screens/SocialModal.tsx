import React, { useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { ActionButton, PersonRow, Section, SheetModal, TargetInput, useAction } from '../components/SocialParts';
import { Social, SocialWrite } from '../hooks/useSocial';
import { PARTY_TARGET, SocialAccount } from '../services/social';
import { colors, radius, size, space } from '../theme/tokens';

const TABS = ['Friends', 'Party', 'Blocked'] as const;
type Tab = (typeof TABS)[number];

interface Props {
  visible: boolean;
  social: Social;
  /** Connected WAN channel the party can be invited to; null if there is none. */
  activeChannel: { name: string; title: string } | null;
  onClose: () => void;
}

export const SocialModal: React.FC<Props> = ({ visible, social, activeChannel, onClose }) => {
  const [tab, setTab] = useState<Tab>('Friends');
  const { notice, busy, run, clear } = useAction();
  const { friends, party, partyInvites, blocked } = social;

  useEffect(() => {
    if (!visible) return;
    clear();
    // An invite waiting for an answer is what the badge dot pointed at.
    if (partyInvites.length > 0) setTab('Party');
    social.refresh();
  }, [visible]);

  const write = (path: SocialWrite, body?: object, done?: string) => run(() => social.write(path, body), done);
  const partyInvite = (target: string, who: string) => write('party/invite', { target }, `Party invite sent to ${who}`);
  const confirmBlock = (account: SocialAccount) =>
    Alert.alert('Block', `Block ${account.callsign}? They are removed from your friends and cannot invite you.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Block', style: 'destructive', onPress: () => write('block', { target: account.accountId }) },
    ]);
  const taken = new Set([...(party?.members ?? []), ...(party?.pendingInvites ?? [])].map((m) => m.accountId));
  const invitable = friends.filter((f) => !taken.has(f.accountId));

  return (
    <SheetModal visible={visible} title="Friends / Party" onClose={onClose} notice={notice}>
      <View style={styles.tabs}>
        {TABS.map((name) => (
          <TouchableOpacity
            key={name}
            onPress={() => { setTab(name); clear(); }}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === name }}
            style={[styles.tab, tab === name && styles.tabActive]}
          >
            <Text style={[styles.tabText, tab === name && { color: colors.text }]}>{name}</Text>
            {name === 'Party' && partyInvites.length > 0 && <View style={styles.dot} />}
          </TouchableOpacity>
        ))}
      </View>

      {!social.online && <Text style={styles.offline}>No server session: connect to the internet to use social features.</Text>}

      {tab === 'Friends' && (
        <>
          <TargetInput action="Add" disabled={busy} onSubmit={(target) => write('friends/add', { target }, `${target} added`)} />
          <Section title={`FRIENDS (${friends.length})`} empty="No friends added yet.">
            {friends.map((f) => (
              <PersonRow key={f.accountId} callsign={f.callsign} detail={f.accountId} profile={f}>
                <ActionButton label="Party Invite" tone="primary" disabled={busy || taken.has(f.accountId)} onPress={() => partyInvite(f.accountId, f.callsign)} />
                <ActionButton label="Remove" disabled={busy} onPress={() => write('friends/remove', { targetAccountId: f.accountId })} />
                <ActionButton label="Block" tone="danger" disabled={busy} onPress={() => confirmBlock(f)} />
              </PersonRow>
            ))}
          </Section>
        </>
      )}

      {tab === 'Party' && (
        <>
          {partyInvites.length > 0 && (
            <Section title="PARTY INVITES">
              {partyInvites.map((invite) => {
                const leader = invite.members.find((m) => m.accountId === invite.leaderId) ?? invite.members[0];
                return (
                  <PersonRow key={invite.partyId} callsign={`${leader?.callsign ?? 'Someone'}'s party`} detail={invite.members.map((m) => m.callsign).join(', ')}>
                    <ActionButton label="Accept" tone="primary" disabled={busy} onPress={() => write('party/accept', { partyId: invite.partyId })} />
                    <ActionButton label="Ignore" disabled={busy} onPress={() => social.ignoreParty(invite.partyId)} />
                  </PersonRow>
                );
              })}
            </Section>
          )}

          <Section title={party ? `YOUR PARTY (${party.members.length})` : 'YOUR PARTY'} empty="You are not in a party. Invite someone to start one.">
            {party?.members.map((m) => (
              <PersonRow key={m.accountId} callsign={m.callsign} detail={m.accountId === party.leaderId ? `${m.accountId} • Leader` : m.accountId} profile={m} />
            ))}
            {party?.pendingInvites.map((p) => (
              <PersonRow key={p.accountId} callsign={p.callsign} detail="Invited, not joined yet" />
            ))}
          </Section>

          {party && party.members.length > 1 && activeChannel && (
            <ActionButton
              label={`Invite Party to Active Channel (${activeChannel.title})`}
              tone="primary"
              disabled={busy}
              onPress={() => run(() => social.inviteToChannel(PARTY_TARGET, activeChannel.name), `Party invited to ${activeChannel.title}`)}
            />
          )}
          {party && <ActionButton label="Leave Party" tone="danger" disabled={busy} onPress={() => write('party/leave')} />}

          <TargetInput action="Invite" disabled={busy} onSubmit={(target) => partyInvite(target, target)} />
          <Section title="INVITE FROM FRIENDS" empty="No friends left to invite.">
            {invitable.map((f) => (
              <PersonRow key={f.accountId} callsign={f.callsign} detail={f.accountId} profile={f}>
                <ActionButton label="Party Invite" tone="primary" disabled={busy} onPress={() => partyInvite(f.accountId, f.callsign)} />
              </PersonRow>
            ))}
          </Section>
        </>
      )}

      {tab === 'Blocked' && (
        <Section title={`BLOCKED (${blocked.length})`} empty="Nobody is blocked.">
          {blocked.map((b) => (
            <PersonRow key={b.accountId} callsign={b.callsign} detail={b.accountId}>
              <ActionButton label="Unblock" disabled={busy} onPress={() => write('unblock', { targetAccountId: b.accountId })} />
            </PersonRow>
          ))}
        </Section>
      )}
    </SheetModal>
  );
};

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', gap: space.xs, padding: space.xs, borderRadius: radius.md, backgroundColor: colors.surface1 },
  tab: { flex: 1, height: size.compact, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs, borderRadius: radius.sm },
  tabActive: { backgroundColor: colors.surface2 },
  tabText: { color: colors.textMuted, fontSize: 13, fontWeight: '700' },
  dot: { width: 7, height: 7, borderRadius: radius.pill, backgroundColor: colors.warn },
  offline: { color: colors.warnText, fontSize: 13 },
});
