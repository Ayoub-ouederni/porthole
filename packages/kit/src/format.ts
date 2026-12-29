/** Numbers as people read them. */

/** `1234567` with 3 decimals becomes `1,234.567`. Nothing is rounded; zeros at the end go. */
export function formatAmount(value: bigint, decimals: number): string {
  const digits = (value < 0n ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals).replace(/\B(?=(\d{3})+$)/g, ",");
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** The inverse of `formatAmount`, for what people type: `1.5` with 3 decimals is `1500`. */
export function parseAmount(text: string, decimals: number): bigint {
  const [, whole, fraction = ""] = /^(\d+)(?:\.(\d+))?$/.exec(text.trim()) ?? [];
  if (whole === undefined || fraction.length > decimals) throw new Error(`"${text}" is not an amount.`);
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}
