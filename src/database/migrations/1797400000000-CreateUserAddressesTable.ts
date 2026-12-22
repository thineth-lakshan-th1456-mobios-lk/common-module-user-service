import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateUserAddressesTable1797400000000 implements MigrationInterface {
  name = 'CreateUserAddressesTable1797400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "user_addresses" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "user_id" uuid NOT NULL,
        "label" character varying(100) NOT NULL,
        "address_type" character varying(16) NOT NULL DEFAULT 'BOTH',
        "recipient_name" character varying(120) NOT NULL,
        "contact_phone" character varying(20) NOT NULL,
        "line1" character varying(255) NOT NULL,
        "line2" character varying(255),
        "city" character varying(100) NOT NULL,
        "state" character varying(100),
        "postal_code" character varying(32),
        "country_code" character(2) NOT NULL,
        "latitude" numeric(9,6),
        "longitude" numeric(9,6),
        "is_default" boolean NOT NULL DEFAULT false,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        CONSTRAINT "PK_user_addresses_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_user_addresses_address_type" CHECK ("address_type" IN ('SHIPPING', 'BILLING', 'BOTH')),
        CONSTRAINT "FK_user_addresses_user_id" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);

    await queryRunner.query(
      `CREATE INDEX "idx_user_addresses_user_id" ON "user_addresses" ("user_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_user_addresses_user_type" ON "user_addresses" ("user_id", "address_type")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "uq_user_default_address" ON "user_addresses" ("user_id") WHERE "is_default" = true`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."uq_user_default_address"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."idx_user_addresses_user_type"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."idx_user_addresses_user_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "user_addresses" DROP CONSTRAINT IF EXISTS "FK_user_addresses_user_id"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "user_addresses"`);
  }
}
