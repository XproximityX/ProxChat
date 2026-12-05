import React, { useEffect } from 'react';
import { Social } from '../hooks/useSocial';
import { PARTY_TARGET } from '../services/social';
import { ActionButton, PersonRow, Section, SheetModal, TargetInput, useAction } from './SocialParts';

interface Props {
  /** The joined channel to invite to; null hides the sheet. */
  channel: string | null;
  title: string;
  social: Social;
  onClose: () => void;
}

export const InviteSheet: React.FC<Props> = ({ channel, title, social, onClose }) => {
  const { notice, busy, run, clear } = useAction();
  useEffect(() => {
    clear();
    if (channel !== null) social.refresh();
  }, [channel]);

  const invite = (target: string, who: string) => {
    let count = 0;
    return run(
      async () => { count = await social.inviteToChannel(target, channel!); },
      () => (target === PARTY_TARGET ? `Invited ${count} from your party` : `Invite sent to ${who}`),
    );
  };

  return (
    <SheetModal visible={channel !== null} title={`Invite to ${title}`} onClose={onClose} notice={notice}>
      <TargetInput action="Send Invite" disabled={busy} onSubmit={(target) => invite(target, target)} />
      {social.party && social.party.members.length > 1 && (
        <ActionButton label="Invite Party" tone="primary" disabled={busy} onPress={() => invite(PARTY_TARGET, 'party')} />
      )}
      <Section title="FRIENDS — TAP TO INVITE" empty="No friends added yet.">
        {social.friends.map((f) => (
          <PersonRow
            key={f.accountId}
            callsign={f.callsign}
            detail={f.accountId}
            profile={f}
            onPress={() => invite(f.accountId, f.callsign)}
          />
        ))}
      </Section>
    </SheetModal>
  );
};
