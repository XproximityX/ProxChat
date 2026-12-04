import type { Region } from '../services/servers';

/** South American zones share the "America/" prefix but are not part of US/NA. */
const SOUTH_AMERICA = /^America\/(Araguaina|Argentina|Asuncion|Bahia$|Belem|Boa_Vista|Bogota|Campo_Grande|Caracas|Cayenne|Cuiaba|Fortaleza|Guayaquil|Guyana|La_Paz|Lima|Maceio|Manaus|Montevideo|Noronha|Paramaribo|Porto_Velho|Punta_Arenas|Recife|Rio_Branco|Santarem|Santiago|Sao_Paulo)/;

export function regionOfTimeZone(zone: string): Region {
  if (/^(Australia\/|Pacific\/(Auckland|Chatham)$)/.test(zone)) return 'AU/NZ';
  if (/^(Europe\/(London|Belfast)|GB)$/.test(zone)) return 'UK';
  if (/^Europe\//.test(zone)) return 'EU';
  if (SOUTH_AMERICA.test(zone)) return 'Global';
  if (/^(America\/|US\/|Canada\/|Pacific\/Honolulu$)/.test(zone)) return 'US/NA';
  return 'AU/NZ';
}

/** The region of this phone's time zone; AU/NZ when it says nothing we know. */
export function localRegion(): Region {
  try {
    return regionOfTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone ?? '');
  } catch {
    return 'AU/NZ';
  }
}
