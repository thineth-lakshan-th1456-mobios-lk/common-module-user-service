import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, Matches } from 'class-validator';

export class RequestEmailChangeDto {
  @ApiProperty({
    description: 'New email address to verify before updating the account',
    example: 'new.user@example.com',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail({}, { message: 'email must be a valid email address' })
  email: string;
}

export class RequestMobileChangeDto {
  @ApiProperty({
    description: 'New mobile number in E.164 format',
    example: '+94771234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+[1-9]\d{6,14}$/, {
    message: 'mobileNumber must be in E.164 format (e.g. +94771234567)',
  })
  mobileNumber: string;
}

export class VerifyContactChangeOtpDto {
  @ApiProperty({
    description: 'Numeric OTP sent to the pending contact channel',
    example: '123456',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Matches(/^\d{4,10}$/, {
    message: 'otp must be a numeric verification code',
  })
  otp: string;
}
