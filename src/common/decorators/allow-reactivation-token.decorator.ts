import { SetMetadata } from '@nestjs/common';

export const ALLOW_REACTIVATION_TOKEN_KEY = 'allowReactivationToken';

/**
 * Allows short-lived, action-scoped reactivation tokens (`tokenUse: 'reactivation'`)
 * on the decorated account reactivation endpoint only.
 */
export const AllowReactivationToken = () =>
  SetMetadata(ALLOW_REACTIVATION_TOKEN_KEY, true);
