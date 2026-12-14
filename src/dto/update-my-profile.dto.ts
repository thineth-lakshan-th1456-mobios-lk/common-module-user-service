import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { ALLOWED_GENDERS, Gender } from './complete-profile.dto';

export class UpdateMyProfileDto {
  @ApiPropertyOptional({
    description: 'Updated display name (non-empty)',
    example: 'Bhanuka Prabhath',
    maxLength: 120,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'name must not be empty' })
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({
    description: 'User gender',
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
    description: 'Date of birth in YYYY-MM-DD format',
    example: '2001-05-15',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'dob must not be empty' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'dob must be a valid date in YYYY-MM-DD format',
  })
  dob?: string;

  @ApiPropertyOptional({
    description:
      'Mobile number string (preserves leading zeros, e.g. 0771234567 or +94771234567)',
    example: '+94771234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'mobileNumber must not be empty' })
  @Matches(/^\+?[0-9]{7,15}$/, {
    message: 'mobileNumber must be 7 to 15 digits with an optional leading +',
  })
  mobileNumber?: string;
}
