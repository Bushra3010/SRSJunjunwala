const ONES = ["", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE", "TEN", "ELEVEN", "TWELVE", "THIRTEEN", "FOURTEEN", "FIFTEEN", "SIXTEEN", "SEVENTEEN", "EIGHTEEN", "NINETEEN"];
const TENS = ["", "", "TWENTY", "THIRTY", "FORTY", "FIFTY", "SIXTY", "SEVENTY", "EIGHTY", "NINETY"];

const below100 = (n: number) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ""}`);

/** A whole number in words, Indian style: 123450 -> "ONE LAKH TWENTY THREE THOUSAND FOUR HUNDRED FIFTY". */
export function inWords(value: number): string {
  let n = Math.round(Math.abs(value));
  if (n === 0) return "ZERO";
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  n %= 10000000;
  if (crore) parts.push(`${inWords(crore)} CRORE`);
  const lakh = Math.floor(n / 100000);
  n %= 100000;
  if (lakh) parts.push(`${below100(lakh)} LAKH`);
  const thousand = Math.floor(n / 1000);
  n %= 1000;
  if (thousand) parts.push(`${below100(thousand)} THOUSAND`);
  const hundred = Math.floor(n / 100);
  n %= 100;
  if (hundred) parts.push(`${ONES[hundred]} HUNDRED`);
  if (n) parts.push(below100(n));
  return parts.join(" ");
}
