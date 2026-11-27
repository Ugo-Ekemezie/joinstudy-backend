import AppError from '../../error-helpers/appError';

/**
 * Participant Stage 6 (canvas 6.2): how people in each country can be paid. Everything goes through Flutterwave.
 * Nigeria: any bank account (OPay, PalmPay, Moniepoint, Kuda and the other digital banks count as banks).
 * Ghana: mobile money or a bank. Kenya: M-Pesa or a bank.
 * Bank lists come from Flutterwave (payouts/banks.ts); `institutions` here are only the fixed ones.
 */
export type PayoutMethod = 'bank' | 'mobile-money';
export interface MethodOption {
  method: PayoutMethod;
  label: string;
  note: string;
  /** What to choose (bank or network) and what to type. */
  institutionLabel: string | null;
  institutions: string[];
  accountLabel: string;
  accountHint: string;
}

export const LOCAL_CURRENCY: Record<string, string> = { Nigeria: 'NGN', Ghana: 'GHS', Kenya: 'KES' };
export const COUNTRY_CODE: Record<string, string> = { Nigeria: 'NG', Ghana: 'GH', Kenya: 'KE' };

/** Flutterwave's codes for mobile money (the "bank" of a mobile money transfer). */
export const MOBILE_MONEY_CODES: Record<string, Record<string, string>> = {
  Ghana: { 'MTN MoMo': 'MTN', 'Telecel Cash': 'VODAFONE', 'AT Money': 'TIGO' },
  Kenya: { 'M-Pesa': 'MPS' },
};

const bank = (accountLabel: string, accountHint: string, note: string): MethodOption => ({
  method: 'bank', label: 'Bank account', note, institutionLabel: 'Bank', institutions: [], accountLabel, accountHint,
});

export const METHODS: Record<string, MethodOption[]> = {
  Nigeria: [bank('Account number (10 digits)', '0123456789', 'Any Nigerian bank, including OPay, PalmPay, Moniepoint and Kuda.')],
  Ghana: [
    { method: 'mobile-money', label: 'Mobile money', note: 'MTN MoMo, Telecel Cash or AT Money.', institutionLabel: 'Network', institutions: Object.keys(MOBILE_MONEY_CODES.Ghana), accountLabel: 'Mobile money number', accountHint: '024 555 0142' },
    bank('Account number', '', 'Any Ghanaian bank.'),
  ],
  Kenya: [
    { method: 'mobile-money', label: 'M-Pesa', note: 'Straight to your M-Pesa.', institutionLabel: null, institutions: ['M-Pesa'], accountLabel: 'M-Pesa number', accountHint: '0712 555 142' },
    bank('Account number', '', 'Any Kenyan bank.'),
  ],
};

/** Calling codes and national number lengths, for mobile money numbers. */
const PHONE_RULES: Record<string, { code: string; digits: number[] }> = {
  Nigeria: { code: '234', digits: [10] },
  Ghana: { code: '233', digits: [9] },
  Kenya: { code: '254', digits: [9] },
};

/** Turns what people type (024…, +233 24…, 23324…) into international digits for their country (no +). */
export function normalisePhone(raw: string, country?: string) {
  const rule = PHONE_RULES[country || ''];
  if (!rule) throw new AppError('Choose where you live first.', 400, 'country_needed');
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) {
    d = d.slice(1);
    if (!d.startsWith(rule.code)) throw new AppError(`Use a ${country} number (it starts with +${rule.code}).`, 400, 'wrong_country');
    d = d.slice(rule.code.length);
  } else if (d.startsWith(rule.code) && rule.digits.includes(d.length - rule.code.length)) {
    d = d.slice(rule.code.length);
  }
  if (d.startsWith('0')) d = d.slice(1);
  if (!/^\d+$/.test(d) || !rule.digits.includes(d.length)) throw new AppError(`That doesn't look like a ${country} mobile number.`, 400, 'bad_phone');
  return `${rule.code}${d}`;
}
