import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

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

  @Column({ type: 'text', nullable: true })
  gender!: string | null;

  @Column({ type: 'date', nullable: true })
  dob!: string | null;

  @Column({ name: 'mobile_number', type: 'text', nullable: true })
  mobileNumber!: string | null;

  @Column({ name: 'profile_completed', type: 'boolean', default: true })
  profileCompleted!: boolean;

  @Column({
    name: 'profile_completed_at',
    type: 'timestamptz',
    nullable: true,
  })
  profileCompletedAt!: Date | null;

  @Column({ name: 'profile_picture_url', type: 'text', nullable: true })
  profilePictureUrl!: string | null;

  @Column({ name: 'profile_picture_key', type: 'text', nullable: true })
  profilePictureKey!: string | null;

  @Column({
    name: 'profile_picture_updated_at',
    type: 'timestamptz',
    nullable: true,
  })
  profilePictureUpdatedAt!: Date | null;

  @Column({ name: 'registration_channel', type: 'text', nullable: true })
  registrationChannel!: string | null;

  @Column({ name: 'email_verified', type: 'boolean', default: false })
  emailVerified!: boolean;

  @Column({ name: 'email_verified_at', type: 'timestamptz', nullable: true })
  emailVerifiedAt!: Date | null;

  @Column({ name: 'mobile_verified', type: 'boolean', default: false })
  mobileVerified!: boolean;

  @Column({ name: 'mobile_verified_at', type: 'timestamptz', nullable: true })
  mobileVerifiedAt!: Date | null;

  @Column({ name: 'account_verified', type: 'boolean', default: true })
  accountVerified!: boolean;

  @Column({ name: 'account_verified_at', type: 'timestamptz', nullable: true })
  accountVerifiedAt!: Date | null;

  @Column({ name: 'email_otp_hash', type: 'text', nullable: true })
  emailOtpHash!: string | null;

  @Column({ name: 'email_otp_expires_at', type: 'timestamptz', nullable: true })
  emailOtpExpiresAt!: Date | null;

  @Column({ name: 'email_otp_attempts', type: 'int', default: 0 })
  emailOtpAttempts!: number;

  @Column({ name: 'email_otp_resend_count', type: 'int', default: 0 })
  emailOtpResendCount!: number;

  @Column({
    name: 'email_otp_last_sent_at',
    type: 'timestamptz',
    nullable: true,
  })
  emailOtpLastSentAt!: Date | null;

  @Column({ name: 'mobile_otp_hash', type: 'text', nullable: true })
  mobileOtpHash!: string | null;

  @Column({
    name: 'mobile_otp_expires_at',
    type: 'timestamptz',
    nullable: true,
  })
  mobileOtpExpiresAt!: Date | null;

  @Column({ name: 'mobile_otp_attempts', type: 'int', default: 0 })
  mobileOtpAttempts!: number;

  @Column({ name: 'mobile_otp_resend_count', type: 'int', default: 0 })
  mobileOtpResendCount!: number;

  @Column({
    name: 'mobile_otp_last_sent_at',
    type: 'timestamptz',
    nullable: true,
  })
  mobileOtpLastSentAt!: Date | null;

  @Column({ type: 'text', default: 'ACTIVE' })
  status!: string;

  @Column({ type: 'int', default: 1 })
  version!: number;

  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt!: Date | null;

  @CreateDateColumn({
    name: 'created_at',
    type: 'timestamptz',
    default: () => 'NOW()',
  })
  createdAt!: Date;

  @UpdateDateColumn({
    name: 'updated_at',
    type: 'timestamptz',
    default: () => 'NOW()',
  })
  updatedAt!: Date;
}
