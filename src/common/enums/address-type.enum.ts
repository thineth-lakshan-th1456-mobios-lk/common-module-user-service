export enum AddressType {
  SHIPPING = 'SHIPPING',
  BILLING = 'BILLING',
  BOTH = 'BOTH',
}

export const ALLOWED_ADDRESS_TYPES: readonly AddressType[] = [
  AddressType.SHIPPING,
  AddressType.BILLING,
  AddressType.BOTH,
];
