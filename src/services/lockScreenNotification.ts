import { AppState, Platform, PermissionsAndroid } from 'react-native';

export type LockActionId = 'TOGGLE_MIC' | 'TOGGLE_LISTEN' | 'TOGGLE_ROUTE';

interface LockNotificationState {
  channelNames: string[];
  activeSpeakers: string[];
  isMicMuted: boolean;
  isAudioMuted: boolean;
  audioRoute: 'speaker' | 'earpiece';
}

const CHANNEL_ID = 'voice-comms-live';
const CATEGORY_ID = 'voice-comms-controls';
const NOTIF_ID = 'active-voice-session';

let notifeeMod: any = null;
let initialized = false;

const getNotifee = () => {
  if (notifeeMod) return notifeeMod;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    notifeeMod = require('@notifee/react-native');
    return notifeeMod;
  } catch {
    return null;
  }
};

export async function initLockScreenComms(onAction: (action: LockActionId) => void): Promise<() => void> {
  const mod = getNotifee();
  if (!mod?.default) return () => {};
  const notifee = mod.default;
  const { AndroidImportance, AndroidVisibility, EventType } = mod;

  try {
    if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => {});
    }
    await notifee.requestPermission().catch(() => {});

    if (!initialized) {
      if (Platform.OS === 'android') {
        await notifee.createChannel({
          id: CHANNEL_ID,
          name: 'Voice Comms Live Session',
          importance: AndroidImportance.LOW,
          visibility: AndroidVisibility.PUBLIC,
        });
      }

      if (Platform.OS === 'ios') {
        await notifee.setNotificationCategories([
          {
            id: CATEGORY_ID,
            actions: [
              { id: 'TOGGLE_MIC', title: 'Mute / Unmute Mic' },
              { id: 'TOGGLE_LISTEN', title: 'Mute / Unmute All' },
              { id: 'TOGGLE_ROUTE', title: 'Speaker / Earpiece' },
            ],
          },
        ]);
      }

      notifee.onBackgroundEvent(async ({ type, detail }: any) => {
        if (type === EventType.ACTION_PRESS && detail?.pressAction?.id) {
          onAction(detail.pressAction.id as LockActionId);
        }
      });

      initialized = true;
    }

    const unsubscribe = notifee.onForegroundEvent(({ type, detail }: any) => {
      if (type === EventType.ACTION_PRESS && detail?.pressAction?.id) {
        onAction(detail.pressAction.id as LockActionId);
      }
    });

    return unsubscribe;
  } catch {
    return () => {};
  }
}

export async function syncLockScreenNotification(state: LockNotificationState): Promise<void> {
  const mod = getNotifee();
  if (!mod?.default) return;
  if (Platform.OS === 'ios' && AppState.currentState !== 'active') return;
  const notifee = mod.default;
  const { AndroidVisibility } = mod;

  try {
    if (state.channelNames.length === 0) {
      await notifee.cancelNotification(NOTIF_ID).catch(() => {});
      return;
    }

    const title =
      state.activeSpeakers.length > 0
        ? `Speaking: ${state.activeSpeakers.join(', ')}`
        : `Channels: ${state.channelNames.join(', ')}`;

    const body = `Mic: ${state.isMicMuted ? 'MUTED' : 'LIVE'}  •  Audio: ${
      state.isAudioMuted ? 'MUTED' : 'ON'
    }  •  ${state.audioRoute.toUpperCase()}`;

    await notifee.displayNotification({
      id: NOTIF_ID,
      title,
      body,
      android: {
        channelId: CHANNEL_ID,
        ongoing: true,
        onlyAlertOnce: true,
        visibility: AndroidVisibility.PUBLIC,
        pressAction: { id: 'default' },
        actions: [
          {
            title: state.isMicMuted ? 'Unmute Mic' : 'Mute Mic',
            pressAction: { id: 'TOGGLE_MIC' },
          },
          {
            title: state.isAudioMuted ? 'Unmute All' : 'Mute All',
            pressAction: { id: 'TOGGLE_LISTEN' },
          },
          {
            title: state.audioRoute === 'speaker' ? 'Earpiece' : 'Speaker',
            pressAction: { id: 'TOGGLE_ROUTE' },
          },
        ],
      },
      ios: {
        categoryId: CATEGORY_ID,
        interruptionLevel: 'timeSensitive',
        foregroundPresentationOptions: {
          banner: false,
          list: true,
          sound: false,
        },
      },
    });
  } catch {
    // prevent native notification errors from ever crashing voice connect
  }
}

