import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, Matches } from 'class-validator';
import {
  ALLOWED_VERIFICATION_CHANNELS,
  VerificationChannel,
} from '../config/account-verification.config';

export class VerifyOtpDto {
  @ApiProperty({
    description: '6-digit numeric verification OTP',
    example: '482913',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{6}$/, { message: 'otp must be a 6-digit numeric code' })
  otp!: string;
}

export class VerifyEmailDto extends VerifyOtpDto {}

export class VerifyMobileDto extends VerifyOtpDto {}

export class ResendVerificationDto {
  @ApiProperty({
    description: 'Verification channel to resend',
    enum: ALLOWED_VERIFICATION_CHANNELS,
    example: 'email',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsString()
  @IsNotEmpty()
  @IsIn(ALLOWED_VERIFICATION_CHANNELS)
  channel!: VerificationChannel;
}

export class VerificationStatusDataDto {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  userId!: string;

  @ApiPropertyOptional({ example: 'email', nullable: true })
  registrationChannel!: string | null;

  @ApiProperty({ example: false })
  emailVerified!: boolean;

  @ApiPropertyOptional({ example: null, nullable: true })
  emailVerifiedAt!: string | null;

  @ApiProperty({ example: false })
  mobileVerified!: boolean;

  @ApiPropertyOptional({ example: null, nullable: true })
  mobileVerifiedAt!: string | null;

  @ApiProperty({ example: false })
  accountVerified!: boolean;

  @ApiPropertyOptional({ example: null, nullable: true })
  accountVerifiedAt!: string | null;

  @ApiProperty({
    type: [String],
    example: ['email'],
  })
  requiredChannels!: VerificationChannel[];
}
