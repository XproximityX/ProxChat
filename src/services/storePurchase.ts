/**
 * Apple StoreKit and Google Play Billing. A purchase counts only once the server has checked it with the store
 * (POST /iap/verify); only then is the transaction finished and the signed lease applied to this phone.
 * The products must exist under these ids in App Store Connect and Play Console.
 */
import { Platform } from 'react-native';
import type { Purchase } from 'expo-iap';
import { API_BASE_URL } from '../config/serverEndpoints';
import { LOCAL_TOKENS } from '../types/session';
import { readAccount, renewLease, updateAccount } from './account';
import { isLease, parsePerpetualKey } from './lease';

/** Store builds show no outside payment page and no voucher field. Only EXPO_PUBLIC_STORE_BUILD=false turns that off. */
export const STORE_BUILD = process.env.EXPO_PUBLIC_STORE_BUILD !== 'false';

export const STORE_PRODUCTS = [
  { id: 'proxchat.pro.monthly', title: 'T2 PRO Monthly', note: 'Renews every month until cancelled', subscription: true },
  { id: 'proxchat.pro.annual', title: 'T2 PRO Annual', note: 'Renews every year until cancelled', subscription: true },
  { id: 'proxchat.pro.lifetime', title: 'T3 LIFETIME', note: 'One payment, no expiry', subscription: false },
] as const;

export type ProductId = (typeof STORE_PRODUCTS)[number]['id'];

const isProductId = (id: string): id is ProductId => STORE_PRODUCTS.some((p) => p.id === id);
const NO_STORE = 'Store purchases are not available in this build.';

type Iap = typeof import('expo-iap');
let library: Iap | null | undefined;

/** Loaded on first use: a build without the native module (Expo Go, an older dev build) must still start. */
function iap(): Iap | null {
  if (library === undefined) {
    try {
      library = require('expo-iap') as Iap;
    } catch (err) {
      console.warn(`Store: ${(err as Error).message}`);
      library = null;
    }
  }
  return library;
}

interface Config {
  authToken: string;
  /** The account's plan changed: the app picks it up without a new sign-in. */
  onGranted: () => void;
}
let config: Config | null = null;

const watchers = new Set<(message: string) => void>();
const announce = (message: string) => watchers.forEach((w) => w(message));
/** Messages about purchases, which arrive on their own time. */
export function watchStore(watcher: (message: string) => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}

let connection: Promise<boolean> | null = null;

function connect(): Promise<boolean> {
  const store = iap();
  if (!store) return Promise.resolve(false);
  if (!connection) {
    // Before connecting: purchases left unfinished are delivered at once.
    const updated = store.purchaseUpdatedListener((purchase) => {
      verify(purchase).then(announce);
    });
    const failed = store.purchaseErrorListener((error) => {
      announce(store.isUserCancelledError(error) ? '' : error.message);
    });
    connection = store.initConnection().then(Boolean).catch((err: Error) => {
      console.warn(`Store: ${err.message}`);
      return false;
    }).then((ok) => {
      if (!ok) {
        updated.remove();
        failed.remove();
        connection = null; // try again next time
      }
      return ok;
    });
  }
  return connection;
}

const verifying = new Map<string, Promise<string>>();

/** Resolves with what to tell the user. The listener and Restore may report one purchase at the same time. */
function verify(purchase: Purchase): Promise<string> {
  const key = purchase.purchaseToken || purchase.id;
  let running = verifying.get(key);
  if (!running) {
    running = verifyOnce(purchase).finally(() => verifying.delete(key));
    verifying.set(key, running);
  }
  return running;
}

async function verifyOnce(purchase: Purchase): Promise<string> {
  if (!isProductId(purchase.productId)) return '';
  if (purchase.purchaseState === 'pending') return 'The purchase is waiting for approval.';
  const account = await readAccount();
  const session = config;
  // Left unfinished: the store delivers it again.
  if (!session || !account) return 'Sign in while online to activate your purchase.';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${API_BASE_URL}/iap/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.authToken}` },
      body: JSON.stringify({
        accountId: account.lease.accountId,
        platform: Platform.OS,
        productId: purchase.productId,
        transactionId: purchase.id,
        purchaseTokenOrReceipt: purchase.purchaseToken ?? '',
      }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !isLease(data.lease)) {
      return String(data.error ?? 'The server could not check the purchase. Try Restore Purchases later.');
    }
    await renewLease(data.lease);
    const key = typeof data.perpetualKey === 'string' ? data.perpetualKey : '';
    if (key && parsePerpetualKey(key)?.accountId === account.lease.accountId) {
      await updateAccount((a) => ({ ...a, perpetual: true, perpetualKey: key }));
    }
    await iap()?.finishTransaction({ purchase, isConsumable: false });
    session.onGranted();
    return data.tier === 'T3' ? 'T3 LIFETIME is active.' : 'T2 PRO is active.';
  } catch {
    return 'Could not confirm the purchase. It is kept: try Restore Purchases when online.';
  } finally {
    clearTimeout(timer);
  }
}

const ownedPurchases = async (store: Iap) => (await store.getAvailablePurchases()).filter((p) => isProductId(p.productId));

/** Called while signed in; re-sends what the store says is owned, so that renewals reach the server. */
export function configureStore(next: Config): () => void {
  if (LOCAL_TOKENS.includes(next.authToken)) return () => {};
  config = next;
  (async () => {
    const store = iap();
    if (!store || !(await connect())) return;
    for (const purchase of await ownedPurchases(store)) await verify(purchase);
  })().catch((err: Error) => console.warn(`Store sync: ${err.message}`));
  return () => {
    if (config === next) config = null;
  };
}

const offerTokens = new Map<string, string>();

/** Localised store prices by product id; a product the store does not return is missing. */
export async function loadPrices(): Promise<Partial<Record<ProductId, string>>> {
  const store = iap();
  if (!store || !(await connect())) return {};
  const prices: Partial<Record<ProductId, string>> = {};
  for (const subscription of [true, false]) {
    try {
      const skus = STORE_PRODUCTS.filter((p) => p.subscription === subscription).map((p) => p.id);
      for (const product of (await store.fetchProducts({ skus, type: subscription ? 'subs' : 'in-app' })) ?? []) {
        if (!isProductId(product.id)) continue;
        prices[product.id] = product.displayPrice;
        const offers = (product as { subscriptionOffers?: { offerTokenAndroid?: string | null }[] }).subscriptionOffers;
        const token = offers?.[0]?.offerTokenAndroid;
        if (token) offerTokens.set(product.id, token);
      }
    } catch (err) {
      console.warn(`Store prices: ${(err as Error).message}`);
    }
  }
  return prices;
}

/** Opens the store sheet. The outcome arrives through watchStore; this resolves only with why it could not start. */
export async function buy(id: ProductId): Promise<string> {
  const store = iap();
  if (!store || !(await connect())) return NO_STORE;
  if (!config) return 'Connect to the internet and sign in before buying.';
  const product = STORE_PRODUCTS.find((p) => p.id === id)!;
  try {
    if (Platform.OS === 'android' && product.subscription) {
      // Play would bill a second subscription beside the first.
      const other = (await ownedPurchases(store)).find((p) => p.productId !== id && STORE_PRODUCTS.some((s) => s.id === p.productId && s.subscription));
      if (other) return 'You already have a T2 PRO subscription. Cancel it in Google Play before choosing another period.';
    }
    const offerToken = offerTokens.get(id);
    await store.requestPurchase(
      product.subscription
        ? { type: 'subs', request: { apple: { sku: id }, google: { skus: [id], ...(offerToken ? { subscriptionOffers: [{ sku: id, offerToken }] } : {}) } } }
        : { type: 'in-app', request: { apple: { sku: id }, google: { skus: [id] } } },
    );
    return '';
  } catch (err) {
    return store.isUserCancelledError(err) ? '' : (err as Error).message;
  }
}

export async function restorePurchases(): Promise<string> {
  const store = iap();
  if (!store || !(await connect())) return NO_STORE;
  if (!config) return 'Connect to the internet and sign in before restoring.';
  try {
    // Asks the App Store to sync; may prompt for the Apple ID password.
    if (Platform.OS === 'ios') await store.restorePurchases();
    const owned = await ownedPurchases(store);
    if (owned.length === 0) return 'No earlier purchases were found for this store account.';
    // Lifetime last, so that its message is the one shown.
    owned.sort((a, b) => Number(a.productId === 'proxchat.pro.lifetime') - Number(b.productId === 'proxchat.pro.lifetime'));
    let message = '';
    for (const purchase of owned) message = await verify(purchase);
    return message;
  } catch (err) {
    return store.isUserCancelledError(err) ? '' : (err as Error).message;
  }
}
