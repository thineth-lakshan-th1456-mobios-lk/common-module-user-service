import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { AddressType } from '../common/enums/address-type.enum';
import { UserAddress } from '../database/entities/user-address.entity';

function trimString(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

function trimOptionalNullableString(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  return value;
}

function toStrictOptionalNumber(value: unknown): unknown {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || !/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return Number.NaN;
    }
    return Number(trimmed);
  }
  return Number.NaN;
}

export class CreateUserAddressDto {
  @ApiProperty({
    description: 'Short label for the address (e.g. Home, Office)',
    example: 'Home',
    maxLength: 100,
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty({ message: 'label must not be empty' })
  @MaxLength(100)
  label!: string;

  @ApiPropertyOptional({
    description: 'Address usage type',
    enum: AddressType,
    default: AddressType.BOTH,
    example: AddressType.BOTH,
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsOptional()
  @IsEnum(AddressType, {
    message: 'addressType must be one of: SHIPPING, BILLING, BOTH',
  })
  addressType?: AddressType;

  @ApiProperty({
    description: 'Recipient full name',
    example: 'Bhanuka Prabhath',
    maxLength: 120,
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty({ message: 'recipientName must not be empty' })
  @MaxLength(120)
  recipientName!: string;

  @ApiProperty({
    description: 'Contact phone number in E.164 format',
    example: '+94771234567',
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty({ message: 'contactPhone must not be empty' })
  @Matches(/^\+[1-9]\d{6,14}$/, {
    message: 'contactPhone must be in E.164 format (e.g. +94771234567)',
  })
  contactPhone!: string;

  @ApiProperty({
    description: 'Primary street address line',
    example: 'No. 25, Main Street',
    maxLength: 255,
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty({ message: 'line1 must not be empty' })
  @MaxLength(255)
  line1!: string;

  @ApiPropertyOptional({
    description: 'Secondary address line',
    example: 'Near the town',
    maxLength: 255,
    nullable: true,
  })
  @Transform(({ value }) => trimOptionalNullableString(value))
  @IsOptional()
  @IsString()
  @MaxLength(255)
  line2?: string | null;

  @ApiProperty({
    description: 'City or town name',
    example: 'Welimada',
    maxLength: 100,
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty({ message: 'city must not be empty' })
  @MaxLength(100)
  city!: string;

  @ApiPropertyOptional({
    description: 'State or province',
    example: 'Uva Province',
    maxLength: 100,
    nullable: true,
  })
  @Transform(({ value }) => trimOptionalNullableString(value))
  @IsOptional()
  @IsString()
  @MaxLength(100)
  state?: string | null;

  @ApiPropertyOptional({
    description: 'Postal or ZIP code',
    example: '90200',
    maxLength: 32,
    nullable: true,
  })
  @Transform(({ value }) => trimOptionalNullableString(value))
  @IsOptional()
  @IsString()
  @MaxLength(32)
  postalCode?: string | null;

  @ApiProperty({
    description: 'ISO 3166-1 alpha-2 uppercase country code',
    example: 'LK',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @IsNotEmpty({ message: 'countryCode must not be empty' })
  @Matches(/^[A-Z]{2}$/, {
    message:
      'countryCode must be a 2-letter uppercase ISO 3166-1 alpha-2 code (e.g. LK)',
  })
  countryCode!: string;

  @ApiPropertyOptional({
    description: 'Geographic latitude (-90 to 90)',
    example: 6.9061,
    nullable: true,
  })
  @Transform(({ value }) => toStrictOptionalNumber(value))
  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: 'latitude must be a valid number' },
  )
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @ApiPropertyOptional({
    description: 'Geographic longitude (-180 to 180)',
    example: 80.9072,
    nullable: true,
  })
  @Transform(({ value }) => toStrictOptionalNumber(value))
  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: 'longitude must be a valid number' },
  )
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @ApiPropertyOptional({
    description: 'Whether this address is the user default address',
    default: false,
    example: true,
  })
  @IsOptional()
  @IsBoolean({ message: 'isDefault must be a boolean' })
  isDefault?: boolean;
}

const UPDATABLE_ADDRESS_FIELDS: ReadonlyArray<keyof CreateUserAddressDto> = [
  'label',
  'addressType',
  'recipientName',
  'contactPhone',
  'line1',
  'line2',
  'city',
  'state',
  'postalCode',
  'countryCode',
  'latitude',
  'longitude',
  'isDefault',
];

function hasAnyDefinedAddressField(dto: UpdateUserAddressDto): boolean {
  return UPDATABLE_ADDRESS_FIELDS.some((field) => dto[field] !== undefined);
}

export class UpdateUserAddressDto extends PartialType(CreateUserAddressDto) {
  @ValidateIf(
    (o: UpdateUserAddressDto) =>
      o.label !== undefined || !hasAnyDefinedAddressField(o),
  )
  @IsDefined({
    message: 'At least one updatable address field must be provided',
  })
  override label?: string;
}

export class ListUserAddressesQueryDto {
  @ApiPropertyOptional({
    description: 'Optional filter by address type',
    enum: AddressType,
    example: AddressType.SHIPPING,
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsOptional()
  @IsEnum(AddressType, {
    message: 'addressType must be one of: SHIPPING, BILLING, BOTH',
  })
  addressType?: AddressType;
}

export class UserAddressResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  userId!: string;

  @ApiProperty({ example: 'Home' })
  label!: string;

  @ApiProperty({ enum: AddressType, example: AddressType.BOTH })
  addressType!: AddressType;

  @ApiProperty({ example: 'Bhanuka Prabhath' })
  recipientName!: string;

  @ApiProperty({ example: '+94771234567' })
  contactPhone!: string;

  @ApiProperty({ example: 'No. 25, Main Street' })
  line1!: string;

  @ApiPropertyOptional({ example: 'Near the town', nullable: true })
  line2!: string | null;

  @ApiProperty({ example: 'Welimada' })
  city!: string;

  @ApiPropertyOptional({ example: 'Uva Province', nullable: true })
  state!: string | null;

  @ApiPropertyOptional({ example: '90200', nullable: true })
  postalCode!: string | null;

  @ApiProperty({ example: 'LK' })
  countryCode!: string;

  @ApiPropertyOptional({ example: 6.9061, nullable: true })
  latitude!: number | null;

  @ApiPropertyOptional({ example: 80.9072, nullable: true })
  longitude!: number | null;

  @ApiProperty({ example: true })
  isDefault!: boolean;

  @ApiProperty()
  createdAt!: string;

  @ApiProperty()
  updatedAt!: string;

  static fromEntity(entity: UserAddress): UserAddressResponseDto {
    const dto = new UserAddressResponseDto();
    dto.id = entity.id;
    dto.userId = entity.userId;
    dto.label = entity.label;
    dto.addressType = entity.addressType;
    dto.recipientName = entity.recipientName;
    dto.contactPhone = entity.contactPhone;
    dto.line1 = entity.line1;
    dto.line2 = entity.line2 ?? null;
    dto.city = entity.city;
    dto.state = entity.state ?? null;
    dto.postalCode = entity.postalCode ?? null;
    dto.countryCode = entity.countryCode;
    dto.latitude =
      entity.latitude !== null && entity.latitude !== undefined
        ? Number(entity.latitude)
        : null;
    dto.longitude =
      entity.longitude !== null && entity.longitude !== undefined
        ? Number(entity.longitude)
        : null;
    dto.isDefault = Boolean(entity.isDefault);
    dto.createdAt =
      entity.createdAt instanceof Date
        ? entity.createdAt.toISOString()
        : new Date(entity.createdAt).toISOString();
    dto.updatedAt =
      entity.updatedAt instanceof Date
        ? entity.updatedAt.toISOString()
        : new Date(entity.updatedAt).toISOString();
    return dto;
  }
}
