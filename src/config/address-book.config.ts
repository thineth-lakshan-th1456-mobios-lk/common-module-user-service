import { Injectable, OnModuleInit } from '@nestjs/common';

export const DEFAULT_USER_MAX_ADDRESSES = 10;

@Injectable()
export class AddressBookConfig implements OnModuleInit {
  private readonly maxAddresses: number;

  constructor() {
    this.maxAddresses = AddressBookConfig.validateMaxAddresses(
      process.env.USER_MAX_ADDRESSES,
    );
  }

  onModuleInit(): void {
    // Constructor performs fail-fast validation; kept explicit for NestJS lifecycle clarity.
  }

  getMaxAddresses(): number {
    return this.maxAddresses;
  }

  static validateMaxAddresses(rawValue: string | undefined): number {
    if (rawValue === undefined || rawValue.trim() === '') {
      return DEFAULT_USER_MAX_ADDRESSES;
    }

    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid USER_MAX_ADDRESSES ("${rawValue}"). Expected a positive integer.`,
      );
    }

    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid USER_MAX_ADDRESSES ("${rawValue}"). Expected a positive integer.`,
      );
    }

    return parsed;
  }
}
