import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MinLength,
} from 'class-validator';
import { ALLOWED_GENDERS, Gender } from './complete-profile.dto';

export class RegisterUserDto {
  @ApiProperty({ example: 'Jane Doe' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 'jane@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'StrongPass123!' })
  @IsString()
  @MinLength(6)
  password: string;

  @ApiPropertyOptional({
    description: 'Optional mobile number in E.164 format',
    example: '+94771234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/, {
    message: 'mobile_number must be in E.164 format (e.g. +94771234567)',
  })
  mobile_number?: string;

  @ApiPropertyOptional({
    description: 'Optional user gender',
    enum: ALLOWED_GENDERS,
    example: 'MALE',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsOptional()
  @IsString()
  @IsIn(ALLOWED_GENDERS)
  gender?: Gender;

  @ApiPropertyOptional({
    description: 'Optional date of birth in YYYY-MM-DD format',
    example: '2001-11-03',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'dob must be a valid date in YYYY-MM-DD format',
  })
  dob?: string;

  @ApiPropertyOptional({
    description:
      'Registration channel (defaults to email, or mobile when mobile_number is provided explicitly)',
    enum: ['email', 'mobile'],
    example: 'email',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsOptional()
  @IsIn(['email', 'mobile'])
  registrationChannel?: 'email' | 'mobile';

  @IsOptional()
  @IsBoolean()
  simulateUserFailure?: boolean;

  @IsOptional()
  @IsBoolean()
  simulateAuthPoison?: boolean;
}
