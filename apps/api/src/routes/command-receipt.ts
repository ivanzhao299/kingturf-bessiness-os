/** Add an immutable command-event receipt without enumerating projected fields. */
export function withCommandReceipt<T extends Record<string, unknown>>(
  projection: Partial<T>,
  receiptId: string | undefined,
): Partial<T> | (Partial<T> & Readonly<{ receiptId: string }>) {
  if (typeof receiptId !== 'string') return projection;
  const descriptors = Object.getOwnPropertyDescriptors(projection) as PropertyDescriptorMap;
  descriptors.receiptId = {
    value: receiptId,
    enumerable: true,
    configurable: true,
    writable: false,
  };
  return Object.create(
    Object.getPrototypeOf(projection) as object | null,
    descriptors,
  ) as Partial<T> & Readonly<{ receiptId: string }>;
}
