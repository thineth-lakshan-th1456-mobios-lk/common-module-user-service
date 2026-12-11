import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class UserProfileDataDto {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  id!: string;

  @ApiProperty({ example: 'Jane Doe' })
  name!: string;

  @ApiProperty({ example: 'jane@example.com' })
  email!: string;

  @ApiProperty({ example: '660e8400-e29b-41d4-a716-446655440001' })
  credentialId!: string;

  @ApiPropertyOptional({ example: '+94771234567', nullable: true })
  phone!: string | null;

  @ApiPropertyOptional({ example: 'FEMALE', nullable: true })
  gender!: string | null;

  @ApiPropertyOptional({ example: '1995-05-15', nullable: true })
  dob!: string | null;

  @ApiPropertyOptional({ example: '+94771234567', nullable: true })
  mobileNumber!: string | null;

  @ApiProperty({ example: 'ACTIVE' })
  status!: string;

  @ApiProperty({ example: true })
  profileCompleted!: boolean;

  @ApiPropertyOptional({
    example: '2026-12-03T11:00:00.000Z',
    nullable: true,
  })
  profileCompletedAt!: string | null;

  @ApiPropertyOptional({
    description: 'Stored object storage key for the user profile picture',
    example: 'users/550e8400-e29b-41d4-a716-446655440000/avatar.webp',
    nullable: true,
  })
  profilePictureKey!: string | null;

  @ApiPropertyOptional({
    description: 'Filename derived from profilePictureKey',
    example: 'avatar.webp',
    nullable: true,
  })
  profilePictureName!: string | null;

  @ApiProperty({ example: '2026-12-01T10:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ example: '2026-12-03T11:00:00.000Z' })
  updatedAt!: string;
}

export class UserProfileResponseDto {
  @ApiProperty({ example: 'success' })
  status!: string;

  @ApiProperty({ example: 'User profile retrieved successfully' })
  message!: string;

  @ApiProperty({ type: UserProfileDataDto })
  data!: UserProfileDataDto;
}
