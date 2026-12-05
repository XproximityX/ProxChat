/** Shared design tokens: one OLED canvas, two surfaces, hairline borders. */
import { StyleSheet, TextStyle } from 'react-native';

export const colors = {
  bg: '#000000',
  surface1: '#0B0C10',
  surface2: '#13151C',
  borderSubtle: '#1E212B',
  borderStrong: '#2D3240',

  text: '#FFFFFF',
  textSecondary: '#D1D5DB',
  textMuted: '#9CA3AF',
  textDim: '#6B7280',

  accent: '#3B82F6',
  accentFill: '#1D4ED8',
  accentSoft: '#0E1830',
  accentText: '#93C5FD',

  success: '#22C55E',
  successSoft: '#0A1F13',
  successText: '#4ADE80',

  warn: '#F59E0B',
  warnSoft: '#241704',
  warnText: '#FCD34D',

  danger: '#EF4444',
  dangerSoft: '#240D10',
  dangerBorder: '#5B1D22',
  dangerText: '#FCA5A5',

  /** Category and sub-category rows: cyan, so they never read as a gold (silent) voice channel. */
  folder: '#06B6D4',
  folderText: '#C5E4EA',
  /** Thin outline of a closed folder; an open one is gold. */
  folderOutline: '#94A3B8',
  /** Tree guide lines. */
  rail: '#22262E',
  /** Voice channel pills in the tree. */
  voiceSurface: '#0F1115',

  /** Pro and Relay accents. */
  gold: '#D4AF37',

  /** Someone talking on a channel whose audio is muted here. */
  mutedTalk: '#007AFF',
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;

export const radius = { sm: 8, md: 12, lg: 16, pill: 999 } as const;

export const size = {
  /** Status pills and inline card buttons. */
  compact: 36,
  /** Control deck buttons. */
  control: 44,
  input: 48,
} as const;

export const hairline = StyleSheet.hairlineWidth;

/** For every counter, so that changing digits do not shift the layout. */
export const tabular: TextStyle = { fontVariant: ['tabular-nums'] };
