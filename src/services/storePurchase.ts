/**
 * Placeholder for the native store subscription. To enable it: add react-native-iap or RevenueCat with its keys,
 * create the product below in App Store Connect and Play Console, and have the server verify the receipt before it
 * upgrades the account. The app must not link to any outside payment page.
 */
export const MONTHLY_PRODUCT_ID = 'proxchat_pro_monthly';

export interface PurchaseResult {
  ok: boolean;
  message: string;
}

export async function purchaseMonthly(): Promise<PurchaseResult> {
  return { ok: false, message: 'Store subscriptions are not available yet.' };
}
