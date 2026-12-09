import { ApiProperty } from '@nestjs/swagger';

export class UpdateProfilePictureDataDto {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  userId!: string;

  @ApiProperty({
    example:
      'http://localhost:9000/user-profile-pictures/users/550e8400-e29b-41d4-a716-446655440000/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d.webp',
  })
  profile_picture_url!: string;

  @ApiProperty({
    example:
      'users/550e8400-e29b-41d4-a716-446655440000/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d.webp',
  })
  profile_picture_key!: string;

  @ApiProperty({ example: '2026-12-08T10:00:00.000Z' })
  profile_picture_updated_at!: string;
}

export class UpdateProfilePictureResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiProperty({ example: 'Profile picture updated successfully' })
  message!: string;

  @ApiProperty({ type: UpdateProfilePictureDataDto })
  data!: UpdateProfilePictureDataDto;
}
