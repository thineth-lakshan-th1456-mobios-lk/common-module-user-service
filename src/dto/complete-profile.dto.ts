import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

export const ALLOWED_GENDERS = [
  'MALE',
  'FEMALE',
  'OTHER',
  'PREFER_NOT_TO_SAY',
] as const;

export type Gender = (typeof ALLOWED_GENDERS)[number];

export class CompleteProfileDto {
  @ApiProperty({
    description: 'User gender',
    enum: ALLOWED_GENDERS,
    example: 'MALE',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @IsNotEmpty()
  @IsIn(ALLOWED_GENDERS)
  gender!: Gender;

  @ApiProperty({
    description: 'Date of birth in YYYY-MM-DD format',
    example: '1995-05-15',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'dob must be a valid date in YYYY-MM-DD format',
  })
  dob!: string;

  @ApiProperty({
    description: 'User email address',
    example: 'user@example.com',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @IsNotEmpty()
  @MaxLength(254)
  email!: string;

  @ApiProperty({
    description: 'Mobile number in E.164 format',
    example: '+94771234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+[1-9]\d{6,14}$/, {
    message: 'mobile_number must be in E.164 format (e.g. +94771234567)',
  })
  mobile_number!: string;
}

export class CompleteProfileDataDto {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  userId!: string;

  @ApiProperty({ example: 'user@example.com' })
  email!: string;

  @ApiProperty({ enum: ALLOWED_GENDERS, example: 'MALE' })
  gender!: Gender;

  @ApiProperty({ example: '1995-05-15' })
  dob!: string;

  @ApiProperty({ example: '+94771234567' })
  mobile_number!: string;

  @ApiProperty({ example: true })
  profile_completed!: boolean;

  @ApiProperty({ example: '2026-12-03T11:00:00.000Z' })
  profile_completed_at!: string;
}

export class CompleteProfileResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiProperty({ example: 'Profile completed successfully' })
  message!: string;

  @ApiProperty({ type: CompleteProfileDataDto })
  data!: CompleteProfileDataDto;
}
