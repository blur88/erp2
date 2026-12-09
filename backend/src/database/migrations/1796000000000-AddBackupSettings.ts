import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Singleton Backup settings (#2112). Holds the daily Backup time and the retention
 * tier counts. The row is seeded with the spec defaults (02:00 Malaysia time, 7
 * daily, 4 weekly, 3 monthly); nothing is reset later.
 */
export class AddBackupSettings1796000000000 implements MigrationInterface {
  name = 'AddBackupSettings1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "backup_settings" ("id" boolean NOT NULL DEFAULT true, "backupTime" character varying(5) NOT NULL DEFAULT '02:00', "retentionDailyCount" integer NOT NULL DEFAULT '7', "retentionWeeklyCount" integer NOT NULL DEFAULT '4', "retentionMonthlyCount" integer NOT NULL DEFAULT '3', "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_backup_settings_singleton" CHECK ("id" = true), CONSTRAINT "PK_bae1cf1091b1f856098097f9510" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `INSERT INTO "backup_settings" ("id") VALUES (true)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "backup_settings"`);
  }
}
