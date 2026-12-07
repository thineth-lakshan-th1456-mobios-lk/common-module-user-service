import { Injectable, OnModuleInit } from '@nestjs/common';

export type AccountDeletePolicy = 'soft_delete' | 'hard_delete';

export const ALLOWED_ACCOUNT_DELETE_POLICIES: readonly AccountDeletePolicy[] = [
  'soft_delete',
  'hard_delete',
];

@Injectable()
export class AccountPolicyConfig implements OnModuleInit {
  private readonly deletePolicy: AccountDeletePolicy;

  constructor() {
    this.deletePolicy = AccountPolicyConfig.validateDeletePolicy(
      process.env.ACCOUNT_DELETE_POLICY,
    );
  }

  onModuleInit(): void {
    // Constructor performs fail-fast validation; kept explicit for NestJS lifecycle clarity.
  }

  getDeletePolicy(): AccountDeletePolicy {
    return this.deletePolicy;
  }

  static validateDeletePolicy(
    rawValue: string | undefined,
  ): AccountDeletePolicy {
    const normalized = rawValue?.trim();
    if (
      !normalized ||
      !(ALLOWED_ACCOUNT_DELETE_POLICIES as readonly string[]).includes(
        normalized,
      )
    ) {
      throw new Error(
        `Invalid or missing ACCOUNT_DELETE_POLICY ("${rawValue ?? ''}"). Expected one of: ${ALLOWED_ACCOUNT_DELETE_POLICIES.join(', ')}.`,
      );
    }

    return normalized as AccountDeletePolicy;
  }
}
