import {
  Check,
  Column,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Singleton Backup settings (#2112), following the accounting_settings pattern:
 * a boolean primary key that is always true, enforced by a CHECK constraint.
 * Holds only the daily Backup time and the retention counts. Credentials and
 * paths stay in deployment configuration. Bounds are enforced by
 * validateBackupSettings, not here.
 */
@Check('CHK_backup_settings_singleton', '"id" = true')
@Entity('backup_settings')
export class BackupSettings {
  @PrimaryColumn({ type: 'boolean', default: true })
  id: boolean;

  /** Daily Backup time in Malaysia time, `HH:mm`. */
  @Column({ type: 'varchar', length: 5, default: '02:00' })
  backupTime: string;

  @Column({ type: 'integer', default: 7 })
  retentionDailyCount: number;

  @Column({ type: 'integer', default: 4 })
  retentionWeeklyCount: number;

  @Column({ type: 'integer', default: 3 })
  retentionMonthlyCount: number;

  @UpdateDateColumn({ type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
