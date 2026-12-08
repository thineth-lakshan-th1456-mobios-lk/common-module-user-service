import { Column, CreateDateColumn, Entity, PrimaryColumn, Unique } from 'typeorm';

@Entity({ name: 'users' })
@Unique('users_email_key', ['email'])
export class UserEntity {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  email!: string;

  @Column({ name: 'credential_id', type: 'uuid' })
  credentialId!: string;

  @Column({ type: 'text', nullable: true })
  phone!: string | null;

  @Column({ name: 'profile_completed', type: 'boolean', default: true })
  profileCompleted!: boolean;

  @Column({ name: 'profile_completed_at', type: 'timestamptz', nullable: true })
  profileCompletedAt!: Date | null;

  @Column({ name: 'profile_picture_url', type: 'text', nullable: true })
  profilePictureUrl!: string | null;

  @Column({ name: 'profile_picture_key', type: 'text', nullable: true })
  profilePictureKey!: string | null;

  @Column({ name: 'profile_picture_updated_at', type: 'timestamptz', nullable: true })
  profilePictureUpdatedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', default: () => 'NOW()' })
  createdAt!: Date;
}
