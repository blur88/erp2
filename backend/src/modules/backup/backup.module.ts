import * as path from 'node:path';
import { Logger, Module } from '@nestjs/common';
import { createScheduleOptions } from '../../config/schedule-options.factory';
import { resolveAppRelease } from '../../config/app-release.factory';
import { PostgresClientModule } from '../postgres-client/postgres-client.module';
import { BackupController } from './backup.controller';
import { readDatabaseTlsPolicy } from '../../config/database-tls';
import {
  buildPostgresToolEnv,
  BACKUP_STORAGE_PATH,
  loadRecoveryHold,
} from './backup.config';
import { spawnProcessRunner } from './backup-process-runner';
import {
  BACKUP_OPTIONS,
  BackupService,
  BackupServiceOptions,
} from './backup.service';
import { BackupSettingsService } from './backup-settings.service';
import {
  BACKUP_SCHEDULING_ENABLED,
  BackupScheduleService,
} from './backup-schedule.service';

export function buildBackupServiceOptions(
  env: NodeJS.ProcessEnv = process.env,
): BackupServiceOptions {
  const config = { storageDir: BACKUP_STORAGE_PATH };
  // The same policy the application's TypeORM connection uses (database-tls.ts), so the tools cannot disagree with it.
  const tls = readDatabaseTlsPolicy((name) => env[name]);
  for (const warning of tls.warnings) new Logger('BackupModule').warn(warning);
  return {
    config,
    runner: spawnProcessRunner,
    toolEnv: buildPostgresToolEnv(env),
    tls,
    appRole: env.DB_USERNAME ?? '',
    uploadsDir: path.resolve(process.cwd(), 'uploads'),
    release: resolveAppRelease(env),
    recovery: loadRecoveryHold(env),
  };
}

@Module({
  imports: [PostgresClientModule],
  controllers: [BackupController],
  providers: [
    {
      provide: BACKUP_OPTIONS,
      useFactory: () => buildBackupServiceOptions(process.env),
    },
    BackupService,
    BackupSettingsService,
    BackupScheduleService,
    {
      provide: BACKUP_SCHEDULING_ENABLED,
      useFactory: () => createScheduleOptions().cronJobs,
    },
  ],
  exports: [BackupService],
})
export class BackupModule {}
