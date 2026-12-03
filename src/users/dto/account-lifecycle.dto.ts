import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

export const ALLOWED_REASON_CODES = [
  'USER_REQUESTED',
  'ADMIN_ACTION',
  'POLICY_VIOLATION',
  'SECURITY_CONCERN',
] as const;

export type AccountReasonCode = (typeof ALLOWED_REASON_CODES)[number];

export class AccountLifecycleActionDto {
  @ApiPropertyOptional({
    description:
      'Optional predefined non-PII reason code for audit and lifecycle events',
    enum: ALLOWED_REASON_CODES,
    example: 'USER_REQUESTED',
  })
  @IsOptional()
  @IsIn(ALLOWED_REASON_CODES)
  reasonCode?: AccountReasonCode;
}

export class AccountLifecycleInitiatedDataDto {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  userId!: string;

  @ApiProperty({
    enum: [
      'PENDING_DEACTIVATION',
      'PENDING_DELETION',
      'PENDING_REACTIVATION',
      'DEACTIVATED',
      'DELETED',
      'ACTIVE',
    ],
    example: 'PENDING_DEACTIVATION',
  })
  status!: string;
}

export class AccountLifecycleInitiatedResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiProperty({ example: 'Account deactivation initiated' })
  message!: string;

  @ApiProperty({ type: AccountLifecycleInitiatedDataDto })
  data!: AccountLifecycleInitiatedDataDto;
}
